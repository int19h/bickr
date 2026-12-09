import { AsyncLocalStorage } from 'node:async_hooks';
import { TickStoppedError } from '../errors';

/** Async descendants retain their execution authority even after their caller
 * stops awaiting them. Authority is checked against the current journal, never
 * removable history. No retired-run tombstones or pending-promise registry. */
const execution = new AsyncLocalStorage<{ isCurrent: () => boolean; signal: AbortSignal }>();

export function withRunExecution<T>(isCurrent: () => boolean, signal: AbortSignal, operation: () => T): T {
	return execution.run({ isCurrent, signal }, operation);
}

/** The Stop signal of the run that owns the current async context, if any.
 * Bindings built without an explicit signal take it, so a read that waits in
 * D1 overload backoff ends when Stop aborts the run, not after the backoff. */
export function executionSignal(): AbortSignal | undefined {
	return execution.getStore()?.signal;
}

export function assertExecutionPublication(): void {
	const scope = execution.getStore();
	if (scope && !scope.isCurrent()) throw new TickStoppedError();
}

/** Finalization and historical adapters own their writes independently of the
 * live provider continuation. Use only for a synchronous settlement transaction. */
export function settleOutsideExecution<T>(operation: () => T): T {
	return execution.exit(operation);
}
