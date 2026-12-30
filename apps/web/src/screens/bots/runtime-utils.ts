import {
	isPanelLifecycleEventType,
	type BotLoopMessage,
	type BotLoopMessageLog,
	type BotRuntimeEvent,
	type BotRuntimeEventType,
	type PanelLifecycleEvent,
} from "@bickr/shared/model";
import { compactionFailedMessage } from "@bickr/shared/runtime-errors";
import { loopMessageSort } from "../../loop-message-order";
import {
	isLiveProviderLoopMessage,
	removeLiveProviderLoopMessagesForFinalizedMessages,
} from "../../loop-message-streams";

const compactionToasts = {
	pending: "Compacting loop context...",
	complete: "Loop context compacted.",
	failed: compactionFailedMessage,
} as const;

const compactionToastText: ReadonlySet<string> = new Set(Object.values(compactionToasts));

export function isPendingRuntimeCompactionToast(message: string): boolean {
	return message === compactionToasts.pending;
}

export function isRuntimeCompactionToast(message: string): boolean {
	return compactionToastText.has(message);
}

/** Keep tick lifecycle rows only, newest 240 by sequence. */
export function mergeLifecycleEvents(
	current: readonly PanelLifecycleEvent[],
	incoming: readonly PanelLifecycleEvent[],
	options?: { activeRunId?: string; dropStaleStarts?: boolean },
): PanelLifecycleEvent[] {
	const dropStaleStarts = options?.dropStaleStarts === true;
	const activeRunId = options?.activeRunId;
	const bySeq = new Map<number, PanelLifecycleEvent>();
	const keep = (event: PanelLifecycleEvent): boolean => {
		if (!isPanelLifecycleEventType(event.type)) return false;
		if (dropStaleStarts && event.type === "tick_started" && event.runId !== activeRunId) return false;
		return true;
	};
	for (const event of [...current, ...incoming]) {
		if (!keep(event)) {
			bySeq.delete(event.seq);
			continue;
		}
		bySeq.set(event.seq, { seq: event.seq, runId: event.runId, createdAt: event.createdAt, type: event.type });
	}
	return [...bySeq.values()].sort((left, right) => left.seq - right.seq).slice(-240);
}

export function runtimeCompactionMessage(event: BotRuntimeEvent): string | null {
	if (event.type !== "compaction") {
		return null;
	}
	const payload = event.payload;
	if (!payload || typeof payload !== "object" || Array.isArray(payload)) {
		return null;
	}
	const status = (payload as { status?: unknown }).status;
	if (status === "pending") return compactionToasts.pending;
	if (status === "complete") return compactionToasts.complete;
	if (status === "failed") return compactionToasts.failed;
	return null;
}

export function upsertLoopMessage(messages: BotLoopMessage[], message: BotLoopMessage): BotLoopMessage[] {
	const without = messages.filter((item) => item.seq !== message.seq || item.runId !== message.runId);
	return [...without, message].sort(loopMessageSort);
}

export function mergeLoopMessages(current: BotLoopMessage[], fetched: BotLoopMessage[]): BotLoopMessage[] {
	const retainedCurrent = removeLiveProviderLoopMessagesForFinalizedMessages(
		current.filter(isLiveProviderLoopMessage),
		fetched.filter((message) =>
			message.origin === "provider_response" || message.origin === "dropped_provider_response",
		),
	);
	const bySeq = new Map(retainedCurrent.map((message) => [loopMessageKey(message), message]));
	for (const message of fetched) {
		bySeq.set(loopMessageKey(message), message);
	}
	return [...bySeq.values()].sort(loopMessageSort);
}

export function loopMessageKey(message: BotLoopMessage): string {
	return `${message.runId}:${message.seq}`;
}

export function loopMessageOriginLabel(origin: BotLoopMessage["origin"]): string {
	switch (origin) {
		case "input":
			return "input";
		case "injection":
			return "injection";
		case "reminder":
			return "reminder";
		case "synthetic_context":
			return "synthetic context";
		case "provider_response":
			return "provider response";
		case "dropped_provider_response":
			return "invalid / dropped provider output";
		case "self_correction":
			return "self-correction";
		case "tool_result":
			return "tool result";
		case "tool_failure":
			return "tool failure";
		case "runtime_error":
			return "runtime error";
		case "compaction":
			return "compaction";
		case "legacy_migration":
			return "legacy migration";
		case "local_simulation":
			return "local simulation";
	}
}

export function loopMessageLogKindLabel(kind: BotLoopMessageLog["kind"]): string {
	switch (kind) {
		case "inference_attribution":
			return "Inference parameters";
		case "message":
			return "Message";
		case "provider_request":
			return "Provider request";
		case "provider_response":
			return "Provider response";
		case "tool_call":
			return "Tool call";
		case "tool_result":
			return "Tool result";
		case "compaction_request":
			return "Compaction request";
		case "compaction_response":
			return "Compaction response";
	}
}

export function reconnectDelayMs(attempt: number): number {
	return Math.min(30_000, 1_000 * 2 ** Math.min(attempt, 5));
}

/** Socket changes that replace the selected page. Deltas, estimates, and other audit rows stay local. */
export const selectedPageReadEventTypes: ReadonlySet<BotRuntimeEventType> = new Set([
	"tick_started",
	"tick_stop_requested",
	"tick_stopped",
	"tick_completed",
	"tick_failed",
	"compaction",
	"provider_request",
	"provider_retry",
]);

export function reconnectDelayWithJitterMs(attempt: number, randomUnit: number): number {
	const unit = Math.min(1, Math.max(0, randomUnit));
	return reconnectDelayMs(attempt) + Math.floor(unit * 1_000);
}

export function scrollLogToBottom(logRef: { current: HTMLDivElement | null }): number {
	return window.requestAnimationFrame(() => {
		const log = logRef.current;
		if (!log) {
			return;
		}
		log.scrollTop = log.scrollHeight;
		window.requestAnimationFrame(() => {
			if (logRef.current === log) {
				log.scrollTop = log.scrollHeight;
			}
		});
	});
}


export function secondsToMinutes(seconds: number): number {
	return Math.max(1, Math.round(seconds / 60));
}

export function formatTickIntervalMinutes(seconds: number): string {
	const minutes = secondsToMinutes(seconds);
	if (minutes % 1_440 === 0) {
		const days = minutes / 1_440;
		return `${days} day${days === 1 ? "" : "s"}`;
	}
	if (minutes % 60 === 0) {
		const hours = minutes / 60;
		return `${hours} hr${hours === 1 ? "" : "s"}`;
	}
	return `${minutes} min`;
}
