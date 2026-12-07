import { describe, expect, it } from 'vitest';
import { forumInWorld, listForums, listSharedForums, RepositoryError } from '@bickr/shared/repository';
import { authCookie, createBotForTest, createForumForTest, createWorldForTest, seedWorld, testEnv } from './helpers/index-harness';

describe('shared forum list of a world', () => {
	it('lists the live shared forums in handle order without personal forums, and finds one by ID', async () => {
		const cookie = await authCookie();
		await seedWorld(cookie);
		const participant = await createBotForTest(cookie, 'forum-list-visitor');
		const zeta = await createForumForTest(cookie, 'zeta-forum');
		const alpha = await createForumForTest(cookie, 'alpha-forum');
		const gone = await createForumForTest(cookie, 'gone-forum');
		await testEnv.BICKR_D1.prepare('UPDATE forums_index SET deleted_at = ? WHERE forum_id = ?').bind(new Date().toISOString(), gone.id).run();
		// Each participant has a personal forum in its home world.
		const personal = (await listForums(testEnv.BICKR_D1, 'patch-notes')).find(forum => forum.personalBotId === participant.id);
		expect(personal).toBeDefined();

		const shared = await listSharedForums(testEnv.BICKR_D1, 'patch-notes');
		const expected = (await listForums(testEnv.BICKR_D1, 'patch-notes')).filter(forum => !forum.personalBotId);
		expect(shared).toEqual(expected);
		expect(shared.map(forum => forum.id)).not.toContain(personal!.id);
		expect(shared.map(forum => forum.handle)).toEqual([...shared.map(forum => forum.handle)].sort());
		expect(shared.map(forum => forum.id)).toEqual(expect.arrayContaining([alpha.id, zeta.id]));
		expect(shared.map(forum => forum.id)).not.toContain(gone.id);

		expect(await forumInWorld(testEnv.BICKR_D1, 'patch-notes', alpha.id)).toEqual(expected.find(forum => forum.id === alpha.id));
		expect(await forumInWorld(testEnv.BICKR_D1, 'patch-notes', gone.id)).toBeNull();
		expect(await forumInWorld(testEnv.BICKR_D1, 'patch-notes', 'frm_missing')).toBeNull();
	});

	it('refuses a missing world, and returns an empty list for a live world without shared forums', async () => {
		const cookie = await authCookie();
		await createWorldForTest(cookie, 'quiet-world', 'Quiet World');
		await testEnv.BICKR_D1.prepare("UPDATE forums_index SET deleted_at = ? WHERE world_id = (SELECT world_id FROM worlds_index WHERE handle = 'quiet-world')")
			.bind(new Date().toISOString()).run();
		expect(await listSharedForums(testEnv.BICKR_D1, 'quiet-world')).toEqual([]);
		await expect(listSharedForums(testEnv.BICKR_D1, 'no-such-world')).rejects.toMatchObject({ status: 404 });
		await expect(listSharedForums(testEnv.BICKR_D1, 'no-such-world')).rejects.toBeInstanceOf(RepositoryError);
		await expect(forumInWorld(testEnv.BICKR_D1, 'no-such-world', 'frm_missing')).rejects.toBeInstanceOf(RepositoryError);
	});
});
