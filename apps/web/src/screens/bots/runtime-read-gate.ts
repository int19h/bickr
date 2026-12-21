/**
 * One in-flight runtime GET for a participant panel.
 *
 * Socket changes share one fixed 300 ms window measured from the first change.
 * A change during a read sets one follow-up window. A retryable failure keeps
 * that demand on one backoff timer and does not block a different demand.
 * A disconnected panel polls only after a read completes.
 */

export const panelCoalesceMs = 300;
export const panelFailureBaseMs = 2_000;
export const panelFailureCapMs = 60_000;
export const panelPollRunningMs = 15_000;
export const panelPollIdleMs = 60_000;
export const panelPollCapMs = 240_000;
export const panelRequestTimeoutMs = 10_000;

export type PanelReadKind = 'page' | 'usage' | 'archive' | 'detail' | 'source';

/** `follow` queues the next page read immediately. Navigation re-resolution uses it. */
export type PanelReadOutcome = 'ok' | 'retry' | 'fail' | 'aborted' | 'follow';

type Waiter = {
	kind: Exclude<PanelReadKind, 'page' | 'usage'>;
	key: string;
	resolvers: Array<() => void>;
	started: boolean;
};

type Job = {
	kind: PanelReadKind;
	key?: string;
	finish: () => void;
};

export type RuntimeReadGateHost = {
	run(kind: PanelReadKind, signal: AbortSignal, key: string | undefined): Promise<PanelReadOutcome>;
	snapshotKey(): string;
	isRunning(): boolean;
};

export function panelFailureDelayMs(attempt: number, randomUnit: number): number {
	const exponent = Math.max(0, Math.min(attempt, 5));
	const base = Math.min(panelFailureCapMs, panelFailureBaseMs * 2 ** exponent);
	return base + jitterMs(randomUnit);
}

export function nextDisconnectedPollDelayMs(previous: number | null, unchanged: boolean, running: boolean): number {
	const base = running ? panelPollRunningMs : panelPollIdleMs;
	if (previous === null || !unchanged) return base;
	return Math.min(panelPollCapMs, previous * 2);
}

export function panelReadOutcome(result: { ok: boolean; error?: string; status?: number }): PanelReadOutcome {
	if (result.ok) return 'ok';
	if (result.error === 'aborted') return 'aborted';
	if (result.error === 'timeout' || result.error === 'network_error') return 'retry';
	if (result.status === 429 || (result.status !== undefined && result.status >= 500)) return 'retry';
	return 'fail';
}

function jitterMs(randomUnit: number): number {
	const unit = Math.min(1, Math.max(0, randomUnit));
	return Math.floor(unit * 1_000);
}

export class RuntimeReadGate {
	private disposed = false;
	private visible = false;
	private connected = false;
	private pumpActive = false;
	private pageDirty = false;
	private pageImmediate = false;
	private usageDirty = false;
	private windowTimer: number | undefined;
	private retryTimer: number | undefined;
	private pollTimer: number | undefined;
	private retryKind: PanelReadKind | null = null;
	private failureAttempt = 0;
	private pollDelay: number | null = null;
	private windowDue = false;
	private lastKey: string | null = null;
	private waiters: Waiter[] = [];
	private pageWaiters: Array<() => void> = [];
	private inFlight: AbortController | null = null;
	private pumpScheduled = false;

	private readonly host: RuntimeReadGateHost;

	constructor(host: RuntimeReadGateHost) {
		this.host = host;
	}

	setVisible(visible: boolean): void {
		if (this.disposed) return;
		if (this.visible === visible) return;
		this.visible = visible;
		if (visible) return;
		this.abortInFlight();
		this.clearWindow();
		this.clearRetry();
		this.clearPoll();
		this.pageDirty = false;
		this.pageImmediate = false;
		this.usageDirty = false;
		this.finishWaiters(this.waiters.splice(0));
		this.finishPageWaiters();
	}

	setConnected(connected: boolean): void {
		if (this.disposed) return;
		this.connected = connected;
		if (connected) {
			this.clearPoll();
			this.pollDelay = null;
			return;
		}
		this.maybePoll();
	}

	/** Owner actions use `now`. Socket changes use `soon` and share one window. */
	demandPage(mode: 'now' | 'soon'): Promise<void> {
		if (this.disposed || !this.visible) return Promise.resolve();
		this.pageDirty = true;
		if (mode === 'now') this.pageImmediate = true;
		const done = new Promise<void>((resolve) => this.pageWaiters.push(resolve));
		if (mode === 'now' && this.retryKind === 'page') this.clearRetry();
		// The window starts at the first change, including while another read is in flight.
		// A window that elapses during that read dispatches when the read returns.
		if (mode === 'soon') this.armWindow();
		else this.clearWindow();
		if (this.pumpActive) return done;
		if (this.kindBlocked('page') && mode !== 'now') return done;
		this.schedulePump();
		return done;
	}

	demandUsage(): void {
		if (this.disposed || !this.visible) return;
		this.usageDirty = true;
		if (this.pumpActive || this.kindBlocked('usage')) return;
		this.schedulePump();
	}

	/** Archive, detail, and source reads. The same queued key shares one GET. */
	demandKeyed(kind: Exclude<PanelReadKind, 'page' | 'usage'>, key: string): Promise<void> {
		if (this.disposed || !this.visible) return Promise.resolve();
		const existing = this.waiters.find((waiter) => waiter.kind === kind && waiter.key === key && !waiter.started);
		if (existing) return new Promise((resolve) => existing.resolvers.push(resolve));
		const waiter: Waiter = { kind, key, resolvers: [], started: false };
		this.waiters.push(waiter);
		const done = new Promise<void>((resolve) => waiter.resolvers.push(resolve));
		if (!this.pumpActive && !this.kindBlocked(kind)) this.schedulePump();
		return done;
	}

	dispose(): void {
		if (this.disposed) return;
		this.disposed = true;
		this.abortInFlight();
		this.clearWindow();
		this.clearRetry();
		this.clearPoll();
		this.pageDirty = false;
		this.pageImmediate = false;
		this.usageDirty = false;
		this.finishWaiters(this.waiters.splice(0));
		this.finishPageWaiters();
		this.visible = false;
	}

	/** Same-turn demands are visible before the first read is chosen. */
	private schedulePump(): void {
		if (this.pumpScheduled || this.pumpActive || this.disposed || !this.visible) return;
		this.pumpScheduled = true;
		queueMicrotask(() => {
			this.pumpScheduled = false;
			void this.pump();
		});
	}

	private kindBlocked(kind: PanelReadKind): boolean {
		return this.retryTimer !== undefined && this.retryKind === kind;
	}

	private abortInFlight(): void {
		this.inFlight?.abort();
	}

	private armWindow(): void {
		if (this.windowTimer !== undefined || this.windowDue || this.disposed || !this.visible) return;
		this.windowTimer = window.setTimeout(() => {
			this.windowTimer = undefined;
			this.windowDue = true;
			void this.pump();
		}, panelCoalesceMs);
	}

	private clearWindow(): void {
		this.windowDue = false;
		if (this.windowTimer === undefined) return;
		window.clearTimeout(this.windowTimer);
		this.windowTimer = undefined;
	}

	private clearRetry(): void {
		if (this.retryTimer === undefined) return;
		window.clearTimeout(this.retryTimer);
		this.retryTimer = undefined;
		this.retryKind = null;
	}

	private clearPoll(): void {
		if (this.pollTimer === undefined) return;
		window.clearTimeout(this.pollTimer);
		this.pollTimer = undefined;
	}

	private armRetry(kind: PanelReadKind): void {
		if (this.disposed || !this.visible) return;
		if (this.retryTimer !== undefined) return;
		this.retryKind = kind;
		const delay = panelFailureDelayMs(this.failureAttempt, Math.random());
		this.failureAttempt += 1;
		this.retryTimer = window.setTimeout(() => {
			this.retryTimer = undefined;
			this.retryKind = null;
			void this.pump();
		}, delay);
	}

	private maybePoll(): void {
		if (this.disposed || !this.visible || this.connected || this.pumpActive) return;
		if (this.pollTimer !== undefined || this.windowTimer !== undefined) return;
		if (this.pageDirty || this.usageDirty || this.waiters.some((waiter) => !waiter.started)) return;
		if (this.kindBlocked('page')) return;
		const delay = this.pollDelay ?? (this.host.isRunning() ? panelPollRunningMs : panelPollIdleMs);
		this.pollTimer = window.setTimeout(() => {
			this.pollTimer = undefined;
			if (this.disposed || !this.visible || this.connected) return;
			this.pageDirty = true;
			this.pageImmediate = true;
			void this.pump();
		}, delay);
	}

	private take(): Job | null {
		const pageHeld = this.windowTimer !== undefined && !this.pageImmediate && !this.windowDue;
		if (this.pageDirty && !pageHeld && !this.kindBlocked('page')) {
			this.pageDirty = false;
			this.pageImmediate = false;
			this.windowDue = false;
			return { kind: 'page', finish: () => this.finishPageWaiters() };
		}
		const waiter = this.waiters.find((item) => !item.started && !this.kindBlocked(item.kind));
		if (waiter) {
			waiter.started = true;
			return {
				kind: waiter.kind,
				key: waiter.key,
				finish: () => {
					this.waiters = this.waiters.filter((item) => item !== waiter);
					this.finishWaiters([waiter]);
				},
			};
		}
		if (this.usageDirty && !this.kindBlocked('usage') && (this.windowTimer === undefined || this.pageImmediate)) {
			this.usageDirty = false;
			return { kind: 'usage', finish: () => {} };
		}
		return null;
	}

	private async pump(): Promise<void> {
		if (this.pumpActive || this.disposed || !this.visible) return;
		this.pumpActive = true;
		const job = this.take();
		if (!job) {
			this.pumpActive = false;
			if (this.pageDirty && this.windowTimer === undefined && !this.pageImmediate) this.armWindow();
			this.maybePoll();
			return;
		}
		this.clearPoll();
		const controller = new AbortController();
		this.inFlight = controller;
		let outcome: PanelReadOutcome;
		try {
			outcome = await this.host.run(job.kind, controller.signal, job.key);
		} catch {
			outcome = controller.signal.aborted ? 'aborted' : 'retry';
		}
		if (this.inFlight === controller) this.inFlight = null;
		this.pumpActive = false;
		if (this.disposed || !this.visible) {
			job.finish();
			return;
		}
		if (outcome === 'retry') {
			// Keep the caller's promise until a later attempt settles. A retryable
			// failure must not look like an empty result.
			this.restore(job);
			this.armRetry(job.kind);
			if (this.hasUnblockedWork()) void this.pump();
			return;
		}
		if (outcome === 'ok' || outcome === 'follow') this.failureAttempt = 0;
		if (outcome === 'ok' && job.kind === 'page') this.noteSnapshot();
		if (outcome === 'follow') {
			this.pageDirty = true;
			this.pageImmediate = true;
		}
		const pageSettled = job.kind === 'page' && outcome !== 'follow' && !this.pageDirty;
		if (pageSettled || job.kind !== 'page') job.finish();
		// A window that elapsed during this read dispatches once, when the read returns.
		if (this.pageDirty && (this.pageImmediate || this.windowDue)) {
			void this.pump();
			return;
		}
		if (this.pageDirty) this.armWindow();
		if (this.waiters.some((waiter) => !waiter.started) || this.usageDirty) {
			void this.pump();
			return;
		}
		this.maybePoll();
	}

	private hasUnblockedWork(): boolean {
		if (this.pageDirty && !this.kindBlocked('page')) return true;
		if (this.usageDirty && !this.kindBlocked('usage')) return true;
		return this.waiters.some((waiter) => !waiter.started && !this.kindBlocked(waiter.kind));
	}

	private restore(job: Job): void {
		if (job.kind === 'page') {
			this.pageDirty = true;
			this.pageImmediate = true;
			return;
		}
		if (job.kind === 'usage') {
			this.usageDirty = true;
			return;
		}
		const waiter = this.waiters.find((item) => item.kind === job.kind && item.key === job.key);
		if (waiter) waiter.started = false;
	}

	private noteSnapshot(): void {
		if (this.connected) return;
		const key = this.host.snapshotKey();
		const unchanged = this.lastKey !== null && key === this.lastKey;
		this.pollDelay = nextDisconnectedPollDelayMs(this.pollDelay, unchanged, this.host.isRunning());
		this.lastKey = key;
	}

	private finishPageWaiters(): void {
		const waiters = this.pageWaiters.splice(0);
		for (const resolve of waiters) resolve();
	}

	private finishWaiters(waiters: Waiter[]): void {
		for (const waiter of waiters) {
			for (const resolve of waiter.resolvers) resolve();
		}
	}
}
