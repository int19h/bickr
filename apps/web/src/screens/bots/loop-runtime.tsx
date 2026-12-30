import { appendAgentLogDelta, parseAgentLogPartial } from '../../agent-log-partial';
import {
	isPanelLifecycleEventType,
	type AgentLogStreamPayload,
	type AgentLogEntry,
	type AgentLogRequest,
	type AgentLogCompactionSession,
	type BotLoopMessage,
	type BotLoopMessageLogsResponse,
	type BotLoopMessagePage,
	type BotLoopMessagesResponse,
	type BotRuntimeEvent,
	type BotRuntimeStopResult,
	type BotRuntimeStatus,
	type ManualCompactionAcceptance,
	type ManualCompactionStatus,
	type PanelLifecycleEvent,
	type PanelLogEntry,
	type PanelMessagesResponse,
	type PanelPageResponse,
	type PanelRuntimeStatus,
	type BotSummary,
	type BotTokenUsageStats,
	type UpdateBotInput,
} from "@bickr/shared/model";
import { useEffect, useLayoutEffect, useRef, useState } from "react";
import { api } from "../../api";
import { NextDueAtLabel } from "../../components/record-display";
import {
	isLiveProviderLoopMessage,
	removeLiveProviderLoopMessagesForFinalizedMessage,
	removeLiveProviderLoopMessagesForRun,
	upsertLiveProviderLoopMessage,
} from "../../loop-message-streams";
import { Confirm, Icon, textValue } from "../../ui";
import { useBotEffectiveModels } from "../../inference/bot-models";
import { LoopMessageLogsModal, LoopMessagePager } from "./loop-messages";
import { LoopChatView, chatPageNumber } from './loop-chat-view';
import { loopPageFromUrl, useLoopChatMode } from './use-loop-chat-mode';
import { AgentLogView } from "./agent-log-view";
import { AgentLogRequestModal, AgentLogSessionModal } from "./agent-log-details";
import { RuntimeRow } from "./runtime-row";
import {
	panelReadOutcome,
	panelRequestTimeoutMs,
	RuntimeReadGate,
	type PanelReadKind,
	type PanelReadOutcome,
	type RuntimeReadGateHost,
} from "./runtime-read-gate";
import {
	automaticCompactionPendingMessage,
	formatTickIntervalMinutes,
	isRuntimeCompactionToast,
	mergeLifecycleEvents,
	mergeLoopMessages,
	reconnectDelayWithJitterMs,
	runtimeCompactionMessage,
	scrollLogToBottom,
	selectedPageReadEventTypes,
	upsertLoopMessage,
} from "./runtime-utils";
import { ContextWindowBar, TokenUsagePanel } from "./token-usage";

export type RuntimeMonitorPayload = {
	type?: string;
	event?: BotRuntimeEvent;
	message?: string;
	loopMessage?: BotLoopMessage;
	seq?: number;
	deletedAt?: string;
	runId?: string;
};

const monitorOpenFallbackMs = 3_000;
const monitorStableResetMs = 60_000;
const compactionMessages = {
	pending: "Compacting loop chat...",
	succeeded: "Chat compacted.",
	skipped: "There is no new loop history to compact.",
	partial: "Some history was compacted.",
	batch: (number: number) => `Batch ${number}.`,
};

function compactionFeedback(outcome: ManualCompactionStatus["outcome"]): string {
	if (outcome.kind === "failed") return outcome.message;
	if (outcome.kind === "partial") return `${compactionMessages.partial} ${outcome.message}`;
	return compactionMessages[outcome.kind];
}

type PageReadPlan = {
	token: number;
	page?: number;
	sourceCompactionSeq?: number | null;
	watchedMessageSeq?: number;
	expectedSourceCompactionSeq?: number | null;
	resolverAttempt?: number;
};

type SourceLookup = {
	requestSeq: number;
	runId: string;
	generation: number;
	result: Awaited<ReturnType<typeof api<BotLoopMessageLogsResponse>>> | null;
};

type DetailIntent =
	| { kind: 'request'; id: string; generation: number }
	| { kind: 'session'; id: string; generation: number }
	| { kind: 'logs'; seq: number; generation: number };

type RequestLogEntry = Extract<AgentLogEntry, { kind: 'live' | 'message' }>;

function ignoresStreamDelta(entry: RequestLogEntry | undefined, delta: { attemptId?: number; deltaRevision?: number }): boolean {
	if (!entry) return false;
	if (entry.kind === 'message') return true;
	if (entry.attemptId !== undefined && delta.attemptId !== undefined && entry.attemptId !== delta.attemptId) return delta.attemptId < entry.attemptId;
	return entry.response !== null || (entry.deltaRevision !== undefined && delta.deltaRevision !== undefined && delta.deltaRevision <= entry.deltaRevision);
}

type DetailReadKind = 'logs' | 'request' | 'session';

function detailReadKey(kind: DetailReadKind, generation: number, id: string): string {
	return `${kind}:${generation}:${id}`;
}

function parseDetailReadKey(key: string): { kind: DetailReadKind; generation: number; id: string } | null {
	const first = key.indexOf(':');
	const second = first === -1 ? -1 : key.indexOf(':', first + 1);
	if (first <= 0 || second <= first + 1) return null;
	const kind = key.slice(0, first);
	if (kind !== 'logs' && kind !== 'request' && kind !== 'session') return null;
	const generation = Number(key.slice(first + 1, second));
	if (!Number.isInteger(generation)) return null;
	return { kind, generation, id: key.slice(second + 1) };
}

export function BotRuntimePanel({
	bot,
	busy,
	onSave,
}: {
	bot: BotSummary;
	busy: boolean;
	onSave: (botId: string, draft: UpdateBotInput) => Promise<boolean>;
}) {
	const chat = useLoopChatMode();
	const [startingTick, setStartingTick] = useState(false);
	const [chatNavigation, setChatNavigation] = useState(0);
	const [deletedSeqs, setDeletedSeqs] = useState<ReadonlySet<number>>(new Set());
	const chatNoticeRef = useRef(false);
	const previousChatRef = useRef(chat.open);
	const normalRestoreRef = useRef<{ page: number; top: number } | null>(null);
	const detailGenerationRef = useRef(0);
	const [status, setStatus] = useState<BotRuntimeStatus | null>(null);
	const [events, setEvents] = useState<PanelLifecycleEvent[]>([]);
	const [loopEntries, setLoopEntries] = useState<AgentLogEntry[]>([]);
	const [requestDetail, setRequestDetail] = useState<AgentLogRequest | null>(null);
	const [requestErrors, setRequestErrors] = useState(false);
	const [sessionDetail, setSessionDetail] = useState<AgentLogCompactionSession | null>(null);
	const pendingRequestIdRef = useRef<string | null>(null);
	const pendingSessionIdRef = useRef<string | null>(null);
	// The socket, read at page completion. React state can still be one render behind.
	const monitorConnectedRef = useRef(false);
	// Set when the socket opens. The next accepted page is the reconcile read.
	const refreshDetailAfterPageRef = useRef(false);
	const refreshOpenPendingDetailsRef = useRef<() => void>(() => {});
	const [loopMessages, setLoopMessages] = useState<BotLoopMessage[]>([]);
	const [loopMessagePage, setLoopMessagePage] = useState<BotLoopMessagePage | null>(null);
	const [openLoopMessageLogs, setOpenLoopMessageLogs] = useState<BotLoopMessageLogsResponse | null>(null);
	const [loopMessageLogLoadingSeq, setLoopMessageLogLoadingSeq] = useState<number | null>(null);
	const [loopMessageLogError, setLoopMessageLogError] = useState("");
	const [deletingLoopMessageSeq, setDeletingLoopMessageSeq] = useState<number | null>(null);
	const [tokenUsage, setTokenUsage] = useState<BotTokenUsageStats | null>(null);
	const [connected, setConnected] = useState(false);
	const [injection, setInjection] = useState("");
	const [injecting, setInjecting] = useState(false);
	const injectionPendingRef = useRef(false);
	const [archiveRefreshKey, setArchiveRefreshKey] = useState(0);
	const archiveRefreshPendingRef = useRef(false);
	const [message, setMessage] = useState("");
	const [automaticCompactionRun, setAutomaticCompactionRun] = useState<string | null>(null);
	const [togglingEnabled, setTogglingEnabled] = useState(false);
	const [clearConfirm, setClearConfirm] = useState(false);
	const [compactConfirm, setCompactConfirm] = useState(false);
	const [submittingCompact, setSubmittingCompact] = useState(false);
	const compactPostGate = useRef<RuntimeReadGate | null>(null);
	const [compactBatch, setCompactBatch] = useState<{ runId: string; index: number } | null>(null);
	const logRef = useRef<HTMLDivElement | null>(null);
	const sessionAnchorRef = useRef<string | null>(null);
	const sourceMessageRef = useRef<HTMLDivElement | null>(null);
	const sourceMessageScrolledRef = useRef(false);
	const sourceMessageRetriedRef = useRef(false);
	const sourceLookupPendingRef = useRef(false);
	// Set when hide aborts a lookup. The replacement read chooses the page.
	const sourceCancelledRef = useRef(false);
	const sourceNavigationGenerationRef = useRef(0);
	const [sourceMessage, setSourceMessage] = useState<{ botId: string; seq: number; runId: string; requestSeq: number; generation: number } | null>(null);
	const shouldStickToBottomRef = useRef(true);
	const latestPersistentEventSeqRef = useRef(0);
	const eventCursorKnownRef = useRef(false);
	const eventCursorReadyRef = useRef(false);
	const socketHighRef = useRef<number | null>(null);
	const currentLoopPageRef = useRef(1);
	const watchedMessageSeqRef = useRef<number | undefined>(undefined);
	const compactionSourcesRef = useRef(new Set<string>());
	const currentLoopSourceCompactionSeqRef = useRef<number | null>(null);
	const selectedPageUnresolvedRef = useRef(false);
	const streamRevisionRef = useRef(0);
	// Keep only the current snapshot. Reject old frames before they enter the refresh buffer.
	const streamSnapshotEntriesRef = useRef(new Map<string, RequestLogEntry>());
	const liveUpdatesRef = useRef(new Map<string, { revision: number; runId: string; attemptId?: number; deltas: Array<AgentLogStreamPayload & { arrival: number; revision?: number }> }>());
	const endedRunsRef = useRef(new Set<string>());
	const eventsBaselinePendingRef = useRef(true);
	const usageRequestGenerationRef = useRef(0);
	const reconnectAttemptRef = useRef(0);
	const readGenerationRef = useRef(0);
	const navigationTokenRef = useRef(0);
	const planRef = useRef<PageReadPlan | null>(null);
	const snapshotKeyRef = useRef("");
	const statusRef = useRef<BotRuntimeStatus | null>(null);
	// Releases have no event sequence. A read records the ones that arrive while it is in flight.
	const pageReadInFlightRef = useRef(false);
	const releasesDuringReadRef = useRef(new Set<string>());
	const settledReleasesRef = useRef(new Set<string>());
	const releaseReadRequestedRef = useRef(new Set<string>());
	const detailReadActiveRef = useRef(false);
	const detailChangedDuringReadRef = useRef(false);
	const gateRef = useRef<RuntimeReadGate | null>(null);
	const hostRef = useRef<RuntimeReadGateHost | null>(null);
	const panelVisibleRef = useRef(typeof document === "undefined" || document.visibilityState !== "hidden");
	const [panelVisible, setPanelVisible] = useState(panelVisibleRef.current);
	const pendingInferenceRef = useRef<{ requestSeq: number; runId: string; generation: number } | null>(null);
	const monitorReadyRef = useRef(false);
	const archiveBodiesRef = useRef(new Map<string, BotLoopMessagesResponse | null>());
	const onPanelVisibleRef = useRef<() => void>(() => {});
	const sourceLookupRef = useRef<SourceLookup | null>(null);
	const detailIntentRef = useRef<DetailIntent | null>(null);
	const runtimeEnabled = status?.enabled ?? bot.tickSettings.enabled;
	const compaction = status?.manualCompaction;
	const compactPending = submittingCompact || compaction?.outcome.kind === 'pending';
	const currentLoopPage = loopMessagePage?.currentPage ?? 1;
	// The model this participant actually runs is resolved by the server from
	// its configuration, so the panel and the token-usage breakdown agree with
	// the runtime instead of with a stale stored settings cascade.
	// A hidden panel does not ask. Visibility resumes the request with the cursor kept.
	const currentModel = useBotEffectiveModels([bot.id], !panelVisible).modelByBotId[bot.id] ?? "";
	hostRef.current = {
		run: (kind, signal, key) => runPanelRead(kind, signal, key),
		snapshotKey: () => snapshotKeyRef.current,
		isRunning: () => statusRef.current?.status === "running",
	};
	refreshOpenPendingDetailsRef.current = () => {
		if (detailReadActiveRef.current) detailChangedDuringReadRef.current = true;
		const generation = detailGenerationRef.current;
		const requestId = pendingRequestIdRef.current;
		if (requestId) void gateRef.current?.demandKeyed("detail", detailReadKey("request", generation, requestId));
		const sessionId = pendingSessionIdRef.current;
		if (sessionId) void gateRef.current?.demandKeyed("detail", detailReadKey("session", generation, sessionId));
	};

	useEffect(() => {
		let closed = false;
		let deliberate = false;
		let reconnectTimer: number | undefined;
		let heartbeatTimer: number | undefined;
		let fallbackTimer: number | undefined;
		let stableTimer: number | undefined;
		let socket: WebSocket | null = null;
		let lastMonitorMessageAt = Date.now();
		const gate = new RuntimeReadGate({
			run: (kind, signal, key) => hostRef.current?.run(kind, signal, key) ?? Promise.resolve("aborted"),
			snapshotKey: () => hostRef.current?.snapshotKey() ?? "",
			isRunning: () => hostRef.current?.isRunning() ?? false,
		});
		gateRef.current = gate;
		shouldStickToBottomRef.current = !new URLSearchParams(window.location.search).has("inference");
		closeDetails();
		setSourceMessage(null);
		sourceMessageScrolledRef.current = false;
		sourceMessageRetriedRef.current = false;
		sourceLookupPendingRef.current = false;
		sourceCancelledRef.current = false;
		latestPersistentEventSeqRef.current = 0;
		eventCursorKnownRef.current = false;
		eventCursorReadyRef.current = false;
		socketHighRef.current = null;
		currentLoopPageRef.current = loopPageFromUrl();
		selectedPageUnresolvedRef.current = currentLoopPageRef.current > 1;
		currentLoopSourceCompactionSeqRef.current = null;
		watchedMessageSeqRef.current = undefined;
		compactionSourcesRef.current.clear();
		usageRequestGenerationRef.current += 1;
		monitorReadyRef.current = false;
		reconnectAttemptRef.current = 0;
		streamRevisionRef.current = 0;
		liveUpdatesRef.current.clear();
		endedRunsRef.current.clear();
		eventsBaselinePendingRef.current = true;
		normalRestoreRef.current = null;
		chat.normalScroll.current = 0;
		setStartingTick(false);
		setSubmittingCompact(false);
		setCompactConfirm(false);
		setCompactBatch(null);
		compactPostGate.current = null;
		setAutomaticCompactionRun(null);
		setMessage("");
		setInjection('');
		setDeletedSeqs(new Set());
		setStatus(null);
		setEvents([]);
		setLoopMessages([]);
		streamSnapshotEntriesRef.current.clear();
		setLoopEntries([]);
		setRequestDetail(null);
		setSessionDetail(null);
		setLoopMessagePage(null);
		setOpenLoopMessageLogs(null);
		setLoopMessageLogLoadingSeq(null);
		setLoopMessageLogError("");
		setDeletingLoopMessageSeq(null);
		setTokenUsage(null);
		setConnected(false);
		statusRef.current = null;
		pageReadInFlightRef.current = false;
		releasesDuringReadRef.current = new Set();
		settledReleasesRef.current = new Set();
		releaseReadRequestedRef.current = new Set();
		detailReadActiveRef.current = false;
		detailChangedDuringReadRef.current = false;
		snapshotKeyRef.current = "";
		planRef.current = null;
		pendingRequestIdRef.current = null;
		pendingSessionIdRef.current = null;
		monitorConnectedRef.current = false;
		refreshDetailAfterPageRef.current = false;
		readGenerationRef.current += 1;

		const protocol = window.location.protocol === "https:" ? "wss:" : "ws:";
		const monitorUrl = `${protocol}//${window.location.host}/api/me/bots/${encodeURIComponent(bot.id)}/runtime/monitor`;

		function clearReconnectTimer(): void {
			if (reconnectTimer !== undefined) {
				window.clearTimeout(reconnectTimer);
				reconnectTimer = undefined;
			}
		}

		function clearHeartbeatTimer(): void {
			if (heartbeatTimer !== undefined) {
				window.clearInterval(heartbeatTimer);
				heartbeatTimer = undefined;
			}
		}

		function clearNamedTimer(current: number | undefined): number | undefined {
			if (current !== undefined) window.clearTimeout(current);
			return undefined;
		}

		function scheduleReconnect(): void {
			if (closed || deliberate || reconnectTimer !== undefined || !panelVisibleRef.current) return;
			const delay = reconnectDelayWithJitterMs(reconnectAttemptRef.current, Math.random());
			reconnectAttemptRef.current += 1;
			reconnectTimer = window.setTimeout(() => {
				reconnectTimer = undefined;
				connectMonitor();
			}, delay);
		}

		// One usage read for this opening of the panel. A reconnect keeps the stats on screen.
		let initialUsageArmed = false;
		function armInitialUsage(): void {
			if (initialUsageArmed || !panelVisibleRef.current) return;
			initialUsageArmed = true;
			requestTokenUsage();
		}

		function armFallback(): void {
			fallbackTimer = clearNamedTimer(fallbackTimer);
			fallbackTimer = window.setTimeout(() => {
				fallbackTimer = undefined;
				if (closed || !panelVisibleRef.current || socket?.readyState === WebSocket.OPEN) return;
				monitorReadyRef.current = true;
				void refreshLog();
				armInitialUsage();
				onPanelVisibleRef.current();
			}, monitorOpenFallbackMs);
		}

		function armStable(): void {
			stableTimer = clearNamedTimer(stableTimer);
			stableTimer = window.setTimeout(() => {
				stableTimer = undefined;
				reconnectAttemptRef.current = 0;
			}, monitorStableResetMs);
		}

		function noteDetailChange(): void {
			if (detailReadActiveRef.current) detailChangedDuringReadRef.current = true;
		}

		function refreshPendingDetails(): void {
			refreshOpenPendingDetailsRef.current();
		}

		function noteMonitorReady(): void {
			monitorReadyRef.current = true;
			onPanelVisibleRef.current();
		}

		function noteMonitorOpened(): void {
			eventCursorReadyRef.current = false;
			socketHighRef.current = null;
			setMessage((current) => isRuntimeCompactionToast(current) ? "" : current);
			setAutomaticCompactionRun(null);
		}

		function hidePanel(): void {
			if (!panelVisibleRef.current) return;
			panelVisibleRef.current = false;
			setPanelVisible(false);
			deliberate = true;
			monitorReadyRef.current = false;
			readGenerationRef.current += 1;
			usageRequestGenerationRef.current += 1;
			clearReconnectTimer();
			clearHeartbeatTimer();
			fallbackTimer = clearNamedTimer(fallbackTimer);
			stableTimer = clearNamedTimer(stableTimer);
			monitorConnectedRef.current = false;
			refreshDetailAfterPageRef.current = false;
			setConnected(false);
			gate.setConnected(false);
			gate.setVisible(false);
			if (socket) {
				const previous = socket;
				socket = null;
				previous.close();
			}
		}

		function showPanel(): void {
			if (closed || panelVisibleRef.current) return;
			panelVisibleRef.current = true;
			setPanelVisible(true);
			deliberate = false;
			gate.setVisible(true);
			connectMonitor();
			armFallback();
		}

		function noteSocketSeq(seq: number): void {
			if (!Number.isInteger(seq) || seq < 0) return;
			if (!eventCursorReadyRef.current) {
				socketHighRef.current = Math.max(socketHighRef.current ?? 0, seq);
				return;
			}
			if (seq <= latestPersistentEventSeqRef.current + 1) {
				latestPersistentEventSeqRef.current = Math.max(latestPersistentEventSeqRef.current, seq);
				if (socketHighRef.current !== null && socketHighRef.current <= latestPersistentEventSeqRef.current) {
					socketHighRef.current = null;
				}
				return;
			}
			socketHighRef.current = Math.max(socketHighRef.current ?? 0, seq);
		}

		function handleMonitorPayload(payload: RuntimeMonitorPayload): void {
			if (payload.type === "runtime_released") {
				const runId = payload.runId;
				if (!runId || settledReleasesRef.current.has(runId)) return;
				// The displayed status can predate this visit. Compare the release with the
				// snapshot that was already in flight, and request a page only when none is.
				rememberEndedRun(runId);
				if (pageReadInFlightRef.current) {
					releasesDuringReadRef.current.add(runId);
					return;
				}
				if (releaseReadRequestedRef.current.has(runId)) return;
				releaseReadRequestedRef.current.add(runId);
				void requestPage("soon");
				return;
			}
			if (payload.type === "history_cleared") {
				setAutomaticCompactionRun(null);
				setChatNavigation(current => current + 1);
				liveUpdatesRef.current.clear();
				setEvents([]);
				setLoopMessages([]);
				streamSnapshotEntriesRef.current.clear();
				setLoopEntries([]);
				setLoopMessagePage(null);
				setOpenLoopMessageLogs(null);
				setDeletingLoopMessageSeq(null);
				currentLoopPageRef.current = 1;
				currentLoopSourceCompactionSeqRef.current = null;
				setMessage("Loop history erased.");
				void requestPage("soon");
				refreshPendingDetails();
				return;
			}
			if (payload.type === "loop_messages_reset") {
				setAutomaticCompactionRun(null);
				setOpenLoopMessageLogs(null);
				setDeletingLoopMessageSeq(null);
				// A compaction renumbers nested pages. Preserve the generation anchor
				// and resolve its new page from the authoritative page-1 index.
				void requestPage("soon");
				refreshPendingDetails();
				return;
			}
			if (payload.type === "pong") {
				return;
			}
			if (payload.type === "event_deleted" && Number.isInteger(payload.seq)) {
				setEvents((current) => current.filter((item) => item.seq !== payload.seq));
				void requestPage("soon");
				refreshPendingDetails();
				return;
			}
			if (payload.type === "loop_message_deleted" && Number.isInteger(payload.seq)) {
				setDeletedSeqs(current => new Set([...current, payload.seq!]));
				setLoopMessages((current) => current.filter((item) => item.seq !== payload.seq));
				setLoopEntries(current => current.filter(entry => entry.kind !== 'message' || entry.message.seq !== payload.seq));
				setOpenLoopMessageLogs((current) => current && current.message.seq === payload.seq ? null : current);
				setDeletingLoopMessageSeq((current) => current === payload.seq ? null : current);
				void requestPage("soon");
				refreshPendingDetails();
				return;
			}
			if (payload.type === "loop_message" && payload.loopMessage) {
				if (currentLoopPageRef.current !== 1) {
					return;
				}
				setLoopMessages((current) => upsertLoopMessage(removeLiveProviderLoopMessagesForFinalizedMessage(current, payload.loopMessage!), payload.loopMessage!));
				void requestPage("soon");
				refreshPendingDetails();
				return;
			}
			if (payload.type === "stream_delta" && payload.event) {
				if (currentLoopPageRef.current !== 1) {
					return;
				}
				if (endedRunsRef.current.has(payload.event.runId)) return;
				const delta = payload.event.payload as AgentLogStreamPayload;
				if (delta.requestId) {
					if (ignoresStreamDelta(streamSnapshotEntriesRef.current.get(delta.requestId), delta)) return;
					const arrival = ++streamRevisionRef.current;
					const currentUpdate = liveUpdatesRef.current.get(delta.requestId);
					if (currentUpdate?.attemptId !== undefined && delta.attemptId !== undefined && delta.attemptId < currentUpdate.attemptId) return;
					const previousRevision = currentUpdate?.deltas.at(-1)?.revision;
					if (currentUpdate?.attemptId === delta.attemptId && previousRevision !== undefined && delta.deltaRevision !== undefined && delta.deltaRevision <= previousRevision) return;
					const previous = currentUpdate?.attemptId !== undefined && delta.attemptId !== undefined && currentUpdate.attemptId !== delta.attemptId ? undefined : currentUpdate;
					const update = previous ?? { revision: arrival, runId: payload.event.runId, attemptId: delta.attemptId, deltas: [] };
					update.revision = arrival;
					update.attemptId = delta.attemptId ?? update.attemptId;
					update.deltas.push({ ...delta, arrival, revision: delta.deltaRevision });
					liveUpdatesRef.current.set(delta.requestId, update);
					setLoopEntries(current => {
						const existing = current.find((entry): entry is RequestLogEntry => (entry.kind === 'live' || entry.kind === 'message') && entry.requestId === delta.requestId);
						if (ignoresStreamDelta(existing, delta)) return current;
						const old = existing?.kind === 'live' && (existing.attemptId === undefined || delta.attemptId === undefined || existing.attemptId === delta.attemptId) ? existing : undefined;
						const partial = appendAgentLogDelta(parseAgentLogPartial(old?.partialResponse ?? null), delta);
						const live: AgentLogEntry = { kind: 'live', position: Number.MAX_SAFE_INTEGER, requestId: delta.requestId!, runId: payload.event!.runId, attempts: old?.kind === 'live' ? old.attempts : { count: 1, failures: [] }, partialResponse: JSON.stringify(partial), response: null, deltaRevision: delta.deltaRevision ?? old?.deltaRevision, attemptId: delta.attemptId ?? old?.attemptId };
						return [...current.filter(entry => entry.kind !== 'live' || entry.requestId !== delta.requestId), live];
					});
				}
				setLoopMessages((current) => upsertLiveProviderLoopMessage(current, payload.event!));
				return;
			}
			if (payload.event) {
				const event = payload.event;
				const duplicate = Number.isInteger(event.seq) && event.seq <= latestPersistentEventSeqRef.current && event.type !== "compaction";
				if (Number.isInteger(event.seq)) noteSocketSeq(event.seq);
				if (isPanelLifecycleEventType(event.type)) {
					const lifecycle: PanelLifecycleEvent = { seq: event.seq, runId: event.runId, createdAt: event.createdAt, type: event.type };
					setEvents((current) => mergeLifecycleEvents(current, [lifecycle]));
				}
				const compactionEvent = event.type === 'compaction' ? event.payload as { mode?: unknown; status?: unknown; batchIndex?: unknown } | null : null;
				if (compactionEvent?.mode === 'manual') {
					const batchIndex = compactionEvent.batchIndex;
					if (typeof batchIndex === 'number') setCompactBatch(current => ({
						runId: event.runId, index: current?.runId === event.runId ? Math.max(current.index, batchIndex) : batchIndex,
					}));
				} else if (compactionEvent?.mode === 'auto') {
					if (compactionEvent.status === 'pending' && !endedRunsRef.current.has(event.runId)) {
						setMessage("");
						setAutomaticCompactionRun(event.runId);
					} else {
						setAutomaticCompactionRun(current => current === event.runId ? null : current);
						const compactionMessage = runtimeCompactionMessage(event);
						if (compactionMessage) setMessage(compactionMessage);
					}
				}
				const terminal = event.type === "tick_completed" || event.type === "tick_failed" || event.type === "tick_stopped";
				if (terminal) {
					rememberEndedRun(event.runId);
					noteDetailChange();
					setLoopEntries(current => current.filter(entry => entry.kind !== 'live' || entry.runId !== event.runId));
					if (currentLoopPageRef.current === 1) {
						setLoopMessages((current) => removeLiveProviderLoopMessagesForRun(current, event.runId));
					}
				}
				// Deltas, estimates, duplicate frames, and other audit rows stay local.
				// A frame before the baseline must not discard that in-flight panel read.
				// Its sequence stays in socket high water until the snapshot covers it.
				if (!duplicate && eventCursorReadyRef.current && selectedPageReadEventTypes.has(event.type)) {
					void requestPage("soon");
					refreshPendingDetails();
				}
			}
			if (payload.message) {
				setMessage(payload.message);
			}
		}

		function noteSocketDown(currentSocket: WebSocket): void {
			if (closed || deliberate || socket !== currentSocket) return;
			monitorConnectedRef.current = false;
			setConnected(false);
			gate.setConnected(false);
			eventCursorReadyRef.current = false;
			socketHighRef.current = null;
			clearHeartbeatTimer();
			stableTimer = clearNamedTimer(stableTimer);
			scheduleReconnect();
		}

		function connectMonitor(): void {
			if (closed || !panelVisibleRef.current) {
				return;
			}
			clearReconnectTimer();
			clearHeartbeatTimer();
			if (socket && socket.readyState !== WebSocket.CLOSED) {
				const previousSocket = socket;
				socket = null;
				previousSocket.close();
			}
			const currentSocket = new WebSocket(`${monitorUrl}?replay=0`);
			socket = currentSocket;
			currentSocket.onopen = () => {
				if (closed || socket !== currentSocket) {
					return;
				}
				noteMonitorOpened();
				lastMonitorMessageAt = Date.now();
				monitorConnectedRef.current = true;
				refreshDetailAfterPageRef.current = true;
				setConnected(true);
				gate.setConnected(true);
				fallbackTimer = clearNamedTimer(fallbackTimer);
				armStable();
				void refreshLog();
				armInitialUsage();
				noteMonitorReady();
				heartbeatTimer = window.setInterval(() => {
					if (socket !== currentSocket || currentSocket.readyState !== WebSocket.OPEN) {
						clearHeartbeatTimer();
						return;
					}
					if (Date.now() - lastMonitorMessageAt > 45_000) {
						currentSocket.close();
						return;
					}
					currentSocket.send(JSON.stringify({ type: "ping" }));
				}, 15_000);
			};
			currentSocket.onclose = () => {
				noteSocketDown(currentSocket);
			};
			currentSocket.onerror = () => {
				noteSocketDown(currentSocket);
				currentSocket.close();
			};
			currentSocket.onmessage = (event) => {
				if (closed || socket !== currentSocket) {
					return;
				}
				lastMonitorMessageAt = Date.now();
				try {
					handleMonitorPayload(JSON.parse(event.data) as RuntimeMonitorPayload);
				} catch (error) {
					setMessage(error instanceof Error ? error.message : "Failed to read the monitor update.");
				}
			};
		}

		function onVisibility(): void {
			if (document.visibilityState === "hidden") hidePanel();
			else showPanel();
		}
		document.addEventListener("visibilitychange", onVisibility);
		window.addEventListener("pagehide", hidePanel);
		window.addEventListener("pageshow", showPanel);
		if (panelVisibleRef.current) {
			gate.setVisible(true);
			connectMonitor();
			armFallback();
		}
		return () => {
			closed = true;
			deliberate = true;
			readGenerationRef.current += 1;
			usageRequestGenerationRef.current += 1;
			clearReconnectTimer();
			clearHeartbeatTimer();
			fallbackTimer = clearNamedTimer(fallbackTimer);
			stableTimer = clearNamedTimer(stableTimer);
			document.removeEventListener("visibilitychange", onVisibility);
			window.removeEventListener("pagehide", hidePanel);
			window.removeEventListener("pageshow", showPanel);
			gate.dispose();
			if (gateRef.current === gate) gateRef.current = null;
			if (socket) {
				const previous = socket;
				socket = null;
				previous.close();
			}
		};
	}, [bot.id]);

	useEffect(() => {
		if (!panelVisible || compaction?.outcome.kind !== 'pending') return;
		const timer = window.setInterval(() => void gateRef.current?.demandPage('soon'), 5_000);
		return () => window.clearInterval(timer);
	}, [bot.id, panelVisible, compaction?.sessionId, compaction?.outcome.kind]);

	useEffect(() => {
		if (!shouldStickToBottomRef.current) {
			return undefined;
		}
		const frame = scrollLogToBottom(logRef);
		return () => window.cancelAnimationFrame(frame);
	}, [loopMessages, loopEntries, chat.open]);

	useEffect(() => {
		const id = sessionAnchorRef.current;
		if (!id || !logRef.current) return;
		const notice = document.getElementById(`loop-session-${id}`);
		if (!notice || !logRef.current.contains(notice)) return;
		sessionAnchorRef.current = null;
		shouldStickToBottomRef.current = false;
		notice.scrollIntoView({ block: "center" });
	}, [loopEntries, loopMessagePage]);

	useEffect(() => {
		if (!sourceMessage || sourceMessage.botId !== bot.id || sourceMessageScrolledRef.current || sourceLookupPendingRef.current || !loopMessagePage) {
			return;
		}
		if (!sourceMessageRef.current) {
			// Compaction can move the message after its lookup but before the page
			// arrives. Resolve once more rather than guessing from sequence ranges.
			if (!sourceMessageRetriedRef.current) {
				sourceMessageRetriedRef.current = true;
				void navigateToSourceInference(sourceMessage.requestSeq, sourceMessage.runId, sourceMessage.generation);
			} else {
				setLoopMessageLogError("The source inference is no longer available on its loop page.");
				setSourceMessage(null);
			}
			return;
		}
		const frame = window.requestAnimationFrame(() => {
			const row = sourceMessageRef.current;
			if (!row) return;
			shouldStickToBottomRef.current = false;
			row.scrollIntoView({ block: "center" });
			sourceMessageScrolledRef.current = true;
		});
		return () => window.cancelAnimationFrame(frame);
	}, [bot.id, sourceMessage, loopMessages, loopMessagePage]);

	useEffect(() => {
		const log = logRef.current;
		if (!log || typeof ResizeObserver === "undefined") {
			return undefined;
		}
		const observer = new ResizeObserver(() => {
			if (shouldStickToBottomRef.current) {
				scrollLogToBottom(logRef);
			}
		});
		observer.observe(log);
		Array.from(log.children).forEach((child) => observer.observe(child));
		return () => observer.disconnect();
	}, [loopMessages, loopEntries, chat.open]);

	useLayoutEffect(() => {
		if (!chat.open && previousChatRef.current) normalRestoreRef.current = { page: loopPageFromUrl(), top: chat.normalScroll.current };
		previousChatRef.current = chat.open;
		const saved = normalRestoreRef.current;
		if (!chat.open && saved && loopMessagePage?.currentPage === saved.page && currentLoopPageRef.current === saved.page) {
			shouldStickToBottomRef.current = false;
			if (logRef.current) logRef.current.scrollTop = saved.top;
			normalRestoreRef.current = null;
			document.querySelector<HTMLButtonElement>('.loop-chat-enter')?.focus({ preventScroll: true });
		}
	}, [chat.open, loopMessagePage, loopEntries]);
	useEffect(() => {
		const navigate = () => {
			const selected = loopPageFromUrl();
			if (selected !== currentLoopPageRef.current) void switchLoopPage(selected);
		};
		window.addEventListener('popstate', navigate);
		return () => window.removeEventListener('popstate', navigate);
	}, [loopMessagePage]);

	useEffect(() => {
		if (!chatNoticeRef.current) return;
		const notice = logRef.current?.querySelector('[id^="loop-session-"]');
		if (notice) { chatNoticeRef.current = false; shouldStickToBottomRef.current = false; notice.scrollIntoView({ block: 'center' }); }
	}, [loopEntries]);
	function trackLogScroll(): void {
		if (sourceMessage) {
			shouldStickToBottomRef.current = false;
			return;
		}
		const log = logRef.current;
		if (!log) {
			shouldStickToBottomRef.current = true;
			return;
		}
		shouldStickToBottomRef.current = log.scrollHeight - log.scrollTop - log.clientHeight <= 24;
	}

	function rememberEndedRun(runId: string, options?: { requestUsage?: boolean }): void {
		setAutomaticCompactionRun(current => current === runId ? null : current);
		const added = !endedRunsRef.current.has(runId);
		endedRunsRef.current.add(runId);
		// Only recent runs can still have delayed socket frames or snapshots.
		if (endedRunsRef.current.size > 1_000) endedRunsRef.current.delete(endedRunsRef.current.values().next().value!);
		for (const [id, update] of liveUpdatesRef.current) if (update.runId === runId) liveUpdatesRef.current.delete(id);
		// Snapshots repeat terminal events. Usage is requested only for a newly recorded run,
		// and the first snapshot after mount or a bot switch declines the request.
		if (added && options?.requestUsage !== false) requestTokenUsage();
	}

	function startPendingInference(): void {
		const pending = pendingInferenceRef.current;
		if (!pending || !panelVisibleRef.current || !monitorReadyRef.current) return;
		pendingInferenceRef.current = null;
		void navigateToSourceInference(pending.requestSeq, pending.runId, pending.generation);
	}
	onPanelVisibleRef.current = startPendingInference;

	function queuePagePlan(plan: Omit<PageReadPlan, 'token'>): void {
		navigationTokenRef.current += 1;
		planRef.current = { ...plan, token: navigationTokenRef.current };
	}

	function requestPage(mode: 'now' | 'soon'): Promise<void> {
		readGenerationRef.current += 1;
		return gateRef.current?.demandPage(mode) ?? Promise.resolve();
	}

	function refreshAuthoritativeCurrentPage(): Promise<void> {
		navigationTokenRef.current += 1;
		planRef.current = null;
		return requestPage('now');
	}

	function refreshLog(options?: { usage?: boolean }): Promise<void> {
		archiveRefreshPendingRef.current = true;
		if (options?.usage) requestTokenUsage();
		// Hide cancelled this lookup. Its replacement read requests the page.
		// A page started now would keep the plan from before that read.
		if (sourceCancelledRef.current) return Promise.resolve();
		return refreshAuthoritativeCurrentPage();
	}

	function authoritativePlan(): PageReadPlan {
		// An archive URL has no source identity until its first page map arrives.
		if (selectedPageUnresolvedRef.current) {
			return { token: navigationTokenRef.current, page: currentLoopPageRef.current };
		}
		const sourceCompactionSeq = currentLoopSourceCompactionSeqRef.current;
		return {
			token: navigationTokenRef.current,
			sourceCompactionSeq,
			watchedMessageSeq: sourceCompactionSeq === null ? watchedMessageSeqRef.current : undefined,
		};
	}

	function activePlan(): PageReadPlan {
		const pending = planRef.current;
		if (pending && pending.token === navigationTokenRef.current) return pending;
		return authoritativePlan();
	}

	function releaseStillRunning(status: BotRuntimeStatus, runId: string): boolean {
		return status.status === "running" && status.activeRunId === runId;
	}

	function observeReleases(status: BotRuntimeStatus, alreadyFollowing: boolean): void {
		let follow = false;
		for (const runId of releasesDuringReadRef.current) {
			if (releaseStillRunning(status, runId)) follow = true;
			else settledReleasesRef.current.add(runId);
		}
		releasesDuringReadRef.current.clear();
		for (const runId of releaseReadRequestedRef.current) {
			if (!releaseStillRunning(status, runId)) settledReleasesRef.current.add(runId);
			releaseReadRequestedRef.current.delete(runId);
		}
		// One later read when this snapshot is older than a release that arrived during it.
		// A second running answer does not start another read.
		if (follow && !alreadyFollowing) void requestPage("soon");
	}

	function rememberStatus(next: BotRuntimeStatus): void {
		const previous = statusRef.current;
		statusRef.current = next;
		setStatus(next);
		setAutomaticCompactionRun(current => next.status === "running" && next.activeRunId === current ? current : null);
		// The first status is the baseline. Leaving that running visit, or replacing its run,
		// is the same ending as a terminal frame or a release.
		if (previous?.status !== "running" || !previous.activeRunId) return;
		if (next.status === "running" && next.activeRunId === previous.activeRunId) return;
		rememberEndedRun(previous.activeRunId);
	}

	function rememberSnapshot(pageInfo: BotLoopMessagePage, messages: BotLoopMessage[], entries: AgentLogEntry[]): void {
		const current = statusRef.current;
		const tail = messages.at(-1);
		let liveAttempt = 0;
		for (const update of liveUpdatesRef.current.values()) {
			if (update.attemptId !== undefined && update.attemptId > liveAttempt) liveAttempt = update.attemptId;
		}
		const liveRevisions: string[] = [];
		for (const entry of entries) {
			if (entry.kind !== 'live') continue;
			liveRevisions.push(`${entry.requestId}:${entry.attemptId ?? ''}:${entry.deltaRevision ?? ''}`);
		}
		liveRevisions.sort();
		snapshotKeyRef.current = [
			current?.status ?? '',
			current?.activeRunId ?? '',
			current?.pendingStopRunId ?? '',
			current?.stopState ?? '',
			current?.nextDueAt ?? '',
			current?.manualCompaction?.sessionId ?? '',
			current?.manualCompaction?.outcome.kind ?? '',
			String(latestPersistentEventSeqRef.current),
			String(pageInfo.currentPage),
			String(currentLoopSourceCompactionSeqRef.current ?? ''),
			String(messages.length),
			tail ? `${tail.seq}:${tail.runId}` : '',
			String(streamRevisionRef.current),
			String(liveAttempt),
			liveRevisions.join(','),
		].join('\n');
	}

	function panelGet<T>(path: string, signal: AbortSignal) {
		return api<T>(path, { signal, timeoutMs: panelRequestTimeoutMs, includeFailureStatus: true });
	}

	function attachPanelEntries(messages: readonly BotLoopMessage[], entries: readonly PanelLogEntry[]): AgentLogEntry[] | null {
		const bySeq = new Map(messages.map((message) => [message.seq, message]));
		const attached: AgentLogEntry[] = [];
		for (const entry of entries) {
			if (entry.kind === 'live' || entry.kind === 'notice') {
				attached.push(entry);
				continue;
			}
			// A kind the current bundle does not know stays intact for the log view.
			if (entry.kind !== 'message') {
				attached.push(entry as AgentLogEntry);
				continue;
			}
			const message = bySeq.get(entry.messageSeq);
			if (!message) return null;
			attached.push({
				kind: 'message',
				position: entry.position,
				message,
				author: entry.author,
				requestId: entry.requestId,
				sessionId: entry.sessionId,
				attempts: entry.attempts,
			});
		}
		return attached;
	}

	function notePanelThrough(through: number): void {
		if (!Number.isInteger(through) || through < 0) return;
		latestPersistentEventSeqRef.current = Math.max(latestPersistentEventSeqRef.current, through);
		if (socketHighRef.current !== null && socketHighRef.current <= latestPersistentEventSeqRef.current) {
			socketHighRef.current = null;
		}
		eventCursorKnownRef.current = true;
		eventCursorReadyRef.current = true;
	}

	function panelStatus(status: PanelRuntimeStatus): BotRuntimeStatus {
		return {
			botId: status.botId,
			enabled: status.enabled,
			status: status.status,
			...(status.activeRunId !== undefined ? { activeRunId: status.activeRunId } : {}),
			...(status.pendingStopRunId !== undefined ? { pendingStopRunId: status.pendingStopRunId } : {}),
			...(status.stopState !== undefined ? { stopState: status.stopState } : {}),
			...(status.nextDueAt !== undefined ? { nextDueAt: status.nextDueAt } : {}),
			...(status.manualCompaction ? { manualCompaction: status.manualCompaction } : {}),
		};
	}

	function readStale(signal: AbortSignal, generation: number): boolean {
		return signal.aborted || generation !== readGenerationRef.current;
	}

	async function runPanelRead(kind: PanelReadKind, signal: AbortSignal, key: string | undefined): Promise<PanelReadOutcome> {
		if (kind === 'page') return runPageRead(signal);
		if (kind === 'usage') return runUsageRead(signal);
		if (kind === 'archive') return runArchiveRead(signal, key ?? '');
		if (kind === 'detail') return runDetailRead(signal, key ?? '');
		return runSourceRead(signal, key ?? '');
	}

	async function runPageRead(signal: AbortSignal): Promise<PanelReadOutcome> {
		pageReadInFlightRef.current = true;
		try {
			return await readAcceptedPage(signal);
		} finally {
			pageReadInFlightRef.current = false;
		}
	}

	async function readAcceptedPage(signal: AbortSignal): Promise<PanelReadOutcome> {
		const generation = readGenerationRef.current;
		const tokenAtStart = navigationTokenRef.current;
		const cursorReadyAtStart = eventCursorReadyRef.current;
		const options = activePlan();
		const anchoredSource = options.sourceCompactionSeq;
		const requestedPage = anchoredSource !== undefined ? 1 : Math.max(1, Math.floor(options.page ?? currentLoopPageRef.current));
		const streamRevisionAtStart = streamRevisionRef.current;
		const messageQuery = new URLSearchParams();
		messageQuery.set("panel", "1");
		if (requestedPage > 1) messageQuery.set("page", String(requestedPage));
		if (eventCursorKnownRef.current) messageQuery.set("afterEvent", String(latestPersistentEventSeqRef.current));
		const messagePath = `/api/me/bots/${encodeURIComponent(bot.id)}/runtime/messages?${messageQuery.toString()}`;
		const messagesResult = await panelGet<PanelMessagesResponse>(messagePath, signal);
		if (readStale(signal, generation)) return 'aborted';
		if (!messagesResult.ok) {
			const outcome = panelReadOutcome(messagesResult);
			if (outcome === 'fail') setMessage(messagesResult.message);
			return outcome;
		}
		const data = messagesResult.data;
		if (data.kind !== 'panel' || !Number.isInteger(data.through) || data.through < 0) return 'fail';
		const attachedEntries = attachPanelEntries(data.messages, data.entries);
		if (!attachedEntries) return 'fail';
		const followed = statusRef.current?.manualCompaction;
		const nextStatus = panelStatus(data.status);
		if (followed?.outcome.kind === 'pending') {
			if (nextStatus.manualCompaction?.sessionId !== followed.sessionId) {
				// A stale snapshot and a replaced session both need the exact outcome.
				const result = await panelGet<{ compaction: ManualCompactionStatus }>(
					`/api/me/bots/${encodeURIComponent(bot.id)}/runtime/compaction-sessions/${encodeURIComponent(followed.sessionId)}?status=1`, signal,
				);
				if (readStale(signal, generation)) return 'aborted';
				if (!result.ok && result.status !== 404) return panelReadOutcome(result);
				if (result.ok && result.data.compaction.outcome.kind === 'pending') nextStatus.manualCompaction = result.data.compaction;
				else setMessage(result.ok ? compactionFeedback(result.data.compaction.outcome) : result.message);
			} else if (nextStatus.manualCompaction.outcome.kind !== 'pending') {
				setMessage("");
			}
			if (nextStatus.manualCompaction?.sessionId !== followed.sessionId || nextStatus.manualCompaction.outcome.kind !== 'pending') {
				void gateRef.current?.demandPage('soon');
				refreshOpenPendingDetailsRef.current();
				requestTokenUsage();
			}
		}
		rememberStatus(nextStatus);
		const baselineSnapshot = eventsBaselinePendingRef.current;
		if (baselineSnapshot) eventsBaselinePendingRef.current = false;
		for (const event of data.events) {
			if (event.type === 'tick_completed' || event.type === 'tick_failed' || event.type === 'tick_stopped') {
				rememberEndedRun(event.runId, { requestUsage: !baselineSnapshot });
			}
		}
		const dropStaleStarts = !eventCursorReadyRef.current;
		notePanelThrough(data.through);
		setEvents((current) => mergeLifecycleEvents(current, data.events, {
			activeRunId: data.status.activeRunId,
			dropStaleStarts,
		}));
		setLoopEntries(current => current.filter(entry => entry.kind !== 'live' || !endedRunsRef.current.has(entry.runId)));
		{
			const page = data.page;
			const returnedSource = page.pages.find((item) => item.page === page.currentPage)?.sourceCompactionSeq ?? null;
			if (options.expectedSourceCompactionSeq !== undefined && returnedSource !== options.expectedSourceCompactionSeq) {
				if (readStale(signal, generation)) return 'aborted';
				if ((options.resolverAttempt ?? 0) < 1) {
					queuePagePlan({
						sourceCompactionSeq: options.expectedSourceCompactionSeq,
						resolverAttempt: (options.resolverAttempt ?? 0) + 1,
					});
				} else {
					// The page map changed twice without yielding the requested generation.
					// Clear the anchor and converge to page 1 instead of ping-ponging forever.
					currentLoopPageRef.current = 1;
					currentLoopSourceCompactionSeqRef.current = null;
					queuePagePlan({ page: 1 });
				}
				observeReleases(panelStatus(data.status), true);
				return 'follow';
			}
			const hasNewArchive = Object.keys(page.compactionPageBySeq).some(seq => !compactionSourcesRef.current.has(seq));
			if (anchoredSource === null && options.watchedMessageSeq !== undefined && hasNewArchive && !data.messages.some(message => message.seq === options.watchedMessageSeq)) {
				// Active context has no stable page source. Follow a retained row when compaction moves it.
				const retained = await panelGet<BotLoopMessageLogsResponse>(`/api/me/bots/${encodeURIComponent(bot.id)}/runtime/messages/${options.watchedMessageSeq}/logs`, signal);
				if (readStale(signal, generation)) return 'aborted';
				if (!retained.ok && panelReadOutcome(retained) === 'retry') return 'retry';
				const compactedBy = retained.ok ? retained.data.message.compactedBy : undefined;
				const archivePage = compactedBy === undefined ? undefined : page.compactionPageBySeq[String(compactedBy)];
				if (readStale(signal, generation)) return 'aborted';
				if (compactedBy !== undefined && archivePage === undefined && (options.resolverAttempt ?? 0) < 1) {
					queuePagePlan({ sourceCompactionSeq: null, watchedMessageSeq: options.watchedMessageSeq, resolverAttempt: 1 });
					observeReleases(panelStatus(data.status), true);
				return 'follow';
				}
				if (archivePage !== undefined) {
					queuePagePlan({ page: archivePage, expectedSourceCompactionSeq: compactedBy });
					observeReleases(panelStatus(data.status), true);
				return 'follow';
				}
			}
			if (anchoredSource !== undefined) {
				const anchoredPage = anchoredSource === null
					? page.pages.find(item => (item.sourceCompactionSeq ?? null) === null)?.page
					: page.compactionPageBySeq[String(anchoredSource)];
				if (anchoredPage && anchoredPage !== page.currentPage) {
					if (readStale(signal, generation)) return 'aborted';
					queuePagePlan({ page: anchoredPage, expectedSourceCompactionSeq: anchoredSource, resolverAttempt: options.resolverAttempt ?? 0 });
					observeReleases(panelStatus(data.status), true);
				return 'follow';
				}
			}
			if (readStale(signal, generation)) return 'aborted';
			selectedPageUnresolvedRef.current = false;
			currentLoopPageRef.current = page.currentPage;
			currentLoopSourceCompactionSeqRef.current = returnedSource;
			watchedMessageSeqRef.current = messagesResult.data.messages.find(message => !isLiveProviderLoopMessage(message))?.seq;
			compactionSourcesRef.current = new Set(Object.keys(page.compactionPageBySeq));
			setLoopMessagePage(page);
			if (archiveRefreshPendingRef.current) {
				archiveRefreshPendingRef.current = false;
				setArchiveRefreshKey(current => current + 1);
			}
			// The snapshot replaces older live entries. Only newer stream updates
			// can fill gaps or supersede a live value returned by this snapshot.
			for (const [id, update] of liveUpdatesRef.current) {
				if (update.revision <= streamRevisionAtStart) liveUpdatesRef.current.delete(id);
				else update.deltas = update.deltas.filter(delta => delta.arrival > streamRevisionAtStart);
			}
			streamSnapshotEntriesRef.current = new Map(attachedEntries.flatMap(entry => (entry.kind === 'live' || entry.kind === 'message') && entry.requestId ? [[entry.requestId, entry] as const] : []));
			const retainedUpdates = new Map([...liveUpdatesRef.current].map(([id, update]) => [id, { ...update, deltas: [...update.deltas] }]));
			const endedRuns = new Set(endedRunsRef.current);
			setLoopEntries(current => {
				const entries = attachedEntries.filter(entry => entry.kind !== 'live' || !endedRuns.has(entry.runId));
				if (page.currentPage !== 1) return entries;
				const newer = current.filter((entry): entry is Extract<AgentLogEntry, { kind: 'live' }> => entry.kind === 'live' && !endedRuns.has(entry.runId) && (retainedUpdates.get(entry.requestId)?.revision ?? 0) > streamRevisionAtStart);
				const ids = new Set(entries.flatMap(entry => entry.kind === 'message' || entry.kind === 'live' ? entry.requestId ? [entry.requestId] : [] : entry.kind === 'notice' && entry.notice.kind === 'request_failed' ? [entry.notice.requestId] : []));
				const mergeLive = (entry: Extract<AgentLogEntry, { kind: 'live' }>, base?: Extract<AgentLogEntry, { kind: 'live' }>): AgentLogEntry => {
					const attemptId = retainedUpdates.get(entry.requestId)?.attemptId;
					if (base?.attemptId !== undefined && attemptId !== undefined && attemptId < base.attemptId) return base;
					const reset = attemptId !== undefined && base?.attemptId !== undefined && attemptId > base.attemptId;
					if (base?.response && !reset) return base;
					let partial = parseAgentLogPartial(!reset ? base?.partialResponse ?? null : null);
					const deltas = retainedUpdates.get(entry.requestId)?.deltas ?? [];
					let deltaRevision = reset ? 0 : base?.deltaRevision ?? 0;
					for (const delta of deltas) {
						if (delta.arrival <= streamRevisionAtStart || (delta.revision !== undefined && delta.revision <= deltaRevision)) continue;
						partial = appendAgentLogDelta(partial, delta);
						deltaRevision = delta.revision ?? deltaRevision;
					}
					return { ...(base ?? entry), partialResponse: JSON.stringify(partial), response: reset ? null : base?.response ?? entry.response, deltaRevision, attemptId: attemptId ?? base?.attemptId };
				};
				return [...entries.map(entry => {
					if (entry.kind !== 'live') return entry;
					const update = newer.find(item => item.requestId === entry.requestId);
					return update ? mergeLive(update, entry) : entry;
				}), ...newer.filter(entry => !ids.has(entry.requestId)).map(entry => mergeLive(entry))];
			});
			if (page.currentPage === 1) {
				setLoopMessages((current) => mergeLoopMessages(current, data.messages));
			} else {
				setLoopMessages(data.messages);
			}
			if (planRef.current?.token === tokenAtStart) planRef.current = null;
			rememberSnapshot(page, data.messages, attachedEntries);
			// The snapshot did not reach a frame that arrived while it was loading.
			// One later read uses the acknowledged cursor. A miss does not jump ahead.
			if (!cursorReadyAtStart && socketHighRef.current !== null && socketHighRef.current > latestPersistentEventSeqRef.current) {
				void requestPage('soon');
			}
			// Releases that arrived during this read are compared with the run it returned.
			// Sequence-less frames that already called requestPage are not repeated here.
			observeReleases(panelStatus(data.status), false);
			noteAcceptedPageDetail();
			return 'ok';
		}
	}

	async function runUsageRead(signal: AbortSignal): Promise<PanelReadOutcome> {
		const generation = usageRequestGenerationRef.current;
		const result = await panelGet<{ usage: BotTokenUsageStats }>(`/api/me/bots/${encodeURIComponent(bot.id)}/runtime/token-usage`, signal);
		// A bot switch bumps the generation and is not a timer. Drop the result.
		if (signal.aborted || generation !== usageRequestGenerationRef.current) return 'aborted';
		const outcome = panelReadOutcome(result);
		if (result.ok) setTokenUsage(result.data.usage);
		return outcome;
	}

	async function runArchiveRead(signal: AbortSignal, key: string): Promise<PanelReadOutcome> {
		const split = key.indexOf(':');
		const pageNumber = Number(split === -1 ? key : key.slice(0, split));
		const source = split === -1 ? undefined : Number(key.slice(split + 1));
		const result = await panelGet<PanelPageResponse>(`/api/me/bots/${encodeURIComponent(bot.id)}/runtime/messages?page=${pageNumber}&panel=page`, signal);
		if (signal.aborted) return 'aborted';
		const outcome = panelReadOutcome(result);
		if (!result.ok) {
			if (outcome !== 'retry') archiveBodiesRef.current.set(key, null);
			return outcome;
		}
		if (result.data.kind !== 'page') {
			archiveBodiesRef.current.set(key, null);
			return 'fail';
		}
		const attached = attachPanelEntries(result.data.messages, result.data.entries);
		if (!attached) {
			archiveBodiesRef.current.set(key, null);
			return 'fail';
		}
		const returned = result.data.page.pages.find(item => item.page === result.data.page.currentPage)?.sourceCompactionSeq;
		const body: BotLoopMessagesResponse = { messages: result.data.messages, entries: attached, page: result.data.page };
		archiveBodiesRef.current.set(key, source === undefined || returned === source ? body : null);
		return 'ok';
	}

	function clearPendingDetail(kind: 'request' | 'session', id: string): void {
		if (kind === 'request' && pendingRequestIdRef.current === id) pendingRequestIdRef.current = null;
		if (kind === 'session' && pendingSessionIdRef.current === id) pendingSessionIdRef.current = null;
	}

	function queueDetailFollowUp(kind: 'request' | 'session', id: string, key: string, generation: number, pending: boolean): void {
		if (!pending) {
			clearPendingDetail(kind, id);
			detailChangedDuringReadRef.current = false;
			return;
		}
		if (kind === 'request') pendingRequestIdRef.current = id;
		else pendingSessionIdRef.current = id;
		if (!detailChangedDuringReadRef.current || generation !== detailGenerationRef.current) return;
		detailChangedDuringReadRef.current = false;
		void gateRef.current?.demandKeyed('detail', key);
	}

	function noteAcceptedPageDetail(): void {
		// A disconnected poll, and the page read that runs when the socket opens, each refresh a pending dialog once.
		// Connected frames refresh the dialog themselves. The page body is not a settlement signal.
		const reconcile = refreshDetailAfterPageRef.current;
		if (monitorConnectedRef.current && !reconcile) return;
		refreshDetailAfterPageRef.current = false;
		if (!panelVisibleRef.current && !detailReadActiveRef.current) return;
		refreshOpenPendingDetailsRef.current();
	}

	async function runDetailRead(signal: AbortSignal, key: string): Promise<PanelReadOutcome> {
		const parsed = parseDetailReadKey(key);
		// The generation is the one from the click. A later click supersedes this read
		// before the request starts, and again when the response arrives.
		if (!parsed || parsed.generation !== detailGenerationRef.current) return 'aborted';
		const generation = parsed.generation;
		detailReadActiveRef.current = true;
		detailChangedDuringReadRef.current = false;
		try {
			return await readOpenDetail(signal, key, parsed, generation);
		} finally {
			detailReadActiveRef.current = false;
		}
	}

	async function readOpenDetail(signal: AbortSignal, key: string, parsed: { kind: DetailReadKind; generation: number; id: string }, generation: number): Promise<PanelReadOutcome> {
		if (parsed.kind === 'logs') {
			const seq = Number(parsed.id);
			const result = await panelGet<BotLoopMessageLogsResponse>(`/api/me/bots/${encodeURIComponent(bot.id)}/runtime/messages/${encodeURIComponent(String(seq))}/logs`, signal);
			if (signal.aborted || generation !== detailGenerationRef.current) return 'aborted';
			const outcome = panelReadOutcome(result);
			if (!result.ok) {
				if (outcome === 'fail') setLoopMessageLogError(result.message);
				if (outcome !== 'retry') setLoopMessageLogLoadingSeq(null);
				return outcome;
			}
			setLoopMessageLogLoadingSeq(null);
			setOpenLoopMessageLogs(result.data);
			return 'ok';
		}
		if (parsed.kind === 'session') {
			const id = parsed.id;
			const result = await panelGet<{ session: AgentLogCompactionSession }>(`/api/me/bots/${encodeURIComponent(bot.id)}/runtime/compaction-sessions/${encodeURIComponent(id)}`, signal);
			if (signal.aborted || generation !== detailGenerationRef.current) return 'aborted';
			const outcome = panelReadOutcome(result);
			if (!result.ok) {
				if (outcome === 'fail') setLoopMessageLogError(result.message);
				return outcome;
			}
			setSessionDetail(result.data.session);
			queueDetailFollowUp('session', id, key, generation, result.data.session.outcome.kind === 'pending');
			return 'ok';
		}
		const id = parsed.id;
		const result = await panelGet<{ request: AgentLogRequest }>(`/api/me/bots/${encodeURIComponent(bot.id)}/runtime/requests/${encodeURIComponent(id)}`, signal);
		if (signal.aborted || generation !== detailGenerationRef.current) return 'aborted';
		const outcome = panelReadOutcome(result);
		if (!result.ok) {
			if (outcome === 'fail') setLoopMessageLogError(result.message);
			return outcome;
		}
		setRequestDetail(result.data.request);
		queueDetailFollowUp('request', id, key, generation, result.data.request.state === 'pending');
		return 'ok';
	}

	async function runSourceRead(signal: AbortSignal, key: string): Promise<PanelReadOutcome> {
		const lookup = sourceLookupRef.current;
		if (!lookup || `${lookup.requestSeq}:${lookup.runId}:${lookup.generation}` !== key) return 'aborted';
		const result = await panelGet<BotLoopMessageLogsResponse>(`/api/me/bots/${encodeURIComponent(bot.id)}/runtime/inference-logs?requestSeq=${lookup.requestSeq}&runId=${encodeURIComponent(lookup.runId)}`, signal);
		if (signal.aborted || lookup.generation !== sourceNavigationGenerationRef.current) {
			// The same lookup stays open. Resume must not race it with a reconnect page.
			if (signal.aborted && lookup.generation === sourceNavigationGenerationRef.current) sourceCancelledRef.current = true;
			return 'aborted';
		}
		lookup.result = result;
		return panelReadOutcome(result);
	}

	function requestTokenUsage(): void {
		if (!panelVisibleRef.current) return;
		gateRef.current?.demandUsage();
	}

	async function switchLoopPage(page: number): Promise<void> {
		const targetPage = Math.max(1, Math.floor(page));
		if (targetPage === currentLoopPageRef.current) {
			return;
		}
		setChatNavigation(current => current + 1);
		sourceNavigationGenerationRef.current += 1;
		setSourceMessage(null);
		selectedPageUnresolvedRef.current = !loopMessagePage?.pages.some(item => item.page === targetPage);
		currentLoopPageRef.current = targetPage;
		const url = new URL(window.location.href);
		if (targetPage === 1) url.searchParams.delete('page'); else url.searchParams.set('page', String(targetPage));
		window.history.replaceState(window.history.state, '', url);
		// Background refreshes must follow the selection before its first response arrives.
		currentLoopSourceCompactionSeqRef.current = loopMessagePage?.pages.find(item => item.page === targetPage)?.sourceCompactionSeq ?? null;
		watchedMessageSeqRef.current = undefined;
		shouldStickToBottomRef.current = targetPage === 1;
		setLoopMessages([]);
		streamSnapshotEntriesRef.current.clear();
		setLoopEntries([]);
		setOpenLoopMessageLogs(null);
		setLoopMessageLogError("");
		setMessage(`Loading loop page ${targetPage}...`);
		const loadingMessage = `Loading loop page ${targetPage}...`;
		queuePagePlan({
			page: targetPage,
			...(selectedPageUnresolvedRef.current ? {} : { expectedSourceCompactionSeq: currentLoopSourceCompactionSeqRef.current }),
		});
		await requestPage('now');
		setMessage(current => current === loadingMessage ? '' : current);
	}

	async function runTick(): Promise<void> {
		if (startingTick) return;
		if (!runtimeEnabled) {
			setMessage("This participant is paused. Unpause it before starting a loop run.");
			return;
		}
		sourceNavigationGenerationRef.current += 1;
		setSourceMessage(null);
		shouldStickToBottomRef.current = true;
		selectedPageUnresolvedRef.current = false;
		currentLoopPageRef.current = 1;
		currentLoopSourceCompactionSeqRef.current = null;
		watchedMessageSeqRef.current = undefined;
		const url = new URL(window.location.href); url.searchParams.delete('page'); window.history.replaceState(window.history.state, '', url);
		setChatNavigation(current => current + 1);
		setStartingTick(true);
		setMessage("Starting tick...");
		const result = await api<{ run: { runId: string; status: string; error?: string } }>(
			`/api/me/bots/${encodeURIComponent(bot.id)}/runtime/tick`,
			{ method: "POST", body: { background: true } },
		);
		setMessage(
			result.ok ?
				result.data.run.error ?
					`Tick ${result.data.run.status}: ${result.data.run.error}`
				:	`Tick ${result.data.run.status}.`
			:	result.message,
		);
		queuePagePlan({ page: 1 });
		await requestPage('now');
		setStartingTick(false);
	}

	async function setLoopEnabled(enabled: boolean): Promise<void> {
		setTogglingEnabled(true);
		setMessage(enabled ? "Unpausing loop..." : "Pausing loop...");
		const saved = await onSave(bot.id, { tickSettings: { enabled } });
		setTogglingEnabled(false);
		if (!saved) {
			setMessage("Failed to update the loop state.");
			await refreshAuthoritativeCurrentPage();
			return;
		}
		setMessage(
			enabled ?
				"Loop unpaused. If nothing is scheduled yet, the next tick will be scheduled ASAP."
			:	"Loop paused. New loop runs are blocked until it is unpaused.",
		);
		await refreshAuthoritativeCurrentPage();
	}

	async function stopTick(): Promise<void> {
		setMessage("Stopping current visit...");
		const result = await api<{ stop: BotRuntimeStopResult }>(
			`/api/me/bots/${encodeURIComponent(bot.id)}/runtime/stop`,
			{ method: "POST" },
		);
		if (!result.ok) {
			setMessage(result.message);
		} else {
			switch (result.data.stop.kind) {
				case "stop_requested":
					setMessage("Stopping the current visit. Future scheduled visits are still enabled.");
					break;
				case "stopped":
					setMessage("The current visit stopped. Future scheduled visits are still enabled.");
					break;
				case "not_running":
					setMessage("No current visit is running.");
					break;
			}
		}
		await refreshAuthoritativeCurrentPage();
	}

	async function inject(): Promise<boolean> {
		const draft = injection;
		const text = draft.trim();
		if (!text || injectionPendingRef.current) return false;
		// The ref also guards two submissions before React renders the disabled button.
		injectionPendingRef.current = true;
		setInjecting(true);
		try {
			const result = await api(`/api/me/bots/${encodeURIComponent(bot.id)}/runtime/inject`, {
				method: "POST",
				body: { text },
			});
			if (result.ok) { setInjection(current => current === draft ? '' : current); shouldStickToBottomRef.current = true; scrollLogToBottom(logRef); }
			setMessage(result.ok ? "Thought injected." : result.message);
			return result.ok;
		} finally {
			injectionPendingRef.current = false;
			setInjecting(false);
		}
	}

	useEffect(() => {
		const query = new URLSearchParams(window.location.search);
		const requestSeq = Number(query.get("inference"));
		if (!Number.isSafeInteger(requestSeq) || requestSeq < 1) return;
		const generation = ++sourceNavigationGenerationRef.current;
		if (query.get("sourceBot") !== bot.id) {
			setLoopMessageLogError("This profile no longer identifies the author of that inference.");
			return;
		}
		pendingInferenceRef.current = { requestSeq, runId: query.get("runId") ?? "", generation };
		startPendingInference();
		return () => {
			if (generation === sourceNavigationGenerationRef.current) sourceNavigationGenerationRef.current += 1;
		};
	}, [bot.id]);

	async function navigateToSourceInference(requestSeq: number, runId: string, generation: number): Promise<void> {
		if (!panelVisibleRef.current || !monitorReadyRef.current) {
			pendingInferenceRef.current = { requestSeq, runId, generation };
			return;
		}
		sourceLookupPendingRef.current = true;
		const lookup: SourceLookup = { requestSeq, runId, generation, result: null };
		sourceLookupRef.current = lookup;
		const gate = gateRef.current;
		if (!gate) return;
		await gate.demandKeyed('source', `${requestSeq}:${runId}:${generation}`);
		sourceCancelledRef.current = false;
		if (generation !== sourceNavigationGenerationRef.current) return;
		sourceLookupPendingRef.current = false;
		const result = lookup.result;
		if (!result) return;
		if (!result.ok) {
			setLoopMessageLogError(result.message);
			setSourceMessage(null);
			return;
		}
		const target = result.data.message;
		shouldStickToBottomRef.current = false;
		sourceMessageScrolledRef.current = false;
		setSourceMessage({ botId: bot.id, seq: target.seq, runId: target.runId, requestSeq, generation });
		setLoopMessagePage(null);
		setLoopMessages([]);
		streamSnapshotEntriesRef.current.clear();
		setLoopEntries([]);
		// Page numbers change after compaction. Resolve the source generation
		// through the same authoritative page map used for history navigation.
		currentLoopSourceCompactionSeqRef.current = target.compactedBy ?? null;
		queuePagePlan({ sourceCompactionSeq: target.compactedBy ?? null });
		await requestPage('now');
	}

	function closeDetails(): void {
		detailGenerationRef.current += 1;
		pendingRequestIdRef.current = null;
		pendingSessionIdRef.current = null;
		detailIntentRef.current = null;
		setRequestDetail(null);
		setSessionDetail(null);
		setOpenLoopMessageLogs(null);
		setLoopMessageLogLoadingSeq(null);
	}

	async function viewLoopMessageLogs(loopMessage: BotLoopMessage): Promise<void> {
		if (isLiveProviderLoopMessage(loopMessage)) return;
		closeDetails();
		const generation = detailGenerationRef.current;
		setLoopMessageLogLoadingSeq(loopMessage.seq);
		setLoopMessageLogError("");
		detailIntentRef.current = { kind: 'logs', seq: loopMessage.seq, generation };
		await gateRef.current?.demandKeyed('detail', detailReadKey('logs', generation, String(loopMessage.seq)));
	}

	async function viewRequest(id: string, errors = false): Promise<void> {
		closeDetails();
		const generation = detailGenerationRef.current;
		setRequestErrors(errors);
		detailIntentRef.current = { kind: 'request', id, generation };
		await gateRef.current?.demandKeyed('detail', detailReadKey('request', generation, id));
	}

	async function viewSession(id: string): Promise<void> {
		closeDetails();
		const generation = detailGenerationRef.current;
		detailIntentRef.current = { kind: 'session', id, generation };
		await gateRef.current?.demandKeyed('detail', detailReadKey('session', generation, id));
	}

	async function deleteLoopMessage(loopMessage: BotLoopMessage): Promise<void> {
		if (isLiveProviderLoopMessage(loopMessage)) {
			return;
		}
		if (!window.confirm(loopMessage.compactedBy === undefined ? "Delete this message from the model context?" : "Delete this message from the archive?")) return;
		setDeletingLoopMessageSeq(loopMessage.seq);
		const result = await api<{ deleted: { seq: number; runId: string; origin: BotLoopMessage["origin"]; deletedAt: string } }>(
			`/api/me/bots/${encodeURIComponent(bot.id)}/runtime/messages/${encodeURIComponent(String(loopMessage.seq))}`,
			{ method: "DELETE" },
		);
		setDeletingLoopMessageSeq(null);
		if (result.ok) {
			setDeletedSeqs(current => new Set([...current, loopMessage.seq]));
			setLoopMessages((current) => current.filter((item) => item.seq !== loopMessage.seq));
			setLoopEntries(current => current.filter(entry => entry.kind !== 'message' || entry.message.seq !== loopMessage.seq));
			setOpenLoopMessageLogs((current) => current && current.message.seq === loopMessage.seq ? null : current);
			setMessage("Loop message deleted.");
			void requestPage('soon');
			return;
		}
		setMessage(result.message);
	}

	async function compactLoopHistory(): Promise<void> {
		const gate = gateRef.current;
		if (!gate || compactPostGate.current || statusRef.current?.manualCompaction?.outcome.kind === 'pending') return;
		compactPostGate.current = gate;
		setSubmittingCompact(true);
		setCompactConfirm(false);
		setMessage("");
		// Older Pages deployments can discard the flag and answer synchronously.
		const result = await api<{ compaction: ManualCompactionAcceptance } | { compacted: { messageCount: number } }>(
			`/api/me/bots/${encodeURIComponent(bot.id)}/runtime/compact?async=1`,
			{ method: "POST" },
		);
		if (gateRef.current !== gate) return;
		compactPostGate.current = null;
		setSubmittingCompact(false);
		if (!result.ok) {
			setMessage(result.message || "Network request failed.");
		} else if ('compacted' in result.data) {
			const count = result.data.compacted.messageCount;
			setMessage(count > 0 ? `Compacted ${count} loop chat message${count === 1 ? "" : "s"}.` : compactionMessages.skipped);
		} else if (result.data.compaction.kind === 'skipped') {
			setMessage(compactionMessages.skipped);
		} else if (statusRef.current) {
			const { sessionId, runId } = result.data.compaction;
			rememberStatus({ ...statusRef.current, manualCompaction: { sessionId, runId, outcome: { kind: 'pending' } } });
		}
		await refreshAuthoritativeCurrentPage();
	}

	async function clearHistory(): Promise<void> {
		setMessage("Resetting loop history...");
		const result = await api<{ cleared: { events: number; injections: number; runtimeState: number; submissions?: number; messages?: number; logs?: number } }>(
			`/api/me/bots/${encodeURIComponent(bot.id)}/runtime/events`,
			{ method: "DELETE" },
		);
		if (result.ok) {
			setChatNavigation(current => current + 1);
			setEvents([]);
			setLoopMessages([]);
			streamSnapshotEntriesRef.current.clear();
			setLoopEntries([]);
			setLoopMessagePage(null);
			setOpenLoopMessageLogs(null);
			setDeletingLoopMessageSeq(null);
			currentLoopPageRef.current = 1;
			currentLoopSourceCompactionSeqRef.current = null;
			setMessage(`Reset ${result.data.cleared.messages ?? 0} loop chat messages and ${result.data.cleared.events} legacy events.`);
			queuePagePlan({ page: 1 });
			void requestPage('soon');
		} else {
			setMessage(result.message);
		}
	}


	const renderLog = (entries: AgentLogEntry[], page: BotLoopMessagePage | null) => <AgentLogView entries={entries} page={page} participantName={textValue(bot.displayName)} idPrefix={chat.open ? `chat-${page?.pages.find(item => item.page === page.currentPage)?.sourceCompactionSeq ?? 'current'}-` : undefined} pageNumber={chat.open && page ? value => chatPageNumber(page, value) : undefined}
		onDelete={message => void deleteLoopMessage(message)} onLogs={message => void viewLoopMessageLogs(message)}
		onRequest={(id, errors) => void viewRequest(id, errors)} onSession={id => void viewSession(id)} onPage={(page, sessionId) => { sessionAnchorRef.current = sessionId ?? null; void switchLoopPage(page); }}
		deletingSeq={deletingLoopMessageSeq} loadingSeq={loopMessageLogLoadingSeq}
		source={sourceMessage?.botId === bot.id ? sourceMessage : null} sourceRef={sourceMessageRef} />;
	const canCompact = !compactPending && currentLoopPage === 1 && status?.status !== 'running' && loopMessages.some(item => !isLiveProviderLoopMessage(item));
	const feedback = message || (automaticCompactionRun ? automaticCompactionPendingMessage : "");
	const compactionNotice = (compactPending || (!feedback && compaction)) && <>
		{submittingCompact ? compactionMessages.pending : compaction && compactionFeedback(compaction.outcome)}
		{compaction?.outcome.kind === 'pending' && compactBatch?.runId === compaction.runId && ` ${compactionMessages.batch(compactBatch.index + 1)}`}
		{!submittingCompact && compaction && <> <button className="btn ghost" type="button" onClick={() => void viewSession(compaction.sessionId)}>Open the session log</button></>}
	</>;

	return (
		<>
			{chat.open ? <LoopChatView bot={bot} status={status} connected={connected} enabled={runtimeEnabled} starting={startingTick} busy={busy || togglingEnabled} compacting={compactPending}
				context={tokenUsage?.contextWindow} startedAt={events.find(event => event.type === 'tick_started' && event.runId === status?.activeRunId)?.createdAt}
				entries={loopEntries} page={loopMessagePage} injection={injection} injecting={injecting} archiveRefreshKey={archiveRefreshKey} setInjection={setInjection} onInject={inject} onRun={() => void runTick()} onStop={() => void stopTick()}
				onPause={() => void setLoopEnabled(!runtimeEnabled)} onCompact={() => setCompactConfirm(true)} canCompact={canCompact} onRefresh={() => void refreshLog({ usage: true })} onExit={chat.exit}
				onPage={(page, notice) => {
					chatNoticeRef.current = !!notice;
					if (page === currentLoopPageRef.current && logRef.current) {
						shouldStickToBottomRef.current = false;
						const section = logRef.current.querySelector(`[data-chat-page="${page}"]`);
						if (notice) { section?.querySelector('[id^="loop-session-"]')?.scrollIntoView({ block: 'center' }); chatNoticeRef.current = false; }
						else section?.scrollIntoView({ block: 'start' });
					} else void switchLoopPage(page);
				}}
				loadPage={async (page, source) => {
					const key = source === undefined ? String(page) : `${page}:${source}`;
					const gate = gateRef.current;
					if (!gate) return null;
					await gate.demandKeyed('archive', key);
					return archiveBodiesRef.current.get(key) ?? null;
				}}
				renderPage={renderLog} logRef={logRef} pinned={shouldStickToBottomRef} onScroll={trackLogScroll} message={compactionNotice || loopMessageLogError || feedback} deletedSeqs={deletedSeqs} navigationKey={chatNavigation} /> :
			<div className="runtime-card live-runtime loop-runtime">
				<label className="switch-row runtime-switch">
					<input
						checked={runtimeEnabled}
						disabled={busy || togglingEnabled}
						onChange={(event) => void setLoopEnabled(event.target.checked)}
						type="checkbox"
					/>
					<span className="switch-control" />
					<span className="switch-copy">
						<span className="switch-title">Autonomous loop</span>
						<span className="switch-desc">
							{runtimeEnabled ?
								"Active; future scheduled, manual, and spotlight-started visits can run. Stop separately to end a current visit."
							:	"Paused. Future visits are blocked, but a current visit continues until it finishes or is stopped."}
						</span>
					</span>
				</label>
				<RuntimeRow description="How often this bot wakes up to act." label="Tick interval" value={formatTickIntervalMinutes(bot.tickSettings.intervalSeconds)} />
				<RuntimeRow label="Context budget" value={`${bot.effectiveTickSettings.contextWindowTokens} tokens`} />
				<RuntimeRow
					label="Status"
					value={status?.stopState === "stopping" ? "stopping current visit" : status?.stopState === "recovery_pending" ? "stop recovery pending" : status?.status ?? "unknown"}
				/>
				<RuntimeRow label="Next tick" value={<NextDueAtLabel enabled={runtimeEnabled} loaded={Boolean(status)} value={status?.nextDueAt} />} />
				<TokenUsagePanel currentModel={currentModel} usage={tokenUsage} />
				<ContextWindowBar breakdown={tokenUsage?.contextWindow} loading={!tokenUsage} />
				<div className="runtime-actions">
					<button
						className="btn primary"
						disabled={compactPending || busy || !runtimeEnabled || status?.status === "running"}
						onClick={() => void runTick()}
						title={runtimeEnabled ? "Run tick now" : "Unpause before starting a loop run."}
						type="button"
					>
						Run tick now
					</button>
					<button
						className="btn danger"
						disabled={status?.status !== "running" || Boolean(status.stopState)}
						onClick={() => void stopTick()}
						title="Stop only the current visit. This does not pause future scheduled visits."
						type="button"
					>
						Stop current visit
					</button>
					<button className="btn ghost" onClick={() => void refreshLog({ usage: true })} type="button">
						Refresh log
					</button>
					<button
						className="btn danger"
						disabled={compactPending || status?.status === "running"}
						onClick={() => setClearConfirm(true)}
						type="button"
					>
						Reset loop
					</button>
					<button
						className="btn danger"
						disabled={!canCompact}
						onClick={() => setCompactConfirm(true)}
						title={currentLoopPage === 1 ? "Compact chat" : "Switch to page 1 before compacting active chat"}
						type="button"
					>
						Compact chat
					</button>
					<span className={`live-dot ${connected ? "on" : ""}`}>{connected ? "live" : "polling"}</span>
					<button className="btn ghost loop-chat-enter" type="button" onClick={() => { chat.normalScroll.current = logRef.current?.scrollTop ?? 0; chat.enter(currentLoopPage); }}><Icon name="expand" />Chat view</button>
				</div>
				<form
					className="inline-form"
					onSubmit={(event) => {
						event.preventDefault();
						void inject();
					}}
				>
					<input
						className="input"
						onChange={(event) => setInjection(event.target.value)}
						aria-label="Inject a thought or focus"
						placeholder="Inject a thought or focus"
						value={injection}
					/>
					<button className="btn" disabled={injecting || !injection.trim()} type="submit">
						Inject
					</button>
				</form>
				{feedback && <div className="runtime-message">{feedback}</div>}
				{compactionNotice && <div className="runtime-message" role="status">{compactionNotice}</div>}
				{loopMessageLogError && <div className="runtime-message">{loopMessageLogError}</div>}
				<div className="event-log agent-log-scroll" onScroll={trackLogScroll} ref={logRef}>
					{renderLog(loopEntries, loopMessagePage)}
				</div>
				<LoopMessagePager
					onPageSelect={(page) => void switchLoopPage(page)}
					page={loopMessagePage}
				/>
			</div>}
			<AgentLogRequestModal request={requestDetail} errors={requestErrors} onClose={closeDetails} />
			<AgentLogSessionModal session={sessionDetail} onClose={closeDetails} />
			<LoopMessageLogsModal
				onClose={closeDetails}
				open={Boolean(openLoopMessageLogs)}
				payload={openLoopMessageLogs}
			/>
			<Confirm
				body="Erase this participant's visit chat, raw AI model logs, older runtime events, streamed text, summaries, and pending owner thoughts. Notes, forum threads, and comments remain."
				confirmText="Reset loop"
				danger
				onClose={() => setClearConfirm(false)}
				onConfirm={() => void clearHistory()}
				open={clearConfirm}
				title="Reset Loop History"
			/>
			<Confirm
				body="Replace the active visit chat with one summary. The AI model will use that summary instead of each message in the replaced part of the chat."
				confirmText="Compact chat"
				danger
				onClose={() => setCompactConfirm(false)}
				onConfirm={() => void compactLoopHistory()}
				open={compactConfirm}
				title="Compact Loop Chat"
			/>
		</>
	);
}
