import { loopMessageLogChunkLength, runtimeStoredJsonInlineByteLimit } from '../constants';
import type { RuntimeStorage } from './message-store';

// Chunks belong to one parent value. Physical deletion or replacement removes
// them in the parent's transaction, including bulk retention and history reset.
export const storedJsonSchema = `
CREATE TABLE IF NOT EXISTS runtime_json_chunks (
	value_id TEXT NOT NULL, ordinal INTEGER NOT NULL, text TEXT NOT NULL,
	PRIMARY KEY (value_id, ordinal)
);`;

// Only the storage writer constructs this top-level prefix. All provider
// fields sit inside a typed message, event, journal or session outcome.
const prefix = '{"runtimeChunks":"';

export function initializeStoredJson(sql: SqlStorage): void {
	for (const [table, column] of [
		['loop_messages', 'message_json'], ['loop_messages', 'tool_result_view_json'],
		['events', 'payload_json'],
		['runtime_state', 'value_json'], ['compaction_sessions', 'outcome_json'],
	] as const) {
		// json_set on a pending tool changes its stage but keeps the same body.
		for (const action of ['DELETE', 'UPDATE']) {
			const update = action === 'UPDATE';
			sql.exec(`CREATE TRIGGER IF NOT EXISTS release_${table}_${column}_chunks_${action}
				AFTER ${update ? 'UPDATE OF ' + column : 'DELETE'} ON ${table}
				WHEN OLD.${column} GLOB '${prefix}*'
				${update ? `AND json_extract(OLD.${column}, '$.runtimeChunks') IS NOT json_extract(NEW.${column}, '$.runtimeChunks')` : ''}
				BEGIN
					DELETE FROM runtime_json_chunks WHERE value_id = json_extract(OLD.${column}, '$.runtimeChunks');
				END`);
		}
	}
}

export function fitsInline(text: string, byteLimit: number): boolean {
	return text.length * 3 <= byteLimit ||
		(text.length <= byteLimit && new TextEncoder().encode(text).length <= byteLimit);
}

// Write the parent last so callers can still obtain its last_insert_rowid().
// SQL predicates need a few fields even when the full record lives in chunks.
export function writeStoredJson(
	storage: RuntimeStorage, text: string, summary: object, write: (stored: string) => void,
): void {
	if (fitsInline(text, runtimeStoredJsonInlineByteLimit)) return write(text);
	storage.transactionSync(() => {
		const runtimeChunks = crypto.randomUUID();
		let count = 0;
		for (let start = 0; start < text.length;) {
			const end = unicodeBoundary(text, Math.min(text.length, start + loopMessageLogChunkLength));
			storage.sql.exec('INSERT INTO runtime_json_chunks VALUES (?, ?, ?)', runtimeChunks, count++, text.slice(start, end));
			start = end;
		}
		write(JSON.stringify({ runtimeChunks, count, ...summary }));
		if (!storage.sql.exec<{ n: number }>('SELECT changes() AS n').one().n) throw new Error('Missing parent for stored JSON.');
	});
}

export function readStoredJson(sql: SqlStorage, stored: string): string {
	if (!stored.startsWith(prefix)) return stored;
	const { runtimeChunks, count } = JSON.parse(stored) as { runtimeChunks: string; count: number };
	const pieces: string[] = [];
	for (const row of sql.exec<{ text: string }>(
		'SELECT text FROM runtime_json_chunks WHERE value_id = ? ORDER BY ordinal LIMIT ?', runtimeChunks, count,
	)) pieces.push(row.text);
	if (pieces.length !== count) throw new Error('Incomplete stored JSON.');
	return pieces.join('');
}

// A retry can change attribution with json_set after the event was stored.
export function readEventJson(sql: SqlStorage, stored: string): string {
	const body = readStoredJson(sql, stored);
	if (body === stored) return body;
	const header = JSON.parse(stored);
	if (header.inferenceAttribution === undefined) return body;
	const payload = JSON.parse(body);
	payload.inferenceAttribution = header.inferenceAttribution;
	return JSON.stringify(payload);
}

export function readMessageRow<T extends {
	message_json: string; tool_result_view_json?: string | null; display_event_payload_json?: string | null;
}>(sql: SqlStorage, row: T): T {
	row.message_json = readStoredJson(sql, row.message_json);
	if (row.tool_result_view_json) row.tool_result_view_json = readStoredJson(sql, row.tool_result_view_json);
	if (row.display_event_payload_json) row.display_event_payload_json = readEventJson(sql, row.display_event_payload_json);
	return row;
}

export function readEventRow<T extends { payload_json: string }>(sql: SqlStorage, row: T): T {
	row.payload_json = readEventJson(sql, row.payload_json);
	return row;
}

export function unicodeBoundary(text: string, offset: number): number {
	const previous = text.charCodeAt(offset - 1);
	const next = text.charCodeAt(offset);
	return previous >= 0xd800 && previous <= 0xdbff && next >= 0xdc00 && next <= 0xdfff ? offset - 1 : offset;
}
