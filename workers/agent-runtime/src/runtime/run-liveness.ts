import type { BotDocument, BotRuntimeEventType } from '@bickr/shared/model';
import type { RoutingConfigurationFailure, RoutingFailureKey } from '@bickr/shared/runtime-errors';
import type { RuntimeRunTrigger } from '../types';
import { RuntimeOperationTimeoutError, TickStoppedError } from '../errors';
import { withAbortableTimeout } from '../provider/sse';
import { retryIdempotentD1Write } from '@bickr/shared/d1-boundary';

import { runInactivityMs } from '../constants';
export { runInactivityMs } from '../constants';
export const cleanupTimeoutMs = 15_000;
export const finalizationRetryMs = 30_000;
// Aggregate budget for a serialized admission/maintenance transition, including
// its sequential KV and D1 setup awaits. Busy admission uses a local fast path.
export const transitionTimeoutMs = 60_000;

/** Spotlight interrupts on an external schedule; claiming or releasing it must
 * not move the participant's next organic visit. The lease still prevents
 * simultaneous dispatch, and stale recovery handles abandoned visits. */
export function runKeepsStandingSchedule(trigger: RuntimeRunTrigger): boolean {
	return trigger === 'spotlight';
}

const dayMs = 24 * 60 * 60 * 1000;

export function proposedRunNextDueAt(
	trigger: RuntimeRunTrigger, status: 'idle' | 'failed', intervalMs: number, now: number, failures = 1,
): string | null {
	if (runKeepsStandingSchedule(trigger)) return null;
	const failureCap = Math.min(Math.max(intervalMs, runInactivityMs), dayMs);
	const delay = status === 'failed' ? Math.min(failureCap, runInactivityMs * 2 ** (failures - 1)) : intervalMs;
	return new Date(now + delay).toISOString();
}

export function boundedCleanup<T>(operation: string, run: (signal: AbortSignal) => Promise<T>): Promise<T> {
	// Cleanup has its own deadline: a stopped run's already-aborted signal must
	// not prevent release or reporting. D1 cannot cancel an accepted write.
	return withAbortableTimeout(new AbortController().signal, cleanupTimeoutMs,
		() => new RuntimeOperationTimeoutError(operation, cleanupTimeoutMs), run);
}

/**
 * Cleanup for work that is safe to repeat. A short D1 overload is retried with
 * backoff inside the same cleanup deadline, so a burst does not leave a visit
 * unreleased, unreported, or unexported. Each caller states why its write is
 * idempotent.
 */
export function idempotentCleanup<T>(operation: string, run: (signal: AbortSignal) => Promise<T>): Promise<T> {
	return boundedCleanup(operation, signal => retryIdempotentD1Write(() => run(signal), signal));
}

/** Wait `ms`, or end with `TickStoppedError` as soon as the run is stopped. */
export function waitUnlessStopped(ms: number, signal: AbortSignal): Promise<void> {
	return new Promise((resolve, reject) => {
		if (signal.aborted) {
			reject(new TickStoppedError());
			return;
		}
		const stop = () => {
			clearTimeout(timer);
			reject(new TickStoppedError());
		};
		const timer = setTimeout(() => {
			signal.removeEventListener('abort', stop);
			resolve();
		}, ms);
		signal.addEventListener('abort', stop, { once: true });
	});
}

/** Settle the caller on cancellation even when an external binding ignores it.
 * The underlying promise stays observed; publication fences reject its late work. */
export async function untilRunStopped<T>(signal: AbortSignal, run: () => Promise<T>): Promise<T> {
	if (signal.aborted) throw new TickStoppedError();
	let abort!: () => void;
	const stopped = new Promise<never>((_, reject) => {
		abort = () => reject(new TickStoppedError());
		signal.addEventListener('abort', abort, { once: true });
	});
	try { return await Promise.race([run(), stopped]); }
	finally { signal.removeEventListener('abort', abort); }
}

export type FailureStreakIdentity = {
	participantRevision: number;
	fixedConfiguration?: { id: string; revision: number };
};

type FailureState = {
	identity: FailureStreakIdentity;
	failures: number;
	routing?: { key: RoutingFailureKey; firstFailedAt: number };
};

type RunIdentity = {
	botId: string;
	runId: string;
	trigger: RuntimeRunTrigger;
	intervalMs: number;
	claimToken: string | null;
	// Journals admitted by an older Worker version omit this field.
	failureIdentity?: FailureStreakIdentity;
};
type RunTerminalType = 'tick_completed' | 'tick_failed' | 'tick_stopped';
type RecoveryFailureReason = 'run_inactivity' | 'transition_timeout';
type PauseRevision = { ownerUserId: string; revision: number };
export type RoutingPauseIntent = {
	failure: RoutingConfigurationFailure;
	participant: Pick<BotDocument, 'handle' | 'displayName' | 'homeWorldId' | 'homeWorldHandle'>;
};
export type RuntimePauseIntent = PauseRevision & { routing?: RoutingPauseIntent };

export type RunFinishOptions = {
	now?: number;
	pause?: PauseRevision;
	routingPause?: PauseRevision & { routing: RoutingPauseIntent };
	recoveryReason?: RecoveryFailureReason;
	/**
	 * The visit failed only because Bickr's storage was overloaded. The failure
	 * says nothing about the participant, so it neither grows nor resets the
	 * failure streak: the next visit is due after the base failure delay, and an
	 * earlier streak keeps its count and its routing start time.
	 */
	transient?: boolean;
};
export type RunJournal = RunIdentity & (
	| { kind: 'active'; lastProgressAt: number }
	| { kind: 'finalizing'; terminalType: RunTerminalType; status: 'idle' | 'failed'; message: string | null; nextDueAt: string | null; finishedAt: string; pause?: RuntimePauseIntent; recoveryReason?: RecoveryFailureReason }
);

/** One coordination row per object, retained only through its active run and
 * outstanding CAS release. Deleted after confirmed release/supersession; retries
 * overwrite it, so an unavailable D1 never produces an append-only backlog. */
const journalKey = 'run_liveness_v1';

// One fixed key per object needs no retention rule. A completed visit or a
// history reset deletes it, and a failure replaces the previous state.
const failureStateKey = 'run_failure_streak_v1';

function sameFailureIdentity(left: FailureStreakIdentity, right: FailureStreakIdentity): boolean {
	return left.participantRevision === right.participantRevision &&
		left.fixedConfiguration?.id === right.fixedConfiguration?.id &&
		left.fixedConfiguration?.revision === right.fixedConfiguration?.revision;
}

export class RunLiveness {
	private readonly storage: Pick<DurableObjectStorage, 'sql' | 'setAlarm'>;
	private readonly isStorageAvailable: () => boolean;
	private streamProgress: { runId: string; at: number } | null = null;
	private streamFlushTimer: ReturnType<typeof setTimeout> | undefined;
	constructor(
		storage: Pick<DurableObjectStorage, 'sql' | 'setAlarm'>,
		isStorageAvailable: () => boolean = () => true,
	) {
		this.storage = storage;
		this.isStorageAvailable = isStorageAvailable;
	}

	read(): RunJournal | null {
		if (!this.isStorageAvailable()) return null;
		const row = this.storage.sql.exec<{ value_json: string }>(
			'SELECT value_json FROM runtime_state WHERE key = ?', journalKey,
		).toArray()[0];
		return row ? JSON.parse(row.value_json) as RunJournal : null;
	}

	write(journal: RunJournal): void {
		this.storage.sql.exec('INSERT INTO runtime_state (key, value_json) VALUES (?, ?) ON CONFLICT(key) DO UPDATE SET value_json = excluded.value_json',
			journalKey, JSON.stringify(journal));
	}

	async begin(identity: RunIdentity & { failureIdentity: FailureStreakIdentity }, now = Date.now()): Promise<void> {
		this.write({ ...identity, kind: 'active', lastProgressAt: now });
		// Arm before any external claim or run work. A crash after the claim is
		// therefore recoverable even if tick_started was never appended.
		await this.storage.setAlarm(now + runInactivityMs);
	}

	progress(runId: string, now = Date.now()): void {
		const current = this.read();
		if (current?.kind !== 'active' || current.runId !== runId) return;
		this.write({ ...current, lastProgressAt: Math.max(now, current.lastProgressAt) });
		// Keep the earlier alarm. It reads the exact last progress time and moves
		// itself forward if necessary; no asynchronous per-token alarm writes race.
	}

	stream(runId: string, now = Date.now()): void {
		const current = this.read();
		if (current?.kind !== 'active' || current.runId !== runId) return;
		this.streamProgress = { runId, at: now };
		if (now - current.lastProgressAt >= 1000) this.flushStream();
		else if (this.streamFlushTimer === undefined) {
			this.streamFlushTimer = setTimeout(() => this.flushStream(), 1000);
		}
	}

	flushStream(): void {
		if (this.streamFlushTimer !== undefined) clearTimeout(this.streamFlushTimer);
		this.streamFlushTimer = undefined;
		const progress = this.streamProgress;
		this.streamProgress = null;
		if (progress) this.progress(progress.runId, progress.at);
	}

	// The caller's SQLite transaction also records the terminal event or its
	// recovery intent. Never count a finalizing journal a second time.
	finish(runId: string, terminalType: RunTerminalType, message: string | null, options: RunFinishOptions = {}): RunJournal | null {
		const current = this.read();
		if (!current || current.runId !== runId) return null;
		if (current.kind === 'finalizing') return current;
		const now = options.now ?? Date.now();
		const status = terminalType === 'tick_failed' ? 'failed' : 'idle';
		const routingKey = options.routingPause?.routing.failure.key;
		const failureState = current.failureIdentity && !(options.transient && terminalType === 'tick_failed')
			? this.updateFailureState(current.failureIdentity, terminalType, now, routingKey)
			: undefined;
		const finishedAt = new Date(now).toISOString();
		const nextDueAt = proposedRunNextDueAt(current.trigger, status, current.intervalMs, now, failureState?.failures);
		const pause = failureState?.routing && now - failureState.routing.firstFailedAt >= dayMs
			? options.routingPause : options.pause;
		const journal: RunJournal = {
			...current, kind: 'finalizing', terminalType, status, message, nextDueAt, finishedAt,
			...(pause ? { pause } : {}),
			...(options.recoveryReason ? { recoveryReason: options.recoveryReason } : {}),
		};
		this.write(journal);
		return journal;
	}

	private updateFailureState(
		identity: FailureStreakIdentity, terminalType: RunTerminalType, now: number, routingKey?: RoutingFailureKey,
	): FailureState | undefined {
		if (terminalType === 'tick_stopped') return;
		if (terminalType === 'tick_completed') {
			this.storage.sql.exec('DELETE FROM runtime_state WHERE key = ?', failureStateKey);
			return;
		}
		const row = this.storage.sql.exec<{ value_json: string }>(
			'SELECT value_json FROM runtime_state WHERE key = ?', failureStateKey,
		).toArray()[0];
		const saved = row ? JSON.parse(row.value_json) as FailureState : undefined;
		const prior = saved && sameFailureIdentity(saved.identity, identity) ? saved : undefined;
		const state: FailureState = { identity, failures: (prior?.failures ?? 0) + 1 };
		if (routingKey) {
			// The key builder sorts and deduplicates the sets before they reach storage.
			state.routing = prior?.routing && JSON.stringify(prior.routing.key) === JSON.stringify(routingKey)
				? prior.routing : { key: routingKey, firstFailedAt: now };
		}
		this.storage.sql.exec(
			'INSERT INTO runtime_state (key, value_json) VALUES (?, ?) ON CONFLICT(key) DO UPDATE SET value_json = excluded.value_json',
			failureStateKey, JSON.stringify(state),
		);
		return state;
	}

	clear(runId: string): void {
		if (!this.isStorageAvailable()) return;
		this.storage.sql.exec(`DELETE FROM runtime_state WHERE key = ? AND json_extract(value_json, '$.runId') = ?`, journalKey, runId);
	}
}

const progressEvents: ReadonlySet<BotRuntimeEventType> = new Set([
	'tick_started', 'input', 'provider_request', 'reasoning_message',
	'assistant_message', 'tool_call', 'tool_result', 'compaction',
]);
export function isRunProgressEvent(type: BotRuntimeEventType): boolean {
	return progressEvents.has(type);
}
