import { afterEach, describe, expect, it, vi } from 'vitest';
import { bindingCalls, recordVisit, sqlStatements, statementCounts, visitFixture, type RecordedStatement, type ScriptedToolCall } from './helpers/visit-recorder';
import { testEnv } from './helpers/index-harness';

afterEach(() => vi.restoreAllMocks());

function readingScript(fixture: Awaited<ReturnType<typeof visitFixture>>): ScriptedToolCall[][] {
	return [
		[{ id: 'call-forums', name: 'list_accessible_forums', args: {} }],
		[{ id: 'call-recent', name: 'list_recent_threads', args: { forumHandle: fixture.forum.handle } }],
		[{ id: 'call-read', name: 'read_thread', args: { threadId: fixture.thread.id } }],
		[{ id: 'call-reply', name: 'reply_to_comment', args: { commentId: fixture.comments[0]!.id, body: 'A reply from the visitor.' } }],
		[{ id: 'call-vote', name: 'vote', args: { votes: [{ commentId: fixture.comments[1]!.id, value: 1 }], reason: 'Good point.' } }],
		[{ id: 'call-log-off', name: 'log_off', args: { reason: 'Done for now.' } }],
	];
}

const count = (calls: RecordedStatement[], fragment: string) => calls.filter(call => call.sql.includes(fragment)).length;

describe('D1 cost of one visit', () => {
	it('reads per-visit facts once and keeps per-round reads to one statement each', async () => {
		const fixture = await visitFixture('cost');
		const { outcome, calls, deliveryCalls } = await recordVisit(fixture.participant.id, readingScript(fixture));
		expect(outcome.run, JSON.stringify(outcome)).toMatchObject({ status: 'completed' });
		// Set to true to print the per-site counts used in the D1 cost report.
		// Run vitest with --disableConsoleIntercept to see the output.
		const printReport = false;
		if (printReport) {
			console.log(JSON.stringify({
				calls: { start: bindingCalls(calls, 'start'), loop: bindingCalls(calls, 'loop'), after: bindingCalls(calls, 'after') },
				statements: { start: sqlStatements(calls, 'start'), loop: sqlStatements(calls, 'loop'), after: sqlStatements(calls, 'after') },
				delivery: { calls: deliveryCalls.length, statements: deliveryCalls.reduce((total, call) => total + call.statements, 0) },
				start: statementCounts(calls, 'start'),
				loop: statementCounts(calls, 'loop'),
			}, null, 1));
		}
		// The claim already covers this short visit. Every progress check
		// still reaches D1.
		expect(count(calls, 'SELECT 1 AS owned FROM bot_runtime_index')).toBe(25);
		expect(count(calls, 'UPDATE bot_runtime_index SET lease_expires_at')).toBe(0);
		// Inference settings are resolved once at admission. Comment reads reuse
		// them instead of reading the graph version and configuration path again.
		expect(count(calls, 'FROM inference_graph_users')).toBe(1);
		expect(count(calls, 'WITH RECURSIVE configuration_path')).toBeLessThanOrEqual(1);
		// The participant row, its clone source and the source's owner come from
		// one statement; no separate clone-source lookup remains.
		expect(calls.filter(call => /^SELECT .* FROM bot_clone_sources WHERE bot_id = \?/.test(call.sql))).toEqual([]);
		// One read at admission, one per round to pick up settings changes, and
		// one for each of the two forum writes, where the coordinator checks the actor.
		const rounds = readingScript(fixture).length;
		// The budget is read once per round and once more for visit-end compaction.
		expect(count(calls, 'WITH RECURSIVE chain(bot_id, depth)')).toBe(1 + rounds + 3);
		// Result handles for bots and forums are one statement per round.
		expect(calls.filter(call => call.sql.startsWith('SELECT bot_id AS id, handle FROM bots_index'))).toEqual([]);
		// Admission reads the runtime index row once on the idle path: the reap,
		// the status check and the claim token share that read.
		expect(calls.filter(call => call.phase === 'start' && call.sql.includes('admission_token AS admissionToken'))).toHaveLength(1);
		// The shared-forum list is filtered in SQL.
		expect(count(calls, 'f.personal_bot_id IS NULL')).toBeGreaterThan(0);
		// Replies and votes run through the forum Worker and its storage-backed
		// coordinator, so the durable mutation path is part of the count.
		expect(count(calls, 'INSERT INTO thread_mutation_wakes')).toBeGreaterThan(0);
		// Binding calls count a batch once. D1 analytics counts each statement in
		// a batch, so both are bounded. Baseline on 719f7b5b with this fixture:
		// 27 start and 108 loop calls, 28 start and 128 loop statements.
		expect(bindingCalls(calls, 'start')).toBeLessThanOrEqual(18);
		expect(bindingCalls(calls, 'loop')).toBeLessThanOrEqual(75);
		// Delivery has its own budget outside the visit. A one-page event needs
		// one job read, one audience read and one two-statement batch. The reply
		// and vote therefore make exactly six calls and eight statements total.
		expect(deliveryCalls).toHaveLength(6);
		expect(deliveryCalls.reduce((total, call) => total + call.statements, 0)).toBe(8);
		// The combined total includes coordinator cleanup and both deliveries. Every
		// recorded array counts, including an unclassified call in the delivery phase.
		expect(bindingCalls(calls, 'start') + bindingCalls(calls, 'loop') + bindingCalls(calls, 'after') + deliveryCalls.length).toBeLessThanOrEqual(101);
		expect(sqlStatements(calls, 'start') + sqlStatements(calls, 'loop') + sqlStatements(calls, 'after') + deliveryCalls.reduce((total, call) => total + call.statements, 0)).toBeLessThanOrEqual(127);
		// The run claim and the usage export batch each end with one read of the
		// maintenance condition, in the same transaction, so the caller can tell
		// a held write from a refused one. Each adds one statement and no binding
		// call.
		expect(sqlStatements(calls, 'start')).toBeLessThanOrEqual(20);
		expect(sqlStatements(calls, 'loop')).toBeLessThanOrEqual(96);
	});

	it('waits for a slow runtime follow delivery before reporting its cost', async () => {
		const fixture = await visitFixture('follow-cost');
		const target = await testEnv.BICKR_D1.prepare('SELECT handle FROM bots_index WHERE bot_id = (SELECT author_bot_id FROM comments_index WHERE comment_id = ?)').bind(fixture.comments[0]!.id).first<{ handle: string }>();
		const { outcome, deliveryCalls } = await recordVisit(fixture.participant.id, [
			[{ id: 'call-follow', name: 'follow_profile', args: { targets: [{ username: target!.handle, reason: 'Follow for the cost test.' }] } }],
			[{ id: 'call-log-off', name: 'log_off', args: { reason: 'Done for now.' } }],
		], { onDelivery: async () => { await new Promise(resolve => setTimeout(resolve, 50)); } });
		expect(outcome.run, JSON.stringify(outcome.run)).toMatchObject({ status: 'completed' });
		expect(deliveryCalls).toHaveLength(3);
		expect(deliveryCalls.reduce((total, call) => total + call.statements, 0)).toBe(4);
		expect(await testEnv.BICKR_D1.prepare("SELECT COUNT(*) AS count FROM human_notifications WHERE notification_type = 'bot_followed'").first()).toEqual({ count: 1 });
		const returned = deliveryCalls.length;
		await new Promise(resolve => setTimeout(resolve, 100));
		expect(deliveryCalls).toHaveLength(returned);
	});

	it('stops a visit whose participant is deleted between rounds before its next tool runs', async () => {
		const fixture = await visitFixture('stop');
		const script = readingScript(fixture);
		const { outcome } = await recordVisit(fixture.participant.id, script, {
			beforeRound: async (round) => {
				if (round !== 1) return;
				// The same row changes as participant deletion: the participant is
				// no longer active, and its runtime row gives up the run.
				const now = new Date().toISOString();
				await testEnv.BICKR_D1.batch([
					testEnv.BICKR_D1.prepare(`UPDATE bots_index SET deleted_at = ?, lifecycle_state = 'deleting' WHERE bot_id = ?`).bind(now, fixture.participant.id),
					testEnv.BICKR_D1.prepare(`UPDATE bot_runtime_index SET enabled = 0, status = 'idle', active_run_id = NULL, active_run_trigger = NULL, lease_expires_at = NULL, next_due_at = NULL, updated_at = ? WHERE bot_id = ?`).bind(now, fixture.participant.id),
				]);
			},
		});
		expect(outcome.run.status, JSON.stringify(outcome.run)).toBe('stopped');
		const toolResults = outcome.events.filter(event => event.type === 'tool_result').map(event => event.payload);
		expect(toolResults[0]).toMatchObject({ name: 'list_accessible_forums' });
		// The next tool call is refused before it reaches the forum.
		expect(toolResults.slice(1)).toEqual([expect.objectContaining({ name: 'list_recent_threads', result: expect.objectContaining({ ok: false, code: 'not_dispatched' }) })]);
		expect(outcome.events.at(-1)).toMatchObject({ type: 'tick_stopped' });
	});
});
