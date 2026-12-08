import { beforeEach, describe, expect, it } from 'vitest';
import { recordRuntimeOwnerNotice, runtimeOwnerNoticeEventKey, softDeleteComment, type RuntimeNoticeParticipant, type RuntimeOwnerNotice } from '@bickr/shared/social';
import { kvKeys } from '@bickr/shared/storage';
import type { ThreadDocument } from '@bickr/shared/model';
import { clearKv, resetD1Schema } from './helpers/d1-schema';
import { deleteBot } from './helpers/coordinator-mutations';
import { duringMaintenance } from './helpers/maintenance';
import { authCookie, createBotForTest, createCommentForTest, createForumForTest, createThreadForTest, seedWorld, testEnv, userIdForHandle } from './helpers/index-harness';

const db = testEnv.BICKR_D1;
const kv = testEnv.BICKR_KV;
beforeEach(async () => { await resetD1Schema(db); await clearKv(kv); });

/**
 * A participant that replied during a Spotlight, the reply, and the saved
 * owner notice about it, as the runtime keeps it until D1 takes it.
 */
async function spotlightReply() {
	const cookie = await authCookie();
	await seedWorld(cookie);
	const ownerUserId = await userIdForHandle('octocat');
	const body = await createBotForTest(cookie, 'notice-replier');
	const author = await createBotForTest(cookie, 'notice-author');
	const forum = await createForumForTest(cookie, 'notice-forum');
	const created = await createThreadForTest(forum.id, author.id, 'A thread', 'The root.');
	const reply = await createCommentForTest(created.id, body.id, 'A spotlight reply.');
	const thread = (await kv.get<ThreadDocument>(kvKeys.thread(created.id), 'json'))!;
	const comment = thread.comments.find(entry => entry.id === reply.id)!;
	const spotlightId = 'spt_notice';
	await db.prepare(`INSERT INTO spotlight_deliveries (
			spotlight_id, user_id, bot_id, world_id, forum_id, thread_id,
			target_type, target_ids_json, focus_text, injected_text, status, error_message, created_at
		) VALUES (?, ?, ?, ?, ?, ?, 'thread', ?, NULL, 'Injected text', 'injected', NULL, ?)`)
		.bind(spotlightId, ownerUserId, body.id, body.homeWorldId, forum.id, thread.id, JSON.stringify([thread.id]), new Date().toISOString()).run();
	const participant: RuntimeNoticeParticipant = {
		id: body.id, ownerUserId, handle: body.handle, displayName: { text: body.displayName, lang: null },
		homeWorldId: body.homeWorldId, homeWorldHandle: body.homeWorldHandle,
	};
	const notice: RuntimeOwnerNotice = {
		kind: 'spotlight_reaction', participant, runId: 'run-1', spotlightId, resultKey: 'call-1',
		envelope: { kind: 'comment_created', thread, comment }, now: new Date().toISOString(),
	};
	return { ownerUserId, participant, thread, comment, notice };
}

async function replyNotices(commentId: string) {
	const rows = await db.prepare(`SELECT notification_id AS id FROM human_notifications WHERE event_key = ?`).bind(`comment_created:${commentId}`).all<{ id: string }>();
	return rows.results ?? [];
}

describe('owner notices check their sources in the insert', () => {
	it('does not restore a reply notice that deletion retracted after a lost acknowledgement', async () => {
		const { thread, comment, notice } = await spotlightReply();
		// D1 takes the notice, but the runtime never learns it, so it keeps the key.
		expect(await recordRuntimeOwnerNotice(db, notice)).toBe('settled');
		expect(await replyNotices(comment.id)).toHaveLength(1);
		await softDeleteComment(kv, db, thread, comment.id);
		expect(await replyNotices(comment.id)).toHaveLength(0);
		// The retry succeeds and inserts nothing, so the runtime retires the key.
		expect(await recordRuntimeOwnerNotice(db, notice)).toBe('settled');
		expect(await replyNotices(comment.id)).toHaveLength(0);
	});

	it('inserts nothing when the reply was deleted before the first attempt', async () => {
		const { thread, comment, notice } = await spotlightReply();
		await softDeleteComment(kv, db, thread, comment.id);
		await recordRuntimeOwnerNotice(db, notice);
		expect(await replyNotices(comment.id)).toHaveLength(0);
	});

	it('inserts no failure notice for a participant that deletion already tombstoned', async () => {
		const { ownerUserId, participant } = await spotlightReply();
		const failure: RuntimeOwnerNotice = { kind: 'runtime_failure', participant, runId: 'run-2', message: 'The provider failed.', now: new Date().toISOString() };
		const pause: RuntimeOwnerNotice = {
			kind: 'routing_pause', participant, runId: 'run-3', now: new Date().toISOString(),
			failure: { key: { requestedModel: 'model', only: ['pin'], step: 'allowed_providers' }, retry: { kind: 'owner' } },
		};
		await deleteBot(kv, db, participant.id, ownerUserId);
		await recordRuntimeOwnerNotice(db, failure);
		await recordRuntimeOwnerNotice(db, pause);
		const rows = await db.prepare(`SELECT event_key AS eventKey FROM human_notifications WHERE event_key IN (?, ?)`)
			.bind(runtimeOwnerNoticeEventKey(failure), runtimeOwnerNoticeEventKey(pause)).all();
		expect(rows.results).toEqual([]);
	});

	it('still inserts each notice once while its sources are live', async () => {
		const { ownerUserId, participant, comment, notice } = await spotlightReply();
		const failure: RuntimeOwnerNotice = { kind: 'runtime_failure', participant, runId: 'run-2', message: 'The provider failed.', now: new Date().toISOString() };
		for (let attempt = 0; attempt < 2; attempt++) {
			await recordRuntimeOwnerNotice(db, notice);
			await recordRuntimeOwnerNotice(db, failure);
		}
		expect(await replyNotices(comment.id)).toHaveLength(1);
		const failures = await db.prepare(`SELECT user_id AS userId FROM human_notifications WHERE event_key = ?`).bind(runtimeOwnerNoticeEventKey(failure)).all();
		expect(failures.results).toEqual([{ userId: ownerUserId }]);
	});
});

describe('owner notices check maintenance in the write', () => {
	it('holds each kind of notice while maintenance is on, and sends it once maintenance ends', async () => {
		const { ownerUserId, participant, comment, notice } = await spotlightReply();
		const failure: RuntimeOwnerNotice = { kind: 'runtime_failure', participant, runId: 'run-2', message: 'The provider failed.', now: new Date().toISOString() };
		const failures = async () => (await db.prepare(`SELECT user_id AS userId FROM human_notifications WHERE event_key = ?`).bind(runtimeOwnerNoticeEventKey(failure)).all()).results;
		await duringMaintenance(db, async () => {
			expect(await recordRuntimeOwnerNotice(db, notice)).toBe('held_by_maintenance');
			expect(await recordRuntimeOwnerNotice(db, failure)).toBe('held_by_maintenance');
		});
		expect(await replyNotices(comment.id)).toHaveLength(0);
		expect(await failures()).toEqual([]);
		expect(await recordRuntimeOwnerNotice(db, notice)).toBe('settled');
		expect(await recordRuntimeOwnerNotice(db, failure)).toBe('settled');
		expect(await replyNotices(comment.id)).toHaveLength(1);
		expect(await failures()).toEqual([{ userId: ownerUserId }]);
	});

	it('does not label an existing notice with the Spotlight while maintenance is on', async () => {
		const { ownerUserId, comment, notice } = await spotlightReply();
		// The forum fanout wrote the reply notice for the owner first, with no Spotlight label.
		await db.prepare(`INSERT INTO human_notifications (notification_id, user_id, world_id, event_key, notification_type, source_type, source_id,
				target_type, target_id, title, body, url_path, created_at)
			SELECT 'hn_fanout', ?, home_world_id, ?, 'comment_created', 'comment', ?, 'thread', 'thr', 'A reply', 'Body', '/x', ? FROM bots_index WHERE bot_id = ?`)
			.bind(ownerUserId, `comment_created:${comment.id}`, comment.id, new Date().toISOString(), notice.participant.id).run();
		const label = async () => (await db.prepare(`SELECT spotlight_id AS spotlightId FROM human_notifications WHERE event_key = ?`)
			.bind(`comment_created:${comment.id}`).first<{ spotlightId: string | null }>())?.spotlightId;
		expect(await duringMaintenance(db, () => recordRuntimeOwnerNotice(db, notice))).toBe('held_by_maintenance');
		expect(await label()).toBeNull();
		expect(await recordRuntimeOwnerNotice(db, notice)).toBe('settled');
		expect(await label()).toBe('spt_notice');
	});
});
