import { describe, expect, it } from 'vitest';
import { extractCanonicalEntityReferences } from '@bickr/shared/mentions';
import { deleteBot, updateBot } from './helpers/coordinator-mutations';
import { authCookie, createBotForTest, createForumForTest, seedWorld, testEnv, userIdForHandle } from './helpers/index-harness';
import { noteLinkViews, noteReferences, resolveNoteLinks } from '../workers/agent-runtime/src/runtime/notes';
import type { D1DatabaseLike } from '@bickr/shared/storage';

/** Counts the statements that reach D1 through this binding. */
function countingD1(): { db: D1DatabaseLike; statements: () => number } {
	let statements = 0;
	const db: D1DatabaseLike = {
		prepare: (query) => { statements++; return testEnv.BICKR_D1.prepare(query); },
		batch: (list) => testEnv.BICKR_D1.batch(list as D1PreparedStatement[]),
	};
	return { db, statements: () => statements };
}

describe('note links in the live D1 schema', () => {
	it('keeps stable entity IDs across rename, deletion, and handle reuse', async () => {
		const cookie = await authCookie();
		await seedWorld(cookie);
		const ownerId = await userIdForHandle('octocat');
		const original = await createBotForTest(cookie, 'alice');
		const forum = await createForumForTest(cookie, 'field');
		const worldId = original.homeWorldId;
		// Participants and forums resolve in one statement, and so do their views.
		const counted = countingD1();
		const resolved = await resolveNoteLinks(counted.db, worldId, noteReferences('Met u/alice in f/field', 'A plain memory.'));
		expect(counted.statements()).toBe(1);
		expect(resolved).toEqual({
			links: expect.arrayContaining([
				{ kind: 'participant', entityId: original.id, handle: 'alice' },
				{ kind: 'forum', entityId: forum.id, handle: 'field' },
			]),
			unknown: [],
		});

		await updateBot(testEnv.BICKR_KV, testEnv.BICKR_D1, original.id, ownerId, { handle: 'renamed' });
		await testEnv.BICKR_D1.prepare('UPDATE forums_index SET handle = ? WHERE forum_id = ?').bind('new-field', forum.id).run();
		expect(await noteLinkViews(counted.db, worldId, resolved.links)).toEqual(expect.arrayContaining([
			{ kind: 'participant', entityId: original.id, handle: 'renamed', deleted: false },
			{ kind: 'forum', entityId: forum.id, handle: 'new-field', deleted: false },
		]));
		expect(counted.statements()).toBe(2);

		await deleteBot(testEnv.BICKR_KV, testEnv.BICKR_D1, original.id, ownerId);
		const replacement = await createBotForTest(cookie, 'alice');
		expect(replacement.id).not.toBe(original.id);
		const oldView = await noteLinkViews(testEnv.BICKR_D1, worldId, resolved.links);
		expect(oldView.find((link) => link.entityId === original.id)).toMatchObject({ deleted: true });
		const current = await resolveNoteLinks(testEnv.BICKR_D1, worldId, extractCanonicalEntityReferences('u/alice f/missing'));
		expect(current.links).toEqual([{ kind: 'participant', entityId: replacement.id, handle: 'alice' }]);
		expect(current.unknown).toEqual(['f/missing']);
	});
});
