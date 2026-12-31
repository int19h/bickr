import { readEventRow, readEventJson, writeStoredJson } from './stored-json';
import { approximateTextTokens } from '@bickr/shared/text-token-estimate';
import {
	isPanelLifecycleEventType,
	panelLifecycleEventTypes,
	type BotRuntimeEvent,
	type BotRuntimeEventType,
	type PanelLifecycleEvent,
} from '@bickr/shared/model';
import { dayMs, runtimeEventRetentionDays } from '../constants';
import type { RuntimeRow } from '../types';

export type RuntimeEventsStorage = Pick<DurableObjectStorage, 'sql' | 'transactionSync'>;

const panelEventWindow = 240;

type PanelEventKeyRow = {
	seq: number;
	type: string;
	run_id: string | null;
	created_at: string | null;
};

export class RuntimeEventsStore {
	private readonly storage: RuntimeEventsStorage;
	private readonly broadcast: (event: BotRuntimeEvent) => void;

	constructor(
		storage: RuntimeEventsStorage,
		broadcast: (event: BotRuntimeEvent) => void = () => {},
	) {
		this.storage = storage;
		this.broadcast = broadcast;
	}

	appendEvent(runId: string, type: BotRuntimeEventType, payload: unknown): BotRuntimeEvent {
		const event = this.appendEventWithoutBroadcast(runId, type, payload);
		this.broadcast(event);
		return event;
	}

	appendEventWithoutBroadcast(runId: string, type: BotRuntimeEventType, payload: unknown): BotRuntimeEvent {
		const now = new Date().toISOString();
		const payloadJson = JSON.stringify(payload);
		const tokenEstimate = estimateTextTokens(payloadJson);
		writeStoredJson(this.storage, payloadJson, eventSummary(payload), stored => {
			this.storage.sql.exec(
				`INSERT INTO events (run_id, type, payload_json, token_estimate, compacted_by, created_at)
				 VALUES (?, ?, ?, ?, NULL, ?)`,
				runId,
				type,
				stored,
				tokenEstimate,
				now,
			);
		});
		const row = this.storage.sql.exec<{ seq: number }>(`SELECT last_insert_rowid() AS seq`).one();
		const event: BotRuntimeEvent = {
			seq: row.seq,
			runId,
			type,
			payload,
			tokenEstimate,
			createdAt: now,
		};
		return event;
	}

	replaceEventPayload(event: BotRuntimeEvent, payload: unknown): BotRuntimeEvent {
		const updated = this.replaceEventPayloadWithoutBroadcast(event, payload);
		this.broadcast(updated);
		return updated;
	}

	replaceEventPayloadWithoutBroadcast(event: BotRuntimeEvent, payload: unknown): BotRuntimeEvent {
		const payloadJson = JSON.stringify(payload);
		const tokenEstimate = estimateTextTokens(payloadJson);
		writeStoredJson(this.storage, payloadJson, eventSummary(payload), stored => {
			this.storage.sql.exec(
				`UPDATE events
				 SET payload_json = ?, token_estimate = ?
				 WHERE seq = ?`,
				stored,
				tokenEstimate,
				event.seq,
			);
		});
		const updated = { ...event, payload, tokenEstimate };
		return updated;
	}

	/**
	 * Newest 240 non-delta keys, then the tick lifecycle rows inside that window.
	 * No payload column: a tool result must not be parsed to paint the panel.
	 * `through` is the newest key examined, including rows the panel does not show.
	 * A missing cursor is the first load. Zero is a real cursor and still uses `seq > 0`.
	 */
	logEvents(afterSeq: number | undefined): { through: number; events: PanelLifecycleEvent[] } {
		const lifecycle = panelLifecycleEventTypes.map((type) => `'${type}'`).join(', ');
		const projection = `seq, type,
			CASE WHEN type IN (${lifecycle}) THEN run_id END AS run_id,
			CASE WHEN type IN (${lifecycle}) THEN created_at END AS created_at`;
		const newestFirst = afterSeq === undefined
			? this.storage.sql.exec<PanelEventKeyRow>(
				`SELECT ${projection}
				 FROM events
				 WHERE type != 'provider_delta'
				 ORDER BY seq DESC
				 LIMIT ${panelEventWindow}`,
			).toArray()
			: this.storage.sql.exec<PanelEventKeyRow>(
				`SELECT ${projection}
				 FROM events
				 WHERE seq > ?
				   AND type != 'provider_delta'
				 ORDER BY seq DESC
				 LIMIT ${panelEventWindow}`,
				afterSeq,
			).toArray();
		const newest = newestFirst[0]?.seq ?? 0;
		const through = Math.max(afterSeq ?? 0, newest);
		const events: PanelLifecycleEvent[] = [];
		for (let index = newestFirst.length - 1; index >= 0; index -= 1) {
			const row = newestFirst[index]!;
			if (!isPanelLifecycleEventType(row.type) || row.run_id === null || row.created_at === null) continue;
			events.push({ seq: row.seq, runId: row.run_id, createdAt: row.created_at, type: row.type });
		}
		return { through, events };
	}

	eventsAfter(afterSeq: number, initialLimit?: number): BotRuntimeEvent[] {
		const limit = positiveInteger(initialLimit) ?? 240;
		const rows =
			afterSeq > 0
				? this.storage.sql
						.exec<RuntimeRow>(
							`SELECT seq, run_id, type, payload_json, token_estimate, compacted_by, created_at
							 FROM events
							 WHERE seq > ?
							   AND type != 'provider_delta'
							 ORDER BY seq ASC
							 LIMIT 2000`,
							afterSeq,
						)
						.toArray()
				: this.storage.sql
						.exec<RuntimeRow>(
							`SELECT seq, run_id, type, payload_json, token_estimate, compacted_by, created_at
							 FROM (
								SELECT seq, run_id, type, payload_json, token_estimate, compacted_by, created_at
								FROM events
								WHERE type != 'provider_delta'
								ORDER BY seq DESC
								LIMIT ?
							 )
							 ORDER BY seq ASC`,
							limit,
						)
						.toArray();
		return rows.map(row => eventFromRow(readEventRow(this.storage.sql, row)));
	}

	latestCompactionSummary(summaryFromPayload: (payload: unknown) => string): string {
		const rows = this.storage.sql
			.exec<{ payload_json: string }>(
				`SELECT payload_json
				 FROM events
				 WHERE type = 'compaction'
				 ORDER BY seq DESC`,
			)
			.toArray();
		for (const row of rows) {
			const summary = summaryFromPayload(JSON.parse(readEventJson(this.storage.sql, row.payload_json)) as unknown);
			if (summary) {
				return summary;
			}
		}
		return '';
	}

	markPendingCompactionEventsFailed(runId: string, error: string): void {
		for (const event of this.pendingCompactionEvents(runId)) {
			this.replaceEventPayload(event, { ...runtimeRecord(event.payload), status: 'failed', error });
		}
	}

	pendingCompactionEvents(runId: string): BotRuntimeEvent[] {
		const rows = this.storage.sql
			.exec<RuntimeRow>(
				`SELECT seq, run_id, type, payload_json, token_estimate, compacted_by, created_at
				 FROM events
				 WHERE run_id = ?
				   AND type = 'compaction'
				 ORDER BY seq ASC`,
				runId,
			)
			.toArray();
		const events: BotRuntimeEvent[] = [];
		for (const row of rows) {
			readEventRow(this.storage.sql, row);
			let payload: Record<string, unknown>;
			try {
				payload = runtimeRecord(JSON.parse(row.payload_json) as unknown);
			} catch {
				continue;
			}
			if (payload.status !== 'pending') {
				continue;
			}
			events.push({ ...eventFromRow(row), payload });
		}
		return events;
	}

	pruneEventsAfterTick(activeRunId: string, lastLogOffSeq: number, now = new Date()): number {
		const eventCutoff = new Date(now.getTime() - runtimeEventRetentionDays * dayMs).toISOString();
		this.storage.sql.exec(
			`DELETE FROM events
			 WHERE created_at < ?
			   AND run_id != ?
			   AND seq < ?`,
			eventCutoff,
			activeRunId,
			lastLogOffSeq,
		);
		return this.storage.sql.exec<{ count: number }>(`SELECT changes() AS count`).one().count;
	}
}

export function eventFromRow(row: RuntimeRow): BotRuntimeEvent {
	return {
		seq: row.seq,
		runId: row.run_id,
		type: row.type,
		payload: JSON.parse(row.payload_json) as unknown,
		tokenEstimate: row.token_estimate,
		createdAt: row.created_at,
		...(row.compacted_by ? { compactedBy: row.compacted_by } : {}),
	};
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

// Keep the fields selected directly by SQL available without reading chunks.
function eventSummary(payload: unknown) {
	const { name, inferenceAttribution } = runtimeRecord(payload);
	return { name: typeof name === 'string' ? name : undefined, inferenceAttribution };
}
