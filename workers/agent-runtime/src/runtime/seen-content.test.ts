/// <reference types="node" />
import { DatabaseSync, type SQLInputValue } from 'node:sqlite';
import { describe, expect, it } from 'vitest';
import { markBotSeenContent, SeenContentMaintenanceHeldError, type SeenContentItem } from '@bickr/shared/social';
import type { D1DatabaseLike, D1PreparedStatementLike } from '@bickr/shared/storage';

function database() {
	const sql = new DatabaseSync(':memory:');
	sql.exec(`CREATE TABLE bot_seen_content (bot_id TEXT, object_type TEXT, object_id TEXT, seen_via TEXT, first_seen_at TEXT, last_seen_at TEXT, source_id TEXT, PRIMARY KEY(bot_id, object_type, object_id))`);
	// The upsert tests maintenance in its own statement, so the table must exist.
	sql.exec(`CREATE TABLE maintenance_control (id INTEGER PRIMARY KEY, enabled INTEGER NOT NULL)`);
	sql.exec(`INSERT INTO maintenance_control (id, enabled) VALUES (1, 0)`);
	const calls: unknown[][] = [];
	const db: D1DatabaseLike = {
		batch: (statements) => Promise.all(statements.map((statement) => statement.run())),
		prepare(query) {
			let values: SQLInputValue[] = [];
			const statement: D1PreparedStatementLike = {
				bind(...input) { values = input as SQLInputValue[]; return statement; },
				async run() { calls.push(values); sql.prepare(query).run(...values); return { success: true }; },
				async first<T>() { return sql.prepare(query).get(...values) as T ?? null; },
				async all<T>() { return { success: true, results: sql.prepare(query).all(...values) as T[] }; },
			};
			return statement;
		},
	};
	return { sql, db, calls };
}
const items = (count: number): SeenContentItem[] => Array.from({ length: count }, (_, i) => ({ type: 'comment', id: `comment-${i}` }));

describe('set-oriented seen writes in real SQLite', () => {
	it('writes more than 14 items once and preserves first seen, source and dedupe semantics on upsert', async () => {
		const { sql, db, calls } = database();
		await markBotSeenContent(db, 'bot', [...items(40), ...items(20)], 'read', 'first', '2026-01-01');
		expect(calls).toHaveLength(1);
		expect(calls[0]).toHaveLength(6);
		expect(sql.prepare('SELECT count(*) AS count FROM bot_seen_content').get()).toMatchObject({ count: 40 });
		await markBotSeenContent(db, 'bot', items(20), 'reply', undefined, '2026-01-03T00:00:00.000Z');
		expect(sql.prepare("SELECT * FROM bot_seen_content WHERE object_id = 'comment-1'").get()).toMatchObject({ first_seen_at: '2026-01-01', last_seen_at: '2026-01-03T00:00:00.000Z', seen_via: 'reply', source_id: null });
		expect(sql.prepare("SELECT * FROM bot_seen_content WHERE object_id = 'comment-30'").get()).toMatchObject({ last_seen_at: '2026-01-01', source_id: 'first' });
		sql.close();
	});
	it('does no work for empty input and splits at the row bound without dropping rows', async () => {
		const { sql, db, calls } = database();
		await markBotSeenContent(db, 'bot', [], 'read');
		expect(calls).toHaveLength(0);
		await markBotSeenContent(db, 'bot', items(1001), 'read');
		expect(calls).toHaveLength(2);
		expect(sql.prepare('SELECT count(*) AS count FROM bot_seen_content').get()).toMatchObject({ count: 1001 });
		sql.close();
	});
	it('bounds encoded bytes including Unicode and rejects an oversized single item', async () => {
		const { sql, db, calls } = database();
		await markBotSeenContent(db, 'bot', items(30).map((item) => ({ ...item, id: item.id + '🦊'.repeat(3000) })), 'read');
		expect(calls.length).toBeGreaterThan(1);
		for (const call of calls) expect(new TextEncoder().encode(String(call[4])).length).toBeLessThanOrEqual(256 * 1024);
		await expect(markBotSeenContent(db, 'bot', [{ type: 'comment', id: 'x'.repeat(256 * 1024) }], 'read')).rejects.toBeInstanceOf(RangeError);
		sql.close();
	});
});

it('keeps the newest row when a timed-out older write finishes late', async () => {
 const { sql, db } = database();
 await markBotSeenContent(db, 'bot', items(1), 'reply', 'newer', '2026-01-02T00:00:00.000Z');
 await markBotSeenContent(db, 'bot', items(1), 'read', 'older', '2026-01-01T00:00:00.000Z');
 expect(sql.prepare('SELECT * FROM bot_seen_content').get()).toMatchObject({ last_seen_at: '2026-01-02T00:00:00.000Z', seen_via: 'reply', source_id: 'newer' });
 await markBotSeenContent(db, 'bot', items(1), 'read', 'much-older', '2025-12-01T00:00:00.000Z');
 expect(sql.prepare('SELECT * FROM bot_seen_content').get()).toMatchObject({ last_seen_at: '2026-01-02T00:00:00.000Z', source_id: 'newer' });
 sql.close();
});

it('reports a maintenance-held seen write when settlement requires confirmation', async () => {
	const { sql, db } = database();
	// This fixture models the D1 batch response for the write and gate query.
	const transactionalDb: D1DatabaseLike = { ...db, batch: async statements => {
		const written = await statements[0]!.run();
		const gate = await statements[1]!.all();
		return [written, gate];
	} };
	sql.exec('UPDATE maintenance_control SET enabled = 1 WHERE id = 1');
	await expect(markBotSeenContent(transactionalDb, 'bot', items(1), 'notification', 'run', '2026-01-01', undefined, true)).rejects.toBeInstanceOf(SeenContentMaintenanceHeldError);
	expect(sql.prepare('SELECT count(*) AS count FROM bot_seen_content').get()).toMatchObject({ count: 0 });
	sql.exec('UPDATE maintenance_control SET enabled = 0 WHERE id = 1');
	await markBotSeenContent(transactionalDb, 'bot', items(1), 'notification', 'run', '2026-01-01', undefined, true);
	expect(sql.prepare('SELECT count(*) AS count FROM bot_seen_content').get()).toMatchObject({ count: 1 });
	sql.close();
});

it('leaves a row seen again within the refresh interval unwritten and refreshes it after', async () => {
 const { sql, db } = database();
 await markBotSeenContent(db, 'bot', items(1), 'read', 'first', '2026-01-01T00:00:00.000Z');
 const changes = () => (sql.prepare('SELECT total_changes() AS changes').get() as { changes: number }).changes;
 const before = changes();
 await markBotSeenContent(db, 'bot', items(1), 'reply', 'again', '2026-01-01T23:59:59.000Z');
 expect(changes()).toBe(before);
 expect(sql.prepare('SELECT * FROM bot_seen_content').get()).toMatchObject({ last_seen_at: '2026-01-01T00:00:00.000Z', source_id: 'first' });
 await markBotSeenContent(db, 'bot', items(1), 'reply', 'later', '2026-01-02T00:00:01.000Z');
 expect(sql.prepare('SELECT * FROM bot_seen_content').get()).toMatchObject({ first_seen_at: '2026-01-01T00:00:00.000Z', last_seen_at: '2026-01-02T00:00:01.000Z', seen_via: 'reply', source_id: 'later' });
 sql.close();
});

it('delivers an old Spotlight without changing its historical clipped-root seen row', async () => {
	const { sql, db, calls } = database();
	const { BotRuntime, parseSpotlightSyntheticContext, spotlightSyntheticToolChains } = await import('./bot-runtime');
	const { botText } = await import('../localization');
	const { ResultContextScope } = await import('./result-context-scope');
	const { toolResultViewForMessage } = await import('./result-messages');
	const { renderToolResultView } = await import('./tool-result-views');
	const { testViewRenderContext } = await import('./result-render-context.test-support');
	const botId = 'bot_reader';
	const root = 'cmt_0';
	const original = [{ type: 'comment' as const, id: root }];
	await markBotSeenContent(db, botId, original, 'spotlight', 'spt_old', '2026-01-01');
	const row = sql.prepare('SELECT * FROM bot_seen_content').get();
	const context = parseSpotlightSyntheticContext(JSON.stringify({
		kind: 'spotlight_context', targetType: 'comments', world: { id: 'wld_world', handle: 'world' },
		forum: { id: 'frm_forum', handle: 'forum' }, threads: [{ id: 'thr_thread', rootCommentId: root }],
		content: Array.from({ length: 202 }, (_, index) => ({
			type: 'comment', id: `cmt_${index}`, threadId: 'thr_thread',
			parentCommentId: index ? `cmt_${index - 1}` : undefined,
			authorBotId: index ? botId : 'bot_original', authorHandle: index ? 'reader' : 'original',
			authorDisplayName: index ? 'Reader' : 'Original', body: index ? `Body ${index}.` : 'Clipped opening post.',
			createdAt: '2026-01-01T00:00:00Z', focused: index === 201,
		})),
	}))!;
	const [read] = spotlightSyntheticToolChains(context);
	expect(read?.content.some(item => item.id === root)).toBe(false);
	const rendered: string[] = [];
	const text = botText('en');
	const runtime = Object.assign(Object.create(BotRuntime.prototype), {
		env: { BICKR_D1: db },
		readCommentTreeTokenBudget: async () => 100_000,
		viewProfilesForUsernames: () => { throw new Error('Clipped author went to profile lookup'); },
	});
	await runtime.appendSpotlightSyntheticContext({ id: botId, handle: 'reader', createdAt: '2026-01-01T00:00:00Z', text },
		'run-old', [context], new Set(), new ResultContextScope(), (group: import('../types').LoopMessageGroupEntry[]) => {
			for (const { message } of group) {
				const view = toolResultViewForMessage(message);
				if (view) rendered.push(renderToolResultView(view, testViewRenderContext(view, text)));
			}
		});
	expect(rendered.join('\n')).not.toContain('Clipped opening post.');
	expect(rendered.join('\n')).toContain('Some earlier comments above this are not available.');
	expect(sql.prepare('SELECT * FROM bot_seen_content').get()).toEqual(row);
	expect(calls).toHaveLength(1);
	sql.close();
});
