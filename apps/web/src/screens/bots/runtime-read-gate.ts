/**
 * One in-flight runtime GET for a participant panel.
 *
 * A demand stays until a successful read satisfies it, a newer demand of the
 * same kind replaces it, or the panel is disposed. Hiding aborts the transport
 * and keeps usage and keyed demands. Each failed demand keeps its own retry
 * deadline. One timer wakes every demand that is due.
 *
 * The disconnected page poll keeps a deadline of its own, measured from the
 * last page completion. Usage, detail, and source reads do not move it. A due
 * poll marks the page dirty and the serial drain runs it. A failed page still
 * waits for its own retry deadline.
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
	attempt: number;
	notBefore: number;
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
	private pageAttempt = 0;
	private pageNotBefore = 0;
	private usageAttempt = 0;
	private usageNotBefore = 0;
	private windowTimer: number | undefined;
	private wakeTimer: number | undefined;
	private wakeAt: number | null = null;
	private pollTimer: number | undefined;
	private pollDelay: number | null = null;
	private lastPollWait: number | null = null;
	private pollDueAt: number | null = null;
	private inFlightKind: PanelReadKind | null = null;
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
		if (!visible) {
			this.abortInFlight();
			this.clearWindow();
			this.clearWake();
			this.clearPoll();
			// The host requests the page again when the panel returns.
			// Usage and keyed demands stay until a successful read or disposal.
			this.pageDirty = false;
			this.pageImmediate = false;
			this.finishPageWaiters();
			return;
		}
		this.armWake();
		this.schedulePump();
	}

	setConnected(connected: boolean): void {
		if (this.disposed) return;
		this.connected = connected;
		if (connected) {
			this.clearPoll();
			this.pollDelay = null;
			this.lastPollWait = null;
			return;
		}
		this.scheduleDisconnectedPoll();
	}

	/** Owner actions use `now`. Socket changes use `soon` and share one window. */
	demandPage(mode: 'now' | 'soon'): Promise<void> {
		if (this.disposed || !this.visible) return Promise.resolve();
		this.pageDirty = true;
		if (mode === 'now') {
			this.pageImmediate = true;
			this.clearWindow();
		} else {
			this.armWindow();
		}
		const done = new Promise<void>((resolve) => this.pageWaiters.push(resolve));
		// A retry deadline survives refresh, a socket frame, and a socket open.
		if (this.blocked(this.pageNotBefore)) this.armWake();
		if (!this.pumpActive) this.schedulePump();
		return done;
	}

	demandUsage(): void {
		if (this.disposed || !this.visible) return;
		this.usageDirty = true;
		if (this.blocked(this.usageNotBefore)) this.armWake();
		if (!this.pumpActive) this.schedulePump();
	}

	/** Archive, detail, and source reads. The same queued key shares one GET. */
	demandKeyed(kind: Exclude<PanelReadKind, 'page' | 'usage'>, key: string): Promise<void> {
		if (this.disposed || !this.visible) return Promise.resolve();
		const existing = this.waiters.find((waiter) => waiter.kind === kind && waiter.key === key && !waiter.started);
		if (existing) {
			const done = new Promise<void>((resolve) => existing.resolvers.push(resolve));
			if (this.blocked(existing.notBefore)) this.armWake();
			if (!this.pumpActive && !this.blocked(existing.notBefore)) this.schedulePump();
			return done;
		}
		const waiter: Waiter = { kind, key, resolvers: [], started: false, attempt: 0, notBefore: 0 };
		this.waiters.push(waiter);
		const done = new Promise<void>((resolve) => waiter.resolvers.push(resolve));
		if (!this.pumpActive) this.schedulePump();
		return done;
	}

	dispose(): void {
		if (this.disposed) return;
		this.disposed = true;
		this.abortInFlight();
		this.clearWindow();
		this.clearWake();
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

	private blocked(notBefore: number): boolean {
		return notBefore > Date.now();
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

	private clearWake(): void {
		this.wakeAt = null;
		if (this.wakeTimer === undefined) return;
		window.clearTimeout(this.wakeTimer);
		this.wakeTimer = undefined;
	}

	private clearPoll(): void {
		this.pollDueAt = null;
		this.clearPollTimer();
	}

	private clearPollTimer(): void {
		if (this.pollTimer === undefined) return;
		window.clearTimeout(this.pollTimer);
		this.pollTimer = undefined;
	}

	/** A later page completion replaces an earlier deadline. The same due time stays. */
	private armPoll(delay: number): void {
		if (this.disposed || !this.visible || this.connected) return;
		const due = Date.now() + delay;
		this.lastPollWait = delay;
		if (this.pollTimer !== undefined && this.pollDueAt === due) return;
		this.clearPollTimer();
		this.pollDueAt = due;
		this.pollTimer = window.setTimeout(() => {
			this.pollTimer = undefined;
			this.pollDueAt = null;
			this.firePoll();
		}, delay);
	}

	private firePoll(): void {
		if (this.disposed || !this.visible || this.connected) return;
		// The page read already in flight arms the next deadline when it completes.
		if (this.pumpActive && this.inFlightKind === 'page') return;
		this.pageDirty = true;
		this.pageImmediate = true;
		if (this.pumpActive) return;
		void this.pump();
	}

	private scheduleDisconnectedPoll(): void {
		if (this.disposed || !this.visible || this.connected || this.pollTimer !== undefined) return;
		// A page that is already loading arms the deadline from its completion.
		if (this.pumpActive && this.inFlightKind === 'page') return;
		const delay = this.pollDelay ?? (this.host.isRunning() ? panelPollRunningMs : panelPollIdleMs);
		this.armPoll(delay);
	}

	private earliestDeadline(): number | null {
		let earliest: number | null = null;
		const consider = (dirty: boolean, notBefore: number): void => {
			if (!dirty || !this.blocked(notBefore)) return;
			if (earliest === null || notBefore < earliest) earliest = notBefore;
		};
		consider(this.pageDirty, this.pageNotBefore);
		consider(this.usageDirty, this.usageNotBefore);
		for (const waiter of this.waiters) consider(!waiter.started, waiter.notBefore);
		return earliest;
	}

	private armWake(): void {
		if (this.disposed || !this.visible) return;
		const due = this.earliestDeadline();
		if (due === null) return;
		if (this.wakeTimer !== undefined && this.wakeAt !== null && this.wakeAt <= due) return;
		this.clearWake();
		this.wakeAt = due;
		this.wakeTimer = window.setTimeout(() => {
			this.wakeTimer = undefined;
			this.wakeAt = null;
			if (this.pumpActive) return;
			void this.pump();
		}, Math.max(0, due - Date.now()));
	}

	private take(): Job | null {
		const pageHeld = this.windowTimer !== undefined && !this.pageImmediate && !this.windowDue;
		if (this.pageDirty && !pageHeld && !this.blocked(this.pageNotBefore)) {
			this.pageDirty = false;
			this.pageImmediate = false;
			this.windowDue = false;
			return { kind: 'page', finish: () => this.finishPageWaiters() };
		}
		const waiter = this.waiters.find((item) => !item.started && !this.blocked(item.notBefore));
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
		if (this.usageDirty && !this.blocked(this.usageNotBefore) && (this.windowTimer === undefined || this.pageImmediate)) {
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
			if (this.pageDirty && this.windowTimer === undefined && !this.pageImmediate && !this.blocked(this.pageNotBefore)) this.armWindow();
			this.armWake();
			return;
		}
		// A page read owns the poll. Other reads leave that deadline in place.
		if (job.kind === 'page') this.clearPoll();
		this.inFlightKind = job.kind;
		const controller = new AbortController();
		this.inFlight = controller;
		let outcome: PanelReadOutcome;
		try {
			outcome = await this.host.run(job.kind, controller.signal, job.key);
		} catch {
			outcome = controller.signal.aborted ? 'aborted' : 'retry';
		}
		if (this.inFlight === controller) this.inFlight = null;
		this.inFlightKind = null;
		this.pumpActive = false;
		if (this.disposed) {
			job.finish();
			return;
		}
		// Hide and pagehide abort the transport. They do not satisfy the demand.
		if (outcome === 'aborted' && controller.signal.aborted) {
			if (job.kind !== 'page') this.restore(job);
			if (this.visible) this.schedulePump();
			return;
		}
		if (!this.visible) {
			if (outcome === 'retry') {
				this.restore(job);
				this.noteFailure(job);
				return;
			}
			if (outcome === 'aborted') {
				if (job.kind !== 'page') job.finish();
				return;
			}
			this.settle(job, outcome);
			if (outcome === 'follow') {
				this.pageDirty = true;
				this.pageImmediate = true;
			}
			const pageSettled = job.kind === 'page' && outcome !== 'follow' && !this.pageDirty;
			if (pageSettled || job.kind !== 'page') job.finish();
			return;
		}
		if (outcome === 'retry') {
			// Keep the caller's promise until a later attempt settles. A retryable
			// failure must not look like an empty result.
			this.restore(job);
			this.noteFailure(job);
			if (this.hasUnblockedWork()) void this.pump();
			else this.armWake();
			return;
		}
		this.settle(job, outcome);
		if (outcome === 'follow') {
			this.pageDirty = true;
			this.pageImmediate = true;
		}
		const pageSettled = job.kind === 'page' && outcome !== 'follow' && !this.pageDirty;
		if (pageSettled || job.kind !== 'page') job.finish();
		// A window that elapsed during this read dispatches once, when the read returns.
		if (this.pageDirty && (this.pageImmediate || this.windowDue) && !this.blocked(this.pageNotBefore)) {
			void this.pump();
			return;
		}
		if (this.pageDirty && !this.blocked(this.pageNotBefore)) this.armWindow();
		this.armWake();
		if (this.waiters.some((waiter) => !waiter.started && !this.blocked(waiter.notBefore)) || (this.usageDirty && !this.blocked(this.usageNotBefore))) {
			void this.pump();
		}
	}

	private settle(job: Job, outcome: PanelReadOutcome): void {
		if (outcome === 'ok' || outcome === 'follow') this.noteSuccess(job);
		if (outcome === 'ok' && job.kind === 'page') this.noteSnapshot();
	}

	private hasUnblockedWork(): boolean {
		if (this.pageDirty && !this.blocked(this.pageNotBefore) && (this.pageImmediate || this.windowDue || this.windowTimer === undefined)) return true;
		if (this.usageDirty && !this.blocked(this.usageNotBefore) && (this.windowTimer === undefined || this.pageImmediate)) return true;
		return this.waiters.some((waiter) => !waiter.started && !this.blocked(waiter.notBefore));
	}

	private noteFailure(job: Job): void {
		const attempt = this.attemptOf(job);
		const delay = panelFailureDelayMs(attempt, Math.random());
		this.setAttempt(job, attempt + 1, Date.now() + delay);
		this.armWake();
	}

	private noteSuccess(job: Job): void {
		this.setAttempt(job, 0, 0);
	}

	private attemptOf(job: Job): number {
		if (job.kind === 'page') return this.pageAttempt;
		if (job.kind === 'usage') return this.usageAttempt;
		return this.waiters.find((waiter) => waiter.kind === job.kind && waiter.key === job.key)?.attempt ?? 0;
	}

	private setAttempt(job: Job, attempt: number, notBefore: number): void {
		if (job.kind === 'page') {
			this.pageAttempt = attempt;
			this.pageNotBefore = notBefore;
			return;
		}
		if (job.kind === 'usage') {
			this.usageAttempt = attempt;
			this.usageNotBefore = notBefore;
			return;
		}
		const waiter = this.waiters.find((item) => item.kind === job.kind && item.key === job.key);
		if (!waiter) return;
		waiter.attempt = attempt;
		waiter.notBefore = notBefore;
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
		const key = this.host.snapshotKey();
		if (!this.connected) {
			const previous = this.pollDelay ?? this.lastPollWait;
			const unchanged = this.lastKey !== null && key === this.lastKey;
			this.pollDelay = nextDisconnectedPollDelayMs(previous, unchanged, this.host.isRunning());
			this.armPoll(this.pollDelay);
		}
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
