import { afterEach, describe, expect, it, vi } from 'vitest';
import { D1OverloadError } from '@bickr/shared/d1-errors';
import { botInferenceUsageRowsPerBatch } from '@bickr/shared/token-spend';
import { BotRuntime, runtimeSchema } from './bot-runtime';
import { createRuntimeTestStorage, type RuntimeTestStorage } from './sqlite-test-helper';

const bot = { id: 'bot', ownerUserId: 'owner', homeWorldId: 'world', homeWorldHandle: 'w' };
/** The result of the maintenance read at the end of each export batch. */
const maintenanceOff = { success: true, results: [{ open: 1 }] };

describe('provider usage export under overload', () => {
	let storage: RuntimeTestStorage;
	afterEach(() => storage.database.close());

	it('retries only the refused batch, keeps one export time, and moves the cursor per batch', async () => {
		storage = createRuntimeTestStorage();
		storage.database.exec(runtimeSchema);
		const created = new Date().toISOString();
		// Three D1 batches of usage rows.
		const rows = botInferenceUsageRowsPerBatch * 2 + 5;
		for (let index = 0; index < rows; index += 1) {
			storage.sql.exec(
				"INSERT INTO provider_usage (run_id, request_seq, requested_model, model, context_window_tokens, provider_base_url, prompt_tokens, completion_tokens, total_tokens, usage_json, created_at) VALUES ('run', ?, 'm', 'm', 1000, 'https://p', 1, 1, 2, '{}', ?)",
				index + 1, created,
			);
		}
		const batches: { firstSeq: unknown; size: number; exportedAt: unknown }[] = [];
		let refusals = 1;
		const statement = (values: unknown[] = []) => ({ bind: (...bound: unknown[]) => statement(bound), values });
		const db = {
			prepare: () => statement(),
			batch: async (statements: { values: unknown[] }[]) => {
				const firstSeq = statements[0]!.values[6];
				// The second batch meets one overload refusal before it is sent.
				if (firstSeq === botInferenceUsageRowsPerBatch + 1 && refusals > 0) {
					refusals -= 1;
					throw new D1OverloadError('queue_full', new Error('D1 DB is overloaded. Too many requests queued.'));
				}
				// The last statement reads the maintenance condition in the batch.
				const writes = statements.slice(0, -1);
				batches.push({ firstSeq, size: writes.length, exportedAt: writes[0]!.values[20] });
				return [...writes.map(() => ({ success: true, meta: {} })), maintenanceOff];
			},
		};
		const runtime = Object.assign(Object.create(BotRuntime.prototype), {
			state: { storage }, env: { BICKR_D1: db }, runtimeStorageClearedAt: null,
		}) as unknown as { exportRecentProviderUsage(bot: unknown, now: Date, signal: AbortSignal): Promise<void> };
		const now = new Date();
		await runtime.exportRecentProviderUsage(bot, now, new AbortController().signal);

		// Each batch is written once, the refused one after its retry.
		expect(batches.map(batch => [batch.firstSeq, batch.size])).toEqual([
			[1, botInferenceUsageRowsPerBatch], [botInferenceUsageRowsPerBatch + 1, botInferenceUsageRowsPerBatch], [botInferenceUsageRowsPerBatch * 2 + 1, 5],
		]);
		expect(new Set(batches.map(batch => batch.exportedAt))).toEqual(new Set([now.toISOString()]));
		const cursor = JSON.parse(storage.sql.exec<{ value_json: string }>("SELECT value_json FROM runtime_state WHERE key = 'central_provider_usage_export_cursor'").one().value_json);
		expect(cursor).toMatchObject({ lastExportedProviderUsageId: rows });
	});

	it('keeps the cursor of the committed batches when a later batch fails', async () => {
		storage = createRuntimeTestStorage();
		storage.database.exec(runtimeSchema);
		const created = new Date().toISOString();
		for (let index = 0; index < botInferenceUsageRowsPerBatch + 1; index += 1) {
			storage.sql.exec(
				"INSERT INTO provider_usage (run_id, request_seq, requested_model, model, context_window_tokens, provider_base_url, prompt_tokens, completion_tokens, total_tokens, usage_json, created_at) VALUES ('run', ?, 'm', 'm', 1000, 'https://p', 1, 1, 2, '{}', ?)",
				index + 1, created,
			);
		}
		let calls = 0;
		const statement = (values: unknown[] = []) => ({ bind: (...bound: unknown[]) => statement(bound), values });
		const db = {
			prepare: () => statement(),
			batch: async (statements: unknown[]) => {
				calls += 1;
				if (calls > 1) throw new Error('D1_ERROR: no such table: bot_inference_usage');
				return [...statements.slice(0, -1).map(() => ({ success: true, meta: {} })), maintenanceOff];
			},
		};
		const runtime = Object.assign(Object.create(BotRuntime.prototype), {
			state: { storage }, env: { BICKR_D1: db }, runtimeStorageClearedAt: null,
		}) as unknown as { exportRecentProviderUsage(bot: unknown, now: Date, signal: AbortSignal): Promise<void> };
		await expect(runtime.exportRecentProviderUsage(bot, new Date(), new AbortController().signal)).rejects.toThrow('no such table');
		const cursor = JSON.parse(storage.sql.exec<{ value_json: string }>("SELECT value_json FROM runtime_state WHERE key = 'central_provider_usage_export_cursor'").one().value_json);
		expect(cursor).toMatchObject({ lastExportedProviderUsageId: botInferenceUsageRowsPerBatch });
	});

	it('stops at a batch that maintenance holds and keeps its rows for a later export', async () => {
		storage = createRuntimeTestStorage();
		storage.database.exec(runtimeSchema);
		const created = new Date().toISOString();
		for (let index = 0; index < botInferenceUsageRowsPerBatch + 1; index += 1) {
			storage.sql.exec(
				"INSERT INTO provider_usage (run_id, request_seq, requested_model, model, context_window_tokens, provider_base_url, prompt_tokens, completion_tokens, total_tokens, usage_json, created_at) VALUES ('run', ?, 'm', 'm', 1000, 'https://p', 1, 1, 2, '{}', ?)",
				index + 1, created,
			);
		}
		let calls = 0;
		const statement = () => ({ bind: () => statement() });
		const db = {
			prepare: () => statement(),
			batch: async (statements: unknown[]) => {
				calls += 1;
				return [...statements.slice(0, -1).map(() => ({ success: true, meta: { changes: 0 } })), { success: true, results: [{ open: 0 }] }];
			},
		};
		const runtime = Object.assign(Object.create(BotRuntime.prototype), {
			state: { storage }, env: { BICKR_D1: db }, runtimeStorageClearedAt: null,
		}) as unknown as { exportRecentProviderUsage(bot: unknown, now: Date, signal: AbortSignal): Promise<void> };
		await runtime.exportRecentProviderUsage(bot, new Date(), new AbortController().signal);
		// One batch, held, and no cursor: a later export sends every row.
		expect(calls).toBe(1);
		expect(storage.sql.exec("SELECT value_json FROM runtime_state WHERE key = 'central_provider_usage_export_cursor'").toArray()).toEqual([]);
	});

	it('sends one batch when the page is exactly 50 rows', async () => {
		storage = createRuntimeTestStorage();
		storage.database.exec(runtimeSchema);
		const created = new Date().toISOString();
		for (let index = 0; index < botInferenceUsageRowsPerBatch; index += 1) {
			storage.sql.exec(
				"INSERT INTO provider_usage (run_id, request_seq, requested_model, model, context_window_tokens, provider_base_url, prompt_tokens, completion_tokens, total_tokens, usage_json, created_at) VALUES ('run', ?, 'm', 'm', 1000, 'https://p', 1, 1, 2, '{}', ?)",
				index + 1, created,
			);
		}
		const pages = watchUsagePages(storage);
		const batches: { firstSeq: unknown; size: number }[] = [];
		const statement = (values: unknown[] = []) => ({ bind: (...bound: unknown[]) => statement(bound), values });
		const db = {
			prepare: () => statement(),
			batch: async (statements: { values: unknown[] }[]) => {
				const writes = statements.slice(0, -1);
				batches.push({ firstSeq: writes[0]!.values[6], size: writes.length });
				return [...writes.map(() => ({ success: true, meta: {} })), maintenanceOff];
			},
		};
		const runtime = Object.assign(Object.create(BotRuntime.prototype), {
			state: { storage }, env: { BICKR_D1: db }, runtimeStorageClearedAt: null,
		}) as unknown as { exportRecentProviderUsage(bot: unknown, now: Date, signal: AbortSignal): Promise<void> };
		await runtime.exportRecentProviderUsage(bot, new Date(), new AbortController().signal);
		expect(batches).toEqual([{ firstSeq: 1, size: botInferenceUsageRowsPerBatch }]);
		expect(pages.every(page => page.limit === botInferenceUsageRowsPerBatch && !page.usedToArray)).toBe(true);
		expect(pages.length).toBeGreaterThan(0);
		const cursor = JSON.parse(storage.sql.exec<{ value_json: string }>("SELECT value_json FROM runtime_state WHERE key = 'central_provider_usage_export_cursor'").one().value_json);
		expect(cursor).toMatchObject({ lastExportedProviderUsageId: botInferenceUsageRowsPerBatch });
	});

	it('repairs pending names in pages of 50 and leaves the export cursor where it was', async () => {
		storage = createRuntimeTestStorage();
		storage.database.exec(runtimeSchema);
		const created = new Date().toISOString();
		const rows = botInferenceUsageRowsPerBatch + 1;
		for (let index = 0; index < rows; index += 1) {
			storage.sql.exec(
				"INSERT INTO provider_usage (run_id, request_seq, requested_model, model, context_window_tokens, provider_base_url, provider_name, prompt_tokens, completion_tokens, total_tokens, usage_json, central_name_pending, created_at) VALUES ('run', ?, 'm', 'm', 1000, 'https://p', 'named', 1, 1, 2, '{}', 1, ?)",
				index + 1, created,
			);
		}
		const exportedAt = '2026-12-01T00:00:00.000Z';
		storage.sql.exec(
			"INSERT INTO runtime_state (key, value_json) VALUES ('central_provider_usage_export_cursor', ?)",
			JSON.stringify({ lastExportedProviderUsageId: rows, exportedAt }),
		);
		const pages = watchUsagePages(storage);
		const batches: { firstSeq: unknown; size: number; providerName: unknown }[] = [];
		const statement = (values: unknown[] = []) => ({ bind: (...bound: unknown[]) => statement(bound), values });
		const db = {
			prepare: () => statement(),
			batch: async (statements: { values: unknown[] }[]) => {
				const writes = statements.slice(0, -1);
				batches.push({ firstSeq: writes[0]!.values[6], size: writes.length, providerName: writes[0]!.values[13] });
				return [...writes.map(() => ({ success: true, meta: {} })), maintenanceOff];
			},
		};
		const runtime = Object.assign(Object.create(BotRuntime.prototype), {
			state: { storage }, env: { BICKR_D1: db }, runtimeStorageClearedAt: null,
		}) as unknown as { exportRecentProviderUsage(bot: unknown, now: Date, signal: AbortSignal): Promise<void> };
		await runtime.exportRecentProviderUsage(bot, new Date(), new AbortController().signal);
		expect(batches).toEqual([
			{ firstSeq: 1, size: botInferenceUsageRowsPerBatch, providerName: 'named' },
			{ firstSeq: botInferenceUsageRowsPerBatch + 1, size: 1, providerName: 'named' },
		]);
		expect(pages.every(page => page.limit === botInferenceUsageRowsPerBatch && !page.usedToArray)).toBe(true);
		expect(storage.sql.exec<{ n: number }>('SELECT COUNT(*) AS n FROM provider_usage WHERE central_name_pending = 1').one().n).toBe(0);
		const cursor = JSON.parse(storage.sql.exec<{ value_json: string }>("SELECT value_json FROM runtime_state WHERE key = 'central_provider_usage_export_cursor'").one().value_json);
		expect(cursor).toEqual({ lastExportedProviderUsageId: rows, exportedAt });
	});
});

/** Records each paged provider-usage read and whether that cursor was materialized with toArray. */
function watchUsagePages(storage: RuntimeTestStorage): { limit: unknown; usedToArray: boolean }[] {
	const exec = storage.sql.exec.bind(storage.sql);
	const pages: { limit: unknown; usedToArray: boolean }[] = [];
	vi.spyOn(storage.sql, 'exec').mockImplementation(((query: string, ...bindings: unknown[]) => {
		const cursor = exec(query, ...bindings);
		if (query.includes('FROM provider_usage') && query.includes('LIMIT')) {
			const page = { limit: bindings.at(-1), usedToArray: false };
			pages.push(page);
			const writable = cursor as { toArray: () => unknown };
			const toArray = writable.toArray.bind(cursor);
			writable.toArray = () => {
				page.usedToArray = true;
				return toArray();
			};
		}
		return cursor;
	}) as typeof storage.sql.exec);
	return pages;
}
