import { estimateLoopMessageTokens } from './loop-message-tokens';
import { readableReasoningFormat } from '@bickr/shared/model';
import { AgentLogStore } from './agent-log-store';
import type { AgentLogSource } from '@bickr/shared/model';
import { renderToolResultView, type ResultRenderContext } from './tool-result-views';
import { renderStoredLoopMessage, toolResultViewForMessage } from './result-messages';
import { approximateTextTokens } from '@bickr/shared/text-token-estimate';
import { loopMessageContributesToProviderHistory } from '../provider/sanitize';
import type {
	BotLoopMessage,
	BotLoopMessageDisplay,
	BotLoopMessageLog,
	BotLoopMessageLogEncoding,
	BotLoopMessageLogKind,
	BotLoopMessageLogsResponse,
	BotLoopMessagePageSummary,
	BotLoopMessagesResponse,
	BotLoopMessageStatus,
	BotRuntimeEventType,
} from '@bickr/shared/model';
import { RepositoryError } from '@bickr/shared/repository';
import { chunks as chunked } from '@bickr/shared/storage';
import {
	compactedLoopMessageRetentionDays,
	compactionSummaryLoopMessageRetentionDays,
	dayMs,
	deletedLoopMessageRetentionDays,
	loopMessageLogChunkLength,
	loopMessagePageIndexLimit,
	loopMessageRetentionBatchSize,
	runtimeDiagnosticLoopMessageOrigins,
	runtimeDiagnosticLoopMessageRetentionCount,
	type RuntimeDiagnosticLoopMessageOrigin,
} from '../constants';
import type {
	ChatMessage,
	ToolCall,
	LoopMessageGroupEntry,
	LoopMessageLogChunkRow,
	LoopMessageLogRow,
	LoopMessagePageDescriptor,
	LoopMessagePageIndex,
	LoopMessageRetentionCursor,
	LoopMessageRetentionResult,
	LoopMessageRow,
	SweepLoopMessageRetentionResult,
} from '../types';

/**
 * Deletes are chunked into statements of this many bound sequence numbers. The
 * batch allowance is a retention decision; this is only a SQL statement width.
 */
const loopMessageDeleteStatementWidth = 100;

const loopMessageRowSelect = `SELECT m.seq, m.position, m.run_id, m.role, m.message_json, m.tool_result_view_json, m.tool_result_view_version, m.origin, m.status,
	       m.token_estimate, m.stream_seq, m.display_event_seq, display.type AS display_event_type,
	       display.payload_json AS display_event_payload_json, m.compacted_by, m.deleted_at,
	       m.ledger_pruned_at, m.created_at,
	       CASE WHEN EXISTS (SELECT 1 FROM loop_message_logs l WHERE l.message_seq = m.seq) THEN 1 ELSE 0 END AS has_logs
	FROM loop_messages m
	LEFT JOIN events display ON display.seq = m.display_event_seq`;

type ExpiredLoopMessageRow = {
	seq: number;
	compactedBy: number | null;
	origin: LoopMessageRow['origin'];
};

/** A retention candidate, carrying the scan order's key so a batch can resume after it. */
type ExpiredLoopMessageScanRow = ExpiredLoopMessageRow & { createdAt: string };

type LoopMessageRetentionBatch = LoopMessageRetentionResult & {
	/** Rows the batch selected, whether it went on to delete them or withheld them. */
	selected: number;
	/** Where the next batch resumes, or null when this one selected nothing. */
	after: LoopMessageRetentionCursor | null;
};

export type RuntimeStorage = Pick<DurableObjectStorage, 'sql' | 'transactionSync'>;

export const rawLogDeltaDepthLimit = 16;

export class RuntimeMessageStore {
	private readonly storage: RuntimeStorage;
	private readonly broadcastLoopMessage: (message: BotLoopMessage) => void;
	private readonly broadcastLoopMessagesReset: () => void;

	constructor(
		storage: RuntimeStorage,
		broadcastLoopMessage: (message: BotLoopMessage) => void = () => {},
		broadcastLoopMessagesReset: () => void = () => {},
	) {
		this.storage = storage;
		this.broadcastLoopMessage = broadcastLoopMessage;
		this.broadcastLoopMessagesReset = broadcastLoopMessagesReset;
	}

	appendLoopMessage(
		context: ResultRenderContext,
		runId: string,
		message: ChatMessage,
		origin: LoopMessageGroupEntry['origin'],
		status: BotLoopMessageStatus = 'complete',
		options: { streamSeq?: number; displayEventSeq?: number; source?: AgentLogSource } = {},
	): BotLoopMessage {
		const inserted = this.appendLoopMessageGroup(context, [{
			runId,
			message,
			origin,
			status,
			options,
		}])[0];
		if (!inserted) {
			throw new Error('Loop message append did not insert its required row.');
		}
		return inserted;
	}

	// Each result atomically extends the original assistant response. Keeping its
	// reasoning once preserves both thinking-mode requirements and opaque signatures;
	// persisting only settled calls keeps interrupted histories protocol-complete.
	appendProviderToolResult(context: ResultRenderContext, assistant: LoopMessageGroupEntry, result: LoopMessageGroupEntry, assistantSeq: number | null, commit?: () => void): BotLoopMessage {
		return this.appendProviderToolResults(context, assistant, [result], assistantSeq, commit);
	}

	appendProviderToolResults(context: ResultRenderContext, assistant: LoopMessageGroupEntry, results: LoopMessageGroupEntry[], assistantSeq: number | null, commit?: () => void): BotLoopMessage {
		const calls = assistant.message.tool_calls ?? [];
		if (assistant.origin !== 'provider_response' || assistant.message.role !== 'assistant' || calls.length === 0 || calls.length !== results.length || results.some((result, index) => result.message.role !== 'tool' || assistant.runId !== result.runId || result.message.tool_call_id !== calls[index]?.id)) throw new Error('A provider group extension requires matching tool requests and results.');
		const written = this.writeLoopMessageGroup(context, assistantSeq === null ? [assistant, ...results] : results, {
			clearPendingRunId: assistant.runId,
			publication: { runId: assistant.runId, callIds: calls.map(call => call.id) },
			commit,
			...(assistantSeq === null ? {} : { extend: { seq: assistantSeq, calls, runId: assistant.runId } }),
		});
		return written[0]!;
	}

	appendLoopMessageGroup(context: ResultRenderContext, entries: LoopMessageGroupEntry[], commit?: () => void): BotLoopMessage[] {
		return this.writeLoopMessageGroup(context, entries, { commit });
	}

	private writeLoopMessageGroup(context: ResultRenderContext, entries: LoopMessageGroupEntry[], options: {
		extend?: { seq: number; calls: ToolCall[]; runId: string };
		publication?: { runId: string; callIds: string[] };
		clearPendingRunId?: string;
		commit?: () => void;
	} = {}): BotLoopMessage[] {
		const inserted: BotLoopMessage[] = [];
		let prunedDiagnosticCount = 0;
		const appendEntries = (): void => {
			if (options.extend) inserted.push(this.extendProviderResponseGroup(context, options.extend));
			for (const entry of entries) {
				const loopMessage = this.insertLoopMessage(context, {
					runId: entry.runId,
					message: entry.message,
					origin: entry.origin,
					status: entry.status,
					streamSeq: entry.options?.streamSeq,
					requestId: entry.options?.requestId,
					displayEventSeq: entry.options?.displayEventSeq,
					source: entry.options?.source,
					broadcast: false,
				});
				this.recordLoopMessageLog(loopMessage.seq, 'message', JSON.stringify(entry.message));
				for (const log of entry.extraLogs ?? []) {
					this.recordLoopMessageLog(loopMessage.seq, log.kind, log.text);
				}
				inserted.push(loopMessage);
			}
			const log = new AgentLogStore(this.storage);
			if (options.publication) log.completeResponsePublication(options.publication.runId, inserted[0]!.seq, options.publication.callIds);
			else for (let index = 0; index < entries.length; index++) {
				const entry = entries[index]!;
				if (entry.origin === 'provider_response' && entry.options?.streamSeq !== undefined) {
					const publication = log.responsePublication(entry.runId);
					if (publication?.eventSeq === entry.options.streamSeq) log.completeResponsePublication(entry.runId, inserted[index]!.seq, []);
				}
			}
			if (options.clearPendingRunId) {
				this.storage.sql.exec(`DELETE FROM runtime_state WHERE key IN ('pending_tool_v1', 'pending_tool_v2', 'pending_tool_v3') AND json_extract(value_json, '$.runId') = ?`, options.clearPendingRunId);
			}
			options.commit?.();
			if (entries.some((entry) => isRuntimeDiagnosticLoopMessageOrigin(entry.origin))) {
				prunedDiagnosticCount = this.pruneRuntimeDiagnosticLoopMessages();
			}
		};
		this.storage.transactionSync(appendEntries);
		for (const loopMessage of inserted) {
			this.broadcastLoopMessage(loopMessage);
		}
		if (prunedDiagnosticCount > 0) {
			this.broadcastLoopMessagesReset();
		}
		return inserted;
	}

	private extendProviderResponseGroup(context: ResultRenderContext, extension: { seq: number; calls: ToolCall[]; runId: string }): BotLoopMessage {
		const row = this.loopMessageRow(extension.seq);
		if (!row || row.run_id !== extension.runId || row.origin !== 'provider_response' || row.compacted_by !== null || row.deleted_at !== null) {
			throw new Error('Cannot extend an inactive or unrelated provider response group.');
		}
		const message = loopMessageFromRow(row, context);
		const calls = message.message.tool_calls ?? [];
		if (message.role !== 'assistant' || calls.length === 0 || extension.calls.some(next => calls.some(call => call.id === next.id))) {
			throw new Error('Cannot extend an invalid or already settled provider response group.');
		}
		// Bound the scan by this response plus the bounded diagnostic retention.
		// Appending past environmental narration would change the provider turn.
		const following = this.storage.sql.exec<LoopMessageRow>(
			`SELECT * FROM loop_messages WHERE deleted_at IS NULL AND compacted_by IS NULL
			 AND (position > ? OR (position = ? AND seq > ?)) ORDER BY position, seq LIMIT ?`,
			row.position, row.position, row.seq, calls.length + runtimeDiagnosticLoopMessageRetentionCount + 1,
		).toArray().map(row => loopMessageFromRow(row, context)).filter((item) => loopMessageContributesToProviderHistory(item.origin, item.message));
		if (following.length !== calls.length || following.some((item, index) => item.role !== 'tool' || item.message.tool_call_id !== calls[index]?.id)) {
			throw new Error('Provider response results must remain contiguous when extending their group.');
		}
		const updated = { ...message.message, tool_calls: [...calls, ...extension.calls] };
		const json = JSON.stringify(updated);
		this.storage.sql.exec(`UPDATE loop_messages SET message_json = ?, token_estimate = ? WHERE seq = ?`, json, estimateLoopMessageTokens(updated), row.seq);
		this.recordLoopMessageLog(row.seq, 'message', json);
		return { ...message, message: updated, tokenEstimate: estimateLoopMessageTokens(updated) };
	}

	insertLoopMessage(context: ResultRenderContext, input: {
		runId: string;
		message: ChatMessage;
		origin: LoopMessageGroupEntry['origin'];
		status?: BotLoopMessageStatus;
		streamSeq?: number;
		requestId?: string;
		displayEventSeq?: number;
		position?: number;
		createdAt?: string;
		broadcast: boolean;
		source?: AgentLogSource;
	}): BotLoopMessage {
		new AgentLogStore(this.storage).assertCanWrite();
		if (input.origin === 'synthetic_context' && input.message.role === 'assistant' && !input.source) throw new Error('Synthetic assistant content requires a source.');
		const now = input.createdAt ?? new Date().toISOString();
		const view = toolResultViewForMessage(input.message);
		const viewJson = view ? JSON.stringify(view) : null;
		const messageJson = JSON.stringify(view ? { role: 'tool', tool_call_id: input.message.tool_call_id } : input.message);
		const tokenEstimate = view ? estimateTextTokens(renderToolResultView(view, context)) : estimateLoopMessageTokens(input.message);
		const position = input.position ?? this.nextLoopMessagePosition();
		const displayEvent = this.loopMessageDisplayEventRow(input.displayEventSeq);
		this.storage.sql.exec(
			`INSERT INTO loop_messages (position, run_id, role, message_json, tool_result_view_json, tool_result_view_version, origin, status, token_estimate, stream_seq, display_event_seq, compacted_by, created_at)
			 VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, NULL, ?)`,
			position,
			input.runId,
			input.message.role,
			messageJson,
			viewJson,
			view?.schemaVersion ?? null,
			input.origin,
			input.status ?? null,
			tokenEstimate,
			input.streamSeq ?? null,
			displayEvent.display_event_seq,
			now,
		);
		const seq = this.storage.sql.exec<{ seq: number }>(`SELECT last_insert_rowid() AS seq`).one().seq;
		const log = new AgentLogStore(this.storage);
		log.writeAuthor(seq, input.origin, input.message.role, input.source);
		if (input.requestId) log.linkRequest(seq, input.runId, input.requestId, input.origin);
		else log.link(seq, input.runId, input.streamSeq, input.origin);
		const message = loopMessageFromRow({
			seq,
			position,
			run_id: input.runId,
			role: input.message.role,
			message_json: messageJson,
			tool_result_view_json: viewJson,
			tool_result_view_version: view?.schemaVersion ?? null,
			origin: input.origin,
			status: input.status ?? null,
			token_estimate: tokenEstimate,
			stream_seq: input.streamSeq ?? null,
			display_event_seq: displayEvent.display_event_seq,
			display_event_type: displayEvent.display_event_type,
			display_event_payload_json: displayEvent.display_event_payload_json,
			compacted_by: null,
			deleted_at: null,
			created_at: now,
			has_logs: 0,
		}, context);
		if (input.broadcast) {
			this.broadcastLoopMessage(message);
		}
		return message;
	}

	activeLoopMessageRows(): LoopMessageRow[] {
		return this.storage.sql
			.exec<LoopMessageRow>(
				`SELECT m.seq, m.position, m.run_id, m.role, m.message_json, m.tool_result_view_json, m.tool_result_view_version, m.origin, m.status,
				        m.token_estimate, m.stream_seq, m.compacted_by, m.deleted_at, m.created_at,
				        CASE WHEN m.role = 'tool' AND m.tool_result_view_json IS NULL THEN (
				            SELECT json_extract(e.payload_json, '$.name') FROM events e
				            WHERE e.seq = m.display_event_seq AND e.type = 'tool_result' AND json_valid(e.payload_json)
				        ) END AS display_tool_name,
				        CASE WHEN EXISTS (SELECT 1 FROM loop_message_logs l WHERE l.message_seq = m.seq) THEN 1 ELSE 0 END AS has_logs
				 FROM loop_messages m
				 WHERE m.compacted_by IS NULL
				   AND m.deleted_at IS NULL
				 ORDER BY m.position ASC, m.seq ASC`,
			)
			.toArray();
	}

	softDeleteLoopMessage(seq: number, deletedAt = new Date().toISOString()): { row: LoopMessageRow; deletedAt: string } | null {
		let result: { row: LoopMessageRow; deletedAt: string } | null = null;
		const deleteMessage = (): void => {
			const row = this.loopMessageRow(seq);
			if (!row) {
				return;
			}
			const effectiveDeletedAt = row.deleted_at ?? deletedAt;
			let restoredChildren: number[] | null = null;
			if (!row.deleted_at) {
				if (row.origin === 'compaction' && row.ledger_pruned_at) {
					// Deleting a summary restores its absorbed children so the history
					// stays reachable. Retention has physically deleted some of this
					// summary's children, so there is nothing left to restore: the
					// summary's own text is now the only record of that stretch of
					// history, and removing it would drop the history instead of
					// un-compacting it. Reactivating a stamped summary stays allowed —
					// its text legitimately stands in for the rows that are gone.
					throw new RepositoryError(
						'conflict',
						'Bickr deleted the messages in this summary. If you delete the summary, you lose that history. Erase the chat history instead.',
						409,
					);
				}
				if (row.origin === 'compaction') {
					// Compaction summaries are page-index anchors. Restore their children
					// so deleting an anchor cannot make otherwise-live history unreachable.
					restoredChildren = this.storage.sql.exec<{ seq: number }>('SELECT seq FROM loop_messages WHERE compacted_by = ? AND deleted_at IS NULL ORDER BY position, seq', seq).toArray().map(child => child.seq);
					this.storage.sql.exec(`UPDATE loop_messages SET compacted_by = ? WHERE compacted_by = ?`, row.compacted_by, seq);
				}
				this.storage.sql.exec(
					`UPDATE loop_messages
					 SET deleted_at = ?
					 WHERE seq = ?
					   AND deleted_at IS NULL`,
					effectiveDeletedAt,
					seq,
				);
				if (restoredChildren) new AgentLogStore(this.storage).restoreCompactionSummary(seq, restoredChildren);
				else new AgentLogStore(this.storage).settleSoftDeletedLoopMessage(seq);
			}
			result = { row, deletedAt: effectiveDeletedAt };
		};
		if (typeof this.storage.transactionSync === 'function') {
			this.storage.transactionSync(deleteMessage);
		} else {
			deleteMessage();
		}
		return result;
	}

	updateActiveLoopMessagePositions(seqOrder: readonly number[]): void {
		if (seqOrder.length === 0) {
			return;
		}
		const minPosition = this.storage.sql
			.exec<{ position: number }>(
				`SELECT COALESCE(MIN(position), 1) AS position
				 FROM loop_messages
				 WHERE compacted_by IS NULL
				   AND deleted_at IS NULL`,
			)
			.one().position;
		for (let index = 0; index < seqOrder.length; index += 1) {
			this.storage.sql.exec(
				`UPDATE loop_messages
				 SET position = ?
				 WHERE seq = ?
				   AND compacted_by IS NULL
				   AND deleted_at IS NULL`,
				minPosition + index,
				seqOrder[index],
			);
		}
	}

	loopMessagesAfter(context: ResultRenderContext, afterSeq: number, initialLimit?: number): BotLoopMessage[] {
		return this.loopMessageRowsForPage(null, Math.max(0, Math.floor(afterSeq)), initialLimit).map(row => loopMessageFromRow(row, context));
	}

	loopMessagesPage(context: ResultRenderContext, input: { page: number; after?: number }): BotLoopMessagesResponse {
		const { rows, page } = this.loopMessagePageRows(input);
		const messages = rows.map(row => loopMessageFromRow(row, context));
		const source = page.pages.find(item => item.page === page.currentPage)?.sourceCompactionSeq ?? null;
		return { messages, entries: new AgentLogStore(this.storage).entries(messages, source), page };
	}

	loopMessagePageRows(input: { page: number; after?: number }): { rows: LoopMessageRow[]; page: BotLoopMessagesResponse['page'] } {
		const pageIndex = this.loopMessagePageIndex();
		const requestedPage = Math.max(1, Math.floor(input.page));
		const currentDescriptor = pageIndex.descriptors.find((descriptor) => descriptor.page === requestedPage) ??
			pageIndex.descriptors[pageIndex.descriptors.length - 1] ?? { page: 1, sourceCompactionSeq: null };
		const after = currentDescriptor.page === 1 ? Math.max(0, Math.floor(input.after ?? 0)) : 0;
		const rows = this.loopMessageRowsForPage(currentDescriptor.sourceCompactionSeq, after);
		const summaries = this.loopMessagePageSummaries(pageIndex);
		const currentSummary = summaries.find((summary) => summary.page === currentDescriptor.page);
		return {
			rows,
			page: {
				currentPage: currentDescriptor.page,
				pageCount: pageIndex.descriptors.length,
				pages: summaries,
				compactionPageBySeq: Object.fromEntries([...pageIndex.compactionPageBySeq.entries()].map(([seq, page]) => [String(seq), page])),
				...(currentDescriptor.newerPage ? { newerPage: currentDescriptor.newerPage } : {}),
				...(currentSummary?.olderPage ? { olderPage: currentSummary.olderPage } : {}),
			},
		};
	}

	loopMessagePageIndex(): LoopMessagePageIndex {
		const descriptors: LoopMessagePageDescriptor[] = [];
		const compactionPageBySeq = new Map<number, number>();
		const visitedSources = new Set<string>();
		const appendPage = (sourceCompactionSeq: number | null, newerPage?: number): void => {
			if (descriptors.length >= loopMessagePageIndexLimit) {
				return;
			}
			const sourceKey = sourceCompactionSeq === null ? 'active' : String(sourceCompactionSeq);
			if (visitedSources.has(sourceKey)) {
				return;
			}
			visitedSources.add(sourceKey);
			const descriptor: LoopMessagePageDescriptor = {
				page: descriptors.length + 1,
				sourceCompactionSeq,
				...(newerPage ? { newerPage } : {}),
			};
			descriptors.push(descriptor);
			for (const seq of this.loopMessageCompactionSeqsWithChildren(sourceCompactionSeq)) {
				if (descriptors.length >= loopMessagePageIndexLimit) {
					break;
				}
				if (compactionPageBySeq.has(seq)) {
					continue;
				}
				compactionPageBySeq.set(seq, descriptors.length + 1);
				appendPage(seq, descriptor.page);
			}
		};
		appendPage(null);
		return { descriptors, compactionPageBySeq };
	}

	loopMessageRowsForPage(sourceCompactionSeq: number | null, afterSeq: number, initialLimit?: number): LoopMessageRow[] {
		if (sourceCompactionSeq === null) {
			const filters = ['m.compacted_by IS NULL', 'm.deleted_at IS NULL', ...(afterSeq > 0 ? ['m.seq > ?'] : [])];
			const params = [...(afterSeq > 0 ? [afterSeq] : [])];
			const limit = afterSeq > 0 ? undefined : positiveInteger(initialLimit);
			if (limit !== undefined) {
				return this.storage.sql
					.exec<LoopMessageRow>(
						`SELECT *
						 FROM (
							SELECT m.seq, m.position, m.run_id, m.role, m.message_json, m.tool_result_view_json, m.tool_result_view_version, m.origin, m.status,
							       m.token_estimate, m.stream_seq, m.display_event_seq, display.type AS display_event_type,
							       display.payload_json AS display_event_payload_json, m.compacted_by, m.deleted_at, m.created_at,
							       CASE WHEN EXISTS (SELECT 1 FROM loop_message_logs l WHERE l.message_seq = m.seq) THEN 1 ELSE 0 END AS has_logs
							FROM loop_messages m
							LEFT JOIN events display ON display.seq = m.display_event_seq
							WHERE ${filters.join('\n\t\t\t\t\t\t\t   AND ')}
							ORDER BY m.position DESC, m.seq DESC
							LIMIT ?
						 )
						 ORDER BY position ASC, seq ASC`,
						...params,
						limit,
					)
					.toArray();
			}
			return this.storage.sql
				.exec<LoopMessageRow>(
					`SELECT m.seq, m.position, m.run_id, m.role, m.message_json, m.tool_result_view_json, m.tool_result_view_version, m.origin, m.status,
					        m.token_estimate, m.stream_seq, m.display_event_seq, display.type AS display_event_type,
					        display.payload_json AS display_event_payload_json, m.compacted_by, m.deleted_at, m.created_at,
					        CASE WHEN EXISTS (SELECT 1 FROM loop_message_logs l WHERE l.message_seq = m.seq) THEN 1 ELSE 0 END AS has_logs
					 FROM loop_messages m
					 LEFT JOIN events display ON display.seq = m.display_event_seq
					 WHERE ${filters.join('\n\t\t\t\t\t   AND ')}
					 ORDER BY m.position ASC, m.seq ASC
					 ${afterSeq > 0 ? 'LIMIT 2000' : ''}`,
					...params,
				)
				.toArray();
		}
		return this.storage.sql
			.exec<LoopMessageRow>(
				`SELECT m.seq, m.position, m.run_id, m.role, m.message_json, m.tool_result_view_json, m.tool_result_view_version, m.origin, m.status,
				        m.token_estimate, m.stream_seq, m.display_event_seq, display.type AS display_event_type,
				        display.payload_json AS display_event_payload_json, m.compacted_by, m.deleted_at, m.created_at,
				        CASE WHEN EXISTS (SELECT 1 FROM loop_message_logs l WHERE l.message_seq = m.seq) THEN 1 ELSE 0 END AS has_logs
				 FROM loop_messages m
				 LEFT JOIN events display ON display.seq = m.display_event_seq
				 WHERE m.compacted_by = ?
				   AND m.deleted_at IS NULL
				 ORDER BY m.position ASC, m.seq ASC`,
				sourceCompactionSeq,
			)
			.toArray();
	}

	latestActiveLoopCompactionBoundary(): { messageSeq: number; requestSeq: number; created_at: string } | null {
		const row = this.storage.sql
			.exec<{ message_seq: number; request_seq: number | null; created_at: string }>(
				`SELECT m.seq AS message_seq, m.stream_seq AS request_seq, m.created_at
				 FROM loop_messages m
				 WHERE m.compacted_by IS NULL
				   AND m.deleted_at IS NULL
				   AND m.origin = 'compaction'
				   AND EXISTS (
					SELECT 1
					FROM loop_messages child
					WHERE child.compacted_by = m.seq
					  AND child.deleted_at IS NULL
				   )
				 ORDER BY m.seq DESC
				 LIMIT 1`,
			)
			.toArray()[0];
		if (!row || typeof row.message_seq !== 'number' || typeof row.created_at !== 'string') {
			return null;
		}
		const requestSeq = typeof row.request_seq === 'number' ? row.request_seq : row.message_seq;
		return { messageSeq: row.message_seq, requestSeq, created_at: row.created_at };
	}

	loopMessageLogsForSeq(context: ResultRenderContext, seq: number): BotLoopMessageLogsResponse {
		if (!Number.isInteger(seq) || seq <= 0) {
			throw new RepositoryError('bad_request', 'Loop message sequence is invalid.', 400);
		}
		const row = this.loopMessageRow(seq);
		if (!row) {
			throw new RepositoryError('not_found', 'Loop message was not found.', 404);
		}
		const logs = this.storage.sql
			.exec<LoopMessageLogRow>(
				`SELECT id, message_seq, kind, encoding, base_log_id, prefix_length, text_length, chunk_count, created_at
				 FROM loop_message_logs
				 WHERE message_seq = ?
				 ORDER BY id ASC`,
				seq,
			)
			.toArray()
			.map((log) => loopMessageLogFromRow(log, this.reconstructLoopMessageLogText(log.id)));
		return { message: loopMessageFromRow(row, context), logs };
	}

	loopMessageRow(seq: number): LoopMessageRow | undefined {
		return this.storage.sql.exec<LoopMessageRow>(`${loopMessageRowSelect} WHERE m.seq = ? LIMIT 1`, seq).toArray()[0];
	}

	reloadActiveLoopMessageRows(seqs: number[]): LoopMessageRow[] {
		if (!seqs.length) return [];
		// A single JSON array avoids the SQL variable limit. Keep the caller's
		// selection order and exclude rows retired during the provider call.
		const current = this.storage.sql.exec<LoopMessageRow>(
			`${loopMessageRowSelect} WHERE m.seq IN (SELECT value FROM json_each(?))`,
			JSON.stringify(seqs),
		).toArray();
		const bySeq = new Map(current.map(row => [row.seq, row]));
		return seqs.flatMap(seq => {
			const row = bySeq.get(seq);
			return row && !row.deleted_at && row.compacted_by == null ? [row] : [];
		});
	}

	recordLoopMessageLog(messageSeq: number, kind: BotLoopMessageLogKind, text: string): void {
		const base = this.latestLoopMessageLogBase(kind);
		const encoded = base ? encodeLoopMessageLog(text, base.text, base.id) : { encoding: 'full' as const, text };
		const now = new Date().toISOString();
		const chunks = chunkText(encoded.text, loopMessageLogChunkLength);
		this.storage.sql.exec(
			`INSERT INTO loop_message_logs (message_seq, kind, encoding, base_log_id, prefix_length, text_length, chunk_count, created_at)
			 VALUES (?, ?, ?, ?, ?, ?, ?, ?)`,
			messageSeq,
			kind,
			encoded.encoding,
			encoded.baseLogId ?? null,
			encoded.prefixLength ?? null,
			text.length,
			chunks.length,
			now,
		);
		const logId = this.storage.sql.exec<{ id: number }>(`SELECT last_insert_rowid() AS id`).one().id;
		for (let index = 0; index < chunks.length; index += 1) {
			this.storage.sql.exec(
				`INSERT INTO loop_message_log_chunks (log_id, chunk_index, text) VALUES (?, ?, ?)`,
				logId,
				index,
				chunks[index] ?? '',
			);
		}
	}

	reconstructLoopMessageLogText(logId: number): string {
		const chain: Array<{ row: LoopMessageLogRow; suffix: string }> = [];
		let id = logId;
		for (;;) {
			const row = this.storage.sql.exec<LoopMessageLogRow>('SELECT * FROM loop_message_logs WHERE id = ? LIMIT 1', id).toArray()[0];
			if (!row) throw new RepositoryError('not_found', 'Loop message log was not found.', 404);
			let suffix = '';
			for (const chunk of this.storage.sql.exec<LoopMessageLogChunkRow>('SELECT * FROM loop_message_log_chunks WHERE log_id = ? ORDER BY chunk_index LIMIT 10000', id)) {
				suffix += chunk.text;
			}
			chain.push({ row, suffix });
			if (row.encoding === 'full') break;
			if (!row.base_log_id || row.base_log_id >= row.id) throw new RepositoryError('server_error', 'The log chain is invalid.', 500);
			id = row.base_log_id;
		}
		let text = '';
		for (const { row, suffix } of chain.reverse()) text = row.encoding === 'full' ? suffix : row.encoding === 'append' ? text + suffix : text.slice(0, row.prefix_length ?? 0) + suffix;
		return text;
	}

	private loopMessageDisplayEventRow(
		displayEventSeq: number | undefined,
	): Pick<LoopMessageRow, 'display_event_seq' | 'display_event_type' | 'display_event_payload_json'> {
		if (typeof displayEventSeq !== 'number' || !Number.isInteger(displayEventSeq) || displayEventSeq <= 0) {
			return { display_event_seq: null, display_event_type: null, display_event_payload_json: null };
		}
		const row = this.storage.sql
			.exec<{ seq: number; type: BotRuntimeEventType; payload_json: string }>(
				`SELECT seq, type, payload_json FROM events WHERE seq = ? LIMIT 1`,
				displayEventSeq,
			)
			.toArray()[0];
		if (!row || row.type !== 'tool_result') {
			return { display_event_seq: null, display_event_type: null, display_event_payload_json: null };
		}
		return {
			display_event_seq: row.seq,
			display_event_type: row.type,
			display_event_payload_json: row.payload_json,
		};
	}

	nextLoopMessagePosition(): number {
		return this.storage.sql
			.exec<{ position: number }>(`SELECT COALESCE(MAX(position), 0) + 1 AS position FROM loop_messages`)
			.one().position;
	}

	private loopMessagePageSummaries(pageIndex: LoopMessagePageIndex): BotLoopMessagePageSummary[] {
		return pageIndex.descriptors.map((descriptor) => {
			const summary = this.loopMessagePageCount(descriptor.sourceCompactionSeq);
			const olderPage = pageIndex.descriptors.find((item) => item.newerPage === descriptor.page)?.page;
			return {
				page: descriptor.page,
				isNewest: descriptor.page === 1,
				compactionSessionId: this.storage.sql.exec<{ session_id: string | null }>("SELECT session_id FROM loop_messages WHERE compacted_by IS ? AND origin = 'compaction' AND deleted_at IS NULL ORDER BY position, seq LIMIT 1", descriptor.sourceCompactionSeq).toArray()[0]?.session_id ?? null,
				messageCount: summary.messageCount,
				...(summary.fromSeq !== null ? { fromSeq: summary.fromSeq } : {}),
				...(summary.toSeq !== null ? { toSeq: summary.toSeq } : {}),
				...(descriptor.sourceCompactionSeq !== null ? { sourceCompactionSeq: descriptor.sourceCompactionSeq } : {}),
				...(descriptor.newerPage ? { newerPage: descriptor.newerPage } : {}),
				...(olderPage ? { olderPage } : {}),
			};
		});
	}

	private loopMessageCompactionSeqsWithChildren(sourceCompactionSeq: number | null): number[] {
		return this.storage.sql
			.exec<{ seq: number }>(
				`SELECT m.seq
				 FROM loop_messages m
				 WHERE m.compacted_by ${sourceCompactionSeq === null ? 'IS NULL' : '= ?'}
				   AND m.deleted_at IS NULL
				   AND m.origin = 'compaction'
				   AND EXISTS (
					SELECT 1 FROM loop_messages child
					WHERE child.compacted_by = m.seq AND child.deleted_at IS NULL
				   )
				 ORDER BY m.position DESC, m.seq DESC`,
				...(sourceCompactionSeq === null ? [] : [sourceCompactionSeq]),
			)
			.toArray()
			.map((row) => row.seq)
			.filter((seq) => Number.isInteger(seq));
	}

	private loopMessagePageCount(sourceCompactionSeq: number | null): { messageCount: number; fromSeq: number | null; toSeq: number | null } {
		// `IS ?` is NULL for the active page and the archive seq otherwise.
		// loop_messages_visible covers deleted_at, compacted_by, and seq, so this
		// aggregate does not read message bodies.
		const row = this.storage.sql.exec<{ message_count: number; from_seq: number | null; to_seq: number | null }>(
			`SELECT COUNT(*) AS message_count, MIN(seq) AS from_seq, MAX(seq) AS to_seq
			 FROM loop_messages
			 WHERE deleted_at IS NULL AND compacted_by IS ?`,
			sourceCompactionSeq,
		).one();
		return {
			messageCount: row.message_count,
			fromSeq: row.from_seq,
			toSeq: row.to_seq,
		};
	}

	private latestLoopMessageLogBase(kind: BotLoopMessageLogKind): { id: number; text: string } | null {
		const row = this.storage.sql
			.exec<{ id: number }>(`SELECT id FROM loop_message_logs WHERE kind = ? ORDER BY id DESC LIMIT 1`, kind)
			.toArray()[0];
		if (!row) return null;
		let id: number | null = row.id;
		let depth = 0;
		while (id !== null && depth < rawLogDeltaDepthLimit) {
			const base: { base_log_id: number | null } | undefined = this.storage.sql.exec<{ base_log_id: number | null }>('SELECT base_log_id FROM loop_message_logs WHERE id = ? LIMIT 1', id).toArray()[0];
			id = base?.base_log_id ?? null;
			if (id !== null) depth++;
		}
		return depth < rawLogDeltaDepthLimit ? { id: row.id, text: this.reconstructLoopMessageLogText(row.id) } : null;
	}

	removeLog(id: number): void {
		const dependents = this.storage.sql.exec<{ id: number }>('SELECT id FROM loop_message_logs WHERE base_log_id = ? ORDER BY id LIMIT 1000', id).toArray();
		for (const row of dependents) this.materializeLoopMessageLog(row.id);
		this.storage.sql.exec('DELETE FROM loop_message_log_chunks WHERE log_id = ?', id);
		this.storage.sql.exec('DELETE FROM loop_message_logs WHERE id = ?', id);
	}

	pruneExpiredRawLogs(cutoff: string, pages: number[]): void {
		const protectedPage = `m.compacted_by IS NULL${pages.length ? ` OR m.compacted_by IN (${pages.map(() => '?').join(',')})` : ''}`;
		const rows = this.storage.sql.exec<{ id: number }>(`SELECT l.id FROM loop_message_logs l JOIN loop_messages m ON m.seq = l.message_seq WHERE l.created_at < ? AND NOT (${protectedPage}) ORDER BY l.id LIMIT 100`, cutoff, ...pages).toArray();
		this.storage.transactionSync(() => { for (const row of rows) this.removeLog(row.id); });
	}

	/**
	 * Physically delete history that retention has released (design §2.4).
	 *
	 * The active context — `compacted_by IS NULL AND deleted_at IS NULL` — can
	 * never match any of these predicates, so a live provider window is never
	 * touched no matter how old it is. Bounded by `limit`: `pendingMore` reports
	 * that expired rows remain for the next pass.
	 */
	pruneExpiredLoopMessages(options: { now?: Date; limit?: number } = {}): LoopMessageRetentionResult {
		const batch = this.pruneExpiredLoopMessageBatch(options);
		// A single-batch caller has no continuation to resume from, so the scan
		// bookkeeping stays inside this module.
		return {
			deletedMessages: batch.deletedMessages,
			deletedLogs: batch.deletedLogs,
			stampedSummaries: batch.stampedSummaries,
			pendingMore: batch.pendingMore,
		};
	}

	private pruneExpiredLoopMessageBatch(
		options: { now?: Date; limit?: number; after?: LoopMessageRetentionCursor },
	): LoopMessageRetentionBatch {
		const now = options.now ?? new Date();
		const limit = positiveInteger(options.limit) ?? loopMessageRetentionBatchSize;
		const compactedCutoff = new Date(now.getTime() - compactedLoopMessageRetentionDays * dayMs).toISOString();
		const summaryCutoff = new Date(now.getTime() - compactionSummaryLoopMessageRetentionDays * dayMs).toISOString();
		const deletedCutoff = new Date(now.getTime() - deletedLoopMessageRetentionDays * dayMs).toISOString();
		// The widest of the three cutoffs bounds the range scan. Each branch still
		// carries its own cutoff, so this stays a pure index bound and no branch can
		// widen when the retention constants change independently.
		const widestCutoff = [compactedCutoff, summaryCutoff, deletedCutoff].reduce(
			(widest, cutoff) => (cutoff > widest ? cutoff : widest),
		);
		// No continuation means starting at the bottom of the index. The empty
		// string sorts below every ISO timestamp, so the sentinel needs no separate
		// branch in the statement.
		const protectedPages = this.loopMessagePageIndex().descriptors.slice(0, 3).flatMap(page => page.sourceCompactionSeq === null ? [] : [page.sourceCompactionSeq]);
		const exemption = protectedPages.length ? ` AND compacted_by NOT IN (${protectedPages.map(() => '?').join(',')})` : '';
		const afterCreatedAt = options.after?.createdAt ?? '';
		const afterSeq = options.after?.seq ?? 0;
		const selected = this.storage.sql
			.exec<ExpiredLoopMessageScanRow>(
				// Bounding the whole predicate by the widest cutoff lets
				// loop_messages_retention answer it as one created_at range scan in
				// index order, stopping at the limit, instead of a full table scan.
				// The continuation is the same index's lower bound: the `>=` keeps the
				// scan a range, and the tuple comparison makes it strict.
				`SELECT seq, compacted_by AS compactedBy, origin, created_at AS createdAt
				 FROM loop_messages
				 WHERE created_at < ?
				   AND created_at >= ?
				   AND (created_at > ? OR (created_at = ? AND seq > ?))
				   AND (
					(compacted_by IS NOT NULL AND origin != 'compaction' AND created_at < ?${exemption})
					OR (compacted_by IS NOT NULL AND origin = 'compaction' AND created_at < ?)
					OR (deleted_at IS NOT NULL AND created_at < ?)
				   )
				 ORDER BY created_at ASC, seq ASC
				 LIMIT ?`,
				widestCutoff,
				afterCreatedAt,
				afterCreatedAt,
				afterCreatedAt,
				afterSeq,
				compactedCutoff,
				...protectedPages,
				summaryCutoff,
				deletedCutoff,
				limit,
			)
			.toArray();
		// Read in scan order, before the re-sort below reorders it: the continuation
		// has to be the last row the index reached, not the highest sequence number.
		const last = selected.at(-1);
		const after = last ? { createdAt: last.createdAt, seq: last.seq } : null;
		// The withholding guard below reads children before their summary, which
		// is sequence order rather than the index order this batch arrived in.
		const expired = selected.sort((left, right) => left.seq - right.seq);
		if (expired.length === 0) {
			return { deletedMessages: 0, deletedLogs: 0, stampedSummaries: 0, pendingMore: false, selected: 0, after };
		}
		const prune = (): Omit<LoopMessageRetentionResult, 'pendingMore'> =>
			this.physicallyDeleteLoopMessages(expired, now.toISOString());
		const deleted = typeof this.storage.transactionSync === 'function' ? this.storage.transactionSync(prune) : prune();
		return { ...deleted, pendingMore: expired.length >= limit, selected: expired.length, after };
	}

	/**
	 * Spend a whole sweep allowance in batches (design §2.4).
	 *
	 * The sweep is the only path that prunes more than one batch, and it visits
	 * participants whose backlog predates retention entirely. Spending the
	 * allowance in one call would put thousands of rows under a single input-gate
	 * hold; spending it batch by batch keeps every transaction short, and the
	 * wall-clock budget keeps the visit itself short enough for its caller to
	 * still be listening. Whichever bound stops the loop, the batches already
	 * committed stand and `pendingMore` carries the remainder to the next cycle.
	 *
	 * Yielding between batches is what makes both of those true, and it is why
	 * this is async. The Workers runtime freezes the clock for the length of a
	 * synchronous stretch — `Date.now()` reports the time of the last I/O — so a
	 * loop that never awaited would read the same instant on every batch and
	 * could never reach its budget; and the object's input gate would stay shut
	 * for all forty batches, which is precisely the long hold the batching is
	 * meant to avoid.
	 *
	 * Yielding also means other events reach the object mid-pass, so every batch
	 * re-selects against current storage:
	 *
	 * - A tick that starts mid-pass writes rows stamped now, which are days
	 *   inside every cutoff and cannot be selected by a later batch. Rows it
	 *   compacts or soft-deletes become candidates only once their own cutoff
	 *   passes, well after this visit ends.
	 * - A full storage clear that lands mid-pass is caught by `shouldContinue`,
	 *   which the caller backs with the tombstone the clear sets before its first
	 *   await. That ordering matters: it means the loop can only ever resume
	 *   either before the clear started or after the tombstone is visible, never
	 *   in the window where the tables have been dropped and not yet rebuilt.
	 *   Even without the guard a later batch would select nothing from the
	 *   rebuilt empty tables and so write nothing — the post-clear repopulation
	 *   invariant holds either way — but stopping is the honest answer.
	 *
	 * The keyset continuation the batches share also survives the pass: a pass
	 * stopped by the clock reports the position it reached as `scanCursor`, and
	 * the caller seeds the next pass with it through `after`. Without that, an
	 * expired prefix too long to traverse inside one budget — every candidate in
	 * it withheld for a surviving child — would be re-walked from the bottom by
	 * every nightly visit, and the deletable rows behind it would stay stranded
	 * for as long as the prefix outlives the budget.
	 *
	 * `pendingMore` keeps its plain meaning either way: what this pass, over the
	 * range it scanned, still sees expired. A resumed pass that drains to the end
	 * of the range answers false without having looked below where it started,
	 * which is honest about this pass and enough for the caller, because dropping
	 * the cursor is exactly what makes the next one rescan from the bottom. The
	 * alternative — carrying "I skipped a prefix" into the flag — would report
	 * pending work no visit can act on until the wrap comes round anyway.
	 */
	async pruneExpiredLoopMessagesWithinBudget(
		options: {
			now?: Date;
			rowAllowance: number;
			timeBudgetMs: number;
			nowMs?: () => number;
			/** Where to resume the scan: a previous pass's `scanCursor`, if it left one. */
			after?: LoopMessageRetentionCursor;
			/** Checked after each yield; false ends the pass with what it has. */
			shouldContinue?: () => boolean;
		},
	): Promise<SweepLoopMessageRetentionResult> {
		const now = options.now ?? new Date();
		const nowMs = options.nowMs ?? Date.now;
		const startedAtMs = nowMs();
		const totals = { deletedMessages: 0, deletedLogs: 0, stampedSummaries: 0, pendingMore: false };
		// An allowance that is not a positive row count is nothing to do rather
		// than a batch's worth of work: the batch size is this loop's step, never
		// its floor. The zero-row answer claims nothing about what is left, because
		// a pass that never looked has not learned anything to report.
		const rowAllowance = positiveInteger(options.rowAllowance) ?? 0;
		let timeBudgetExhausted = false;
		// Seeded from the caller's persisted position, so a pass that ran out of
		// budget mid-scan is continued rather than restarted.
		let after = options.after;
		// Non-null only on the paths that leave the scan unfinished with rows still
		// behind it; every other exit hands back null, which tells the caller to
		// drop any position it was holding and start the next pass at the bottom.
		let scanCursor: LoopMessageRetentionCursor | null = null;
		// Rows a batch selected but could not delete are still expired rows this
		// object holds, so they keep `pendingMore` true even once the cursor has
		// stepped past them.
		let withheldAny = false;
		let remaining = rowAllowance;
		while (remaining > 0) {
			const batch = this.pruneExpiredLoopMessageBatch({
				now,
				// Never ask for more than the allowance still covers: the last batch
				// of a pass is as short as what is left of it.
				limit: Math.min(loopMessageRetentionBatchSize, remaining),
				...(after ? { after } : {}),
			});
			totals.deletedMessages += batch.deletedMessages;
			totals.deletedLogs += batch.deletedLogs;
			totals.stampedSummaries += batch.stampedSummaries;
			withheldAny ||= batch.selected > batch.deletedMessages;
			totals.pendingMore = batch.pendingMore || withheldAny;
			remaining = rowAllowance - totals.deletedMessages;
			// The scan itself reached the end of the expired range. `pendingMore` may
			// still be true from rows this pass withheld, but there is no position
			// worth keeping: the next pass wants the bottom, where those same
			// withheld rows are re-examined against children that may have aged out.
			if (!batch.pendingMore || batch.after === null) {
				break;
			}
			// The allowance ran out, so this pass spent all of it on real deletions:
			// the rows it walked past are gone rather than skipped, and the next pass
			// starting at the bottom makes progress instead of re-walking them. That
			// wrap is also the only thing that re-examines rows below this position —
			// ones withheld earlier in this pass, and ones that became deletable
			// while it ran.
			if (remaining <= 0) {
				break;
			}
			// Advance past everything this batch looked at, deleted or not. A head
			// batch that could only withhold summaries whose children survive would
			// otherwise be re-selected by every batch and every later visit, leaving
			// the deletable rows behind it unreachable until those children expire.
			// The cursor is strictly increasing over a finite table, so the loop
			// terminates on its own even before the allowance and the clock.
			after = batch.after;
			await yieldBetweenLoopMessageRetentionBatches();
			// `shouldContinue` first: a yield during which both the budget ran out and
			// the caller's storage stopped being writable is a clear-stop, not a
			// truncated visit. Reporting it the other way round would count an object
			// that is about to be erased as one whose backlog is still draining.
			if (options.shouldContinue?.() === false) {
				scanCursor = after;
				break;
			}
			if (nowMs() - startedAtMs >= options.timeBudgetMs) {
				timeBudgetExhausted = true;
				scanCursor = after;
				break;
			}
		}
		return { loopMessages: totals, timeBudgetExhausted, scanCursor };
	}

	private pruneRuntimeDiagnosticLoopMessages(): number {
		let deletedCount = 0;
		for (const origin of runtimeDiagnosticLoopMessageOrigins) {
			deletedCount += this.physicallyDeleteExpiredRuntimeDiagnosticLoopMessages(origin);
		}
		return deletedCount;
	}

	private physicallyDeleteExpiredRuntimeDiagnosticLoopMessages(origin: RuntimeDiagnosticLoopMessageOrigin): number {
		const expired = this.storage.sql
			.exec<ExpiredLoopMessageRow>(
				`SELECT seq, compacted_by AS compactedBy, origin
				 FROM loop_messages
				 WHERE origin = ?
				 ORDER BY seq DESC
				 LIMIT -1 OFFSET ?`,
				origin,
				runtimeDiagnosticLoopMessageRetentionCount,
			)
			.toArray()
			.sort((left, right) => left.seq - right.seq);
		if (expired.length === 0) {
			return 0;
		}
		// Compaction deliberately absorbs diagnostic rows that never contributed to
		// provider history, so an expired diagnostic row can belong to a ledger.
		// This path therefore stamps its summaries exactly like the retention pass;
		// the shared deletion applies both invariants in one place.
		return this.physicallyDeleteLoopMessages(expired, new Date().toISOString()).deletedMessages;
	}

	/**
	 * Delete loop messages together with their logs, inside the caller's
	 * transaction, preserving two stored invariants:
	 *
	 * - Delta logs chain across message ownership, so every surviving log whose
	 *   base is about to disappear is materialized first.
	 * - A compaction summary that keeps a child must record that some of its
	 *   children are gone, so `ledger_pruned_at` is stamped in the same
	 *   transaction as the deletion that pruned them.
	 * - Agent-log notices anchored to a deleted row are re-anchored or settled
	 *   before the row disappears, so a dangling join cannot change their page.
	 */
	private physicallyDeleteLoopMessages(
		expired: readonly ExpiredLoopMessageRow[],
		prunedAt: string,
	): Omit<LoopMessageRetentionResult, 'pendingMore'> {
		const deletable = this.loopMessagesWithoutSurvivingChildren(expired);
		if (deletable.length === 0) {
			return { deletedMessages: 0, deletedLogs: 0, stampedSummaries: 0 };
		}
		const deletedSeqs = deletable.map((row) => row.seq);
		const stampedSummaries = this.stampPrunedCompactionLedgers(deletable, prunedAt);
		const deletedLogs = this.deleteLoopMessageLogs(deletedSeqs);
		new AgentLogStore(this.storage).settleDeletedLoopMessages(deletedSeqs);
		for (const chunk of chunked(deletedSeqs, loopMessageDeleteStatementWidth)) {
			this.storage.sql.exec(`DELETE FROM loop_messages WHERE seq IN (${sqlPlaceholders(chunk.length)})`, ...chunk);
		}
		return { deletedMessages: deletedSeqs.length, deletedLogs, stampedSummaries };
	}

	/**
	 * Withhold any summary in the batch that would leave a child behind. Children
	 * always expire before the summary that absorbed them, so this only bites at
	 * a batch boundary or when a child was resurrected — but deleting a summary
	 * whose child survives would make that child unreachable from the page index
	 * instead of deleting it.
	 */
	private loopMessagesWithoutSurvivingChildren(expired: readonly ExpiredLoopMessageRow[]): ExpiredLoopMessageRow[] {
		const expiredChildrenByParent = new Map<number, number[]>();
		for (const row of expired) {
			if (row.compactedBy === null) {
				continue;
			}
			expiredChildrenByParent.set(row.compactedBy, [...(expiredChildrenByParent.get(row.compactedBy) ?? []), row.seq]);
		}
		const summaries = expired.filter((row) => row.origin === 'compaction').map((row) => row.seq);
		const childCountByParent = new Map<number, number>();
		for (const chunk of chunked(summaries, loopMessageDeleteStatementWidth)) {
			for (const row of this.storage.sql
				.exec<{ parentSeq: number; childCount: number }>(
					`SELECT compacted_by AS parentSeq, COUNT(*) AS childCount
					 FROM loop_messages
					 WHERE compacted_by IN (${sqlPlaceholders(chunk.length)})
					 GROUP BY compacted_by`,
					...chunk,
				)
				.toArray()) {
				childCountByParent.set(row.parentSeq, row.childCount);
			}
		}
		// In ascending sequence order a child is always decided before the summary
		// that absorbed it, so withholding cascades up a summary chain in one pass.
		const withheld = new Set<number>();
		for (const row of expired) {
			const childCount = childCountByParent.get(row.seq) ?? 0;
			if (childCount === 0) {
				continue;
			}
			const expiring = (expiredChildrenByParent.get(row.seq) ?? []).filter((seq) => !withheld.has(seq)).length;
			if (childCount > expiring) {
				withheld.add(row.seq);
			}
		}
		return withheld.size === 0 ? [...expired] : expired.filter((row) => !withheld.has(row.seq));
	}

	private stampPrunedCompactionLedgers(deletable: readonly ExpiredLoopMessageRow[], prunedAt: string): number {
		const deletedSeqs = new Set(deletable.map((row) => row.seq));
		const summarySeqs = [
			...new Set(
				deletable
					.map((row) => row.compactedBy)
					.filter((seq): seq is number => seq !== null && !deletedSeqs.has(seq)),
			),
		];
		let stamped = 0;
		for (const chunk of chunked(summarySeqs, loopMessageDeleteStatementWidth)) {
			// Keep the first prune's timestamp: it is the moment the summary stopped
			// being a complete record, and later prunes do not make it less true.
			this.storage.sql.exec(
				`UPDATE loop_messages
				 SET ledger_pruned_at = ?
				 WHERE seq IN (${sqlPlaceholders(chunk.length)})
				   AND ledger_pruned_at IS NULL`,
				prunedAt,
				...chunk,
			);
			stamped += this.storage.sql.exec<{ count: number }>(`SELECT changes() AS count`).one().count;
		}
		return stamped;
	}

	/**
	 * Whether any log belongs to these messages, answered from
	 * `loop_message_logs_message` rather than by materializing the table.
	 *
	 * A false here is exactly the case where the full pass would find no ids to
	 * delete, and so would materialize nothing: the delta-chain invariant only
	 * has work to do when some log is about to disappear.
	 */
	private hasLoopMessageLogsFor(deletedSeqs: readonly number[]): boolean {
		for (const chunk of chunked(deletedSeqs, loopMessageDeleteStatementWidth)) {
			const found = this.storage.sql
				.exec<{ found: number }>(
					`SELECT EXISTS (
						SELECT 1 FROM loop_message_logs WHERE message_seq IN (${sqlPlaceholders(chunk.length)})
					 ) AS found`,
					...chunk,
				)
				.one().found;
			if (found) {
				return true;
			}
		}
		return false;
	}

	private deleteLoopMessageLogs(deletedSeqs: readonly number[]): number {
		if (!this.hasLoopMessageLogsFor(deletedSeqs)) return 0;
		let count = 0;
		for (const seq of deletedSeqs) {
			const rows = this.storage.sql.exec<{ id: number }>('SELECT id FROM loop_message_logs WHERE message_seq = ? ORDER BY id LIMIT 10000', seq).toArray();
			for (const row of rows) { this.removeLog(row.id); count++; }
		}
		return count;
	}

	private materializeLoopMessageLog(logId: number): void {
		const text = this.reconstructLoopMessageLogText(logId);
		const chunks = chunkText(text, loopMessageLogChunkLength);
		this.storage.sql.exec(
			`UPDATE loop_message_logs
			 SET encoding = 'full', base_log_id = NULL, prefix_length = NULL, text_length = ?, chunk_count = ?
			 WHERE id = ?`,
			text.length,
			chunks.length,
			logId,
		);
		this.storage.sql.exec(`DELETE FROM loop_message_log_chunks WHERE log_id = ?`, logId);
		for (let index = 0; index < chunks.length; index += 1) {
			this.storage.sql.exec(
				`INSERT INTO loop_message_log_chunks (log_id, chunk_index, text) VALUES (?, ?, ?)`,
				logId,
				index,
				chunks[index] ?? '',
			);
		}
	}
}

function isRuntimeDiagnosticLoopMessageOrigin(
	origin: LoopMessageGroupEntry['origin'],
): origin is RuntimeDiagnosticLoopMessageOrigin {
	return runtimeDiagnosticLoopMessageOrigins.some((diagnosticOrigin) => diagnosticOrigin === origin);
}

function loopMessageContentFormat(row: LoopMessageRow): BotLoopMessage['contentFormat'] {
	if (row.role === 'tool') return row.tool_result_view_json ? 'markdown' : 'json';
	if (row.role === 'assistant') return 'text';
	if (row.role === 'user' && row.origin === 'input') return 'markdown';
	// Old rows without format evidence retain the JSON fallback.
	return 'json';
}

function loopApiMessage(message: ChatMessage): ChatMessage {
	return {
		role: message.role,
		...(message.content === undefined ? {} : { content: message.content }),
		...(message.tool_call_id === undefined ? {} : { tool_call_id: message.tool_call_id }),
		...(message.tool_calls === undefined ? {} : { tool_calls: message.tool_calls.map(call => ({ id: call.id, type: call.type, function: { name: call.function.name, arguments: call.function.arguments } })) }),
		...(message.reasoning === undefined ? {} : { reasoning: message.reasoning }),
		...(message.reasoning_format === readableReasoningFormat ? { reasoning_format: readableReasoningFormat } : {}),
		...(message.reasoning_content === undefined ? {} : { reasoning_content: message.reasoning_content }),
		// Exact provider details stay opaque here. Their full payload belongs in the owner modal.
		...(message.reasoning_details === undefined ? {} : { reasoning_details: message.reasoning_details }),
	};
}

export function loopMessageFromRow(row: LoopMessageRow, context: ResultRenderContext): BotLoopMessage {
	const display = loopMessageDisplayFromRow(row);
	return {
		seq: row.seq,
		position: row.position,
		runId: row.run_id,
		role: row.role,
		message: loopApiMessage(renderStoredLoopMessage(row, context, display?.name)),
		contentFormat: loopMessageContentFormat(row),
		...(display ? { display } : {}),
		origin: row.origin,
		tokenEstimate: row.token_estimate,
		createdAt: row.created_at,
		...(row.status ? { status: row.status } : {}),
		...(row.stream_seq !== null ? { streamSeq: row.stream_seq } : {}),
		...(row.compacted_by ? { compactedBy: row.compacted_by } : {}),
		...(row.deleted_at ? { deletedAt: row.deleted_at } : {}),
		...(row.has_logs ? { hasLogs: true } : {}),
	};
}

export function encodeLoopMessageLog(
	text: string,
	baseText: string,
	baseLogId: number,
): { encoding: BotLoopMessageLogEncoding; text: string; baseLogId?: number; prefixLength?: number } {
	if (text.startsWith(baseText) && text.length > baseText.length) {
		const suffix = text.slice(baseText.length);
		if (suffix.length < text.length * 0.9) {
			return { encoding: 'append', text: suffix, baseLogId };
		}
	}
	const prefixLength = commonPrefixLength(text, baseText);
	if (prefixLength >= 256 && prefixLength >= text.length * 0.4) {
		return { encoding: 'replace_tail', text: text.slice(prefixLength), baseLogId, prefixLength };
	}
	return { encoding: 'full', text };
}

function loopMessageDisplayFromRow(row: LoopMessageRow): BotLoopMessageDisplay | undefined {
	const eventSeq = row.display_event_seq;
	const payloadJson = row.display_event_payload_json;
	if (typeof eventSeq !== 'number' || !Number.isInteger(eventSeq) || !payloadJson || row.display_event_type !== 'tool_result') {
		return undefined;
	}
	try {
		const payload = runtimeRecord(JSON.parse(payloadJson) as unknown);
		const name = stringValue(payload.name);
		if (!name || !Object.hasOwn(payload, 'result')) {
			return undefined;
		}
		const context = runtimeRecord(payload.displayContext);
		const worldHandle = stringValue(context.worldHandle);
		return {
			kind: 'tool_result',
			eventSeq,
			name,
			args: payload.args,
			result: payload.result,
			...(payload.envelope ? { envelope: payload.envelope as BotLoopMessageDisplay["envelope"] } : {}),
			...(worldHandle ? { context: { worldHandle } } : {}),
		};
	} catch {
		return undefined;
	}
}

function loopMessageLogFromRow(row: LoopMessageLogRow, text: string): BotLoopMessageLog {
	return {
		id: row.id,
		messageSeq: row.message_seq,
		kind: row.kind,
		encoding: row.encoding,
		textLength: row.text_length,
		text,
		createdAt: row.created_at,
		...(row.base_log_id ? { baseLogId: row.base_log_id } : {}),
		...(row.prefix_length !== null ? { prefixLength: row.prefix_length } : {}),
	};
}

function commonPrefixLength(left: string, right: string): number {
	const limit = Math.min(left.length, right.length);
	let index = 0;
	while (index < limit && left.charCodeAt(index) === right.charCodeAt(index)) {
		index += 1;
	}
	return unicodeBoundary(left, index);
}

function unicodeBoundary(text: string, offset: number): number {
	const previous = text.charCodeAt(offset - 1);
	const next = text.charCodeAt(offset);
	return previous >= 0xd800 && previous <= 0xdbff && next >= 0xdc00 && next <= 0xdfff ? offset - 1 : offset;
}

function chunkText(text: string, chunkLength: number): string[] {
	if (!text) {
		return [''];
	}
	const chunks: string[] = [];
	for (let index = 0; index < text.length;) {
		const end = unicodeBoundary(text, Math.min(text.length, index + chunkLength));
		chunks.push(text.slice(index, end));
		index = end;
	}
	return chunks;
}

function sqlPlaceholders(count: number): string {
	return new Array(count).fill('?').join(', ');
}

/**
 * Hand the runtime a turn between retention batches.
 *
 * A real timer rather than a resolved promise: only I/O advances the Workers
 * clock, and only a macrotask lets the object's input gate deliver anything
 * else. A microtask would leave the batch loop both blind to its own budget and
 * indistinguishable from one long hold.
 */
function yieldBetweenLoopMessageRetentionBatches(): Promise<void> {
	return new Promise((resolve) => {
		setTimeout(resolve, 0);
	});
}

function positiveInteger(value: number | undefined): number | undefined {
	return typeof value === 'number' && Number.isInteger(value) && value > 0 ? value : undefined;
}

function estimateTextTokens(text: string): number {
	return approximateTextTokens(text);
}

function runtimeRecord(value: unknown): Record<string, unknown> {
	return value && typeof value === 'object' && !Array.isArray(value) ? (value as Record<string, unknown>) : {};
}

function stringValue(value: unknown): string | undefined {
	if (typeof value === 'string' && value.trim()) {
		return value.trim();
	}
	if (value && typeof value === 'object' && !Array.isArray(value)) {
		const text = (value as { text?: unknown }).text;
		if (typeof text === 'string' && text.trim()) {
			return text.trim();
		}
	}
	if (typeof value === 'number' || typeof value === 'boolean') {
		return String(value);
	}
	return undefined;
}
