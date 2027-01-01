import { describe, expect, it, vi } from 'vitest';
import { RuntimeMessageStore } from '../workers/agent-runtime/src/runtime/message-store';
import { testResultContext } from '../workers/agent-runtime/src/runtime/result-render-context.test-support';
import { withRuntimeSqliteForTest } from './helpers/index-harness';

describe('BotRuntime history index row costs', () => {
	it('reads one row to append after the largest position, even when that row is deleted', async () => {
		await withRuntimeSqliteForTest(async ({ storage }) => {
			const { sql } = storage;
			sql.exec(`WITH RECURSIVE history(n) AS (VALUES (1) UNION ALL SELECT n + 1 FROM history WHERE n < 256)
				INSERT INTO loop_messages (position, run_id, role, message_json, origin, token_estimate, deleted_at, created_at)
				SELECT CASE n WHEN 1 THEN 1000 ELSE n END, 'run', 'user', '{}', 'input', 1,
					CASE n WHEN 1 THEN '2026-08-16' END, '2026-08-16'
				FROM history`);
			const store = new RuntimeMessageStore(storage);
			using exec = vi.spyOn(sql, 'exec');

			const message = store.appendLoopMessage(testResultContext, 'run', { role: 'user', content: 'New message' }, 'input');

			expect(message.position).toBe(1001);
			expect(exec.mock.results.flatMap(({ value }, i) =>
				exec.mock.calls[i]![0].includes('MAX(position)') ? [value.rowsRead] : [],
			)).toEqual([1]);
		});
	});

	it.each([0, 3])('reads in proportion to the %i direct log children', async (children) => {
		await withRuntimeSqliteForTest(async ({ storage }) => {
			const { sql } = storage;
			// Many unrelated logs also have a base, so a scan of just the partial index would still be expensive.
			sql.exec(`WITH RECURSIVE logs(id) AS (VALUES (1) UNION ALL SELECT id + 1 FROM logs WHERE id < 256)
				INSERT INTO loop_message_logs (id, message_seq, kind, encoding, base_log_id, text_length, chunk_count, created_at)
				SELECT id, id, 'message', CASE WHEN id <= 2 THEN 'full' ELSE 'append' END,
					CASE WHEN id <= 2 THEN NULL WHEN id <= ? THEN 1 ELSE 2 END,
					CASE WHEN id <= 2 THEN 4 ELSE 5 END, 1, '2026-08-16'
				FROM logs`, children + 2);
			sql.exec(`INSERT INTO loop_message_log_chunks (log_id, chunk_index, text)
				SELECT id, 0, CASE WHEN id <= 2 THEN 'base' ELSE '!' END FROM loop_message_logs`);
			const store = new RuntimeMessageStore(storage);
			using exec = vi.spyOn(sql, 'exec');

			storage.transactionSync(() => store.removeLog(1));

			const dependencyReads = exec.mock.results.flatMap(({ value }, i) =>
				exec.mock.calls[i]![0].includes('WHERE base_log_id = ?') ? [value.rowsRead] : [],
			);
			// A range scan can read one extra row to find the end of the matching keys.
			expect(dependencyReads).toHaveLength(1);
			expect(dependencyReads[0]).toBeLessThanOrEqual(children + 1);
			// Each materialization reads the child, the base, and their single chunks,
			// then updates the child and replaces its chunk.
			const totalReads = exec.mock.results.reduce((total, { value }) => total + value.rowsRead, 0);
			expect(totalReads).toBeLessThanOrEqual(4 + 10 * children);
			for (let id = 3; id <= children + 2; id++) {
				expect(store.reconstructLoopMessageLogText(id)).toBe('base!');
			}
			expect(sql.exec('SELECT id FROM loop_message_logs WHERE id = 1').toArray()).toEqual([]);
		});
	});
});
