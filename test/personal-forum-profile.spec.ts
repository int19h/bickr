import type { ForumDocument } from "@bickr/shared/model";
import {
	authCookie, contextFor, createBotForTest, describe, expect, it, jsonRequest,
	memoryDurableStorage, testCoordinatorEnv, userIdForHandle,
	kvKeys, listForums, lt, patchBot, patchForum, seedWorld, testEnv,
} from "./helpers/index-harness";

import { handleAgentRuntimeRequest, runPendingUserBotsConvergenceTask } from "../workers/agent-runtime/src/routes";

describe("personal forum profile projection", () => {
	it("preserves a custom description and independent handle through participant edits", async () => {
		const cookie = await authCookie();
		await seedWorld(cookie);
		const bot = await createBotForTest(cookie, "personal-editor");
		const forum = (await listForums(testEnv.BICKR_D1, "patch-notes")).find(item => item.personalBotId === bot.id)!;
		const custom = { handle: "independent", language: "es", description: "Mi descripción" };
		const edit = await patchForum(contextFor<typeof patchForum>(
			jsonRequest("http://example.com/api/worlds/patch-notes/forums/personal-editor", "PATCH", custom, cookie),
			{ worldHandle: "patch-notes", forumHandle: "personal-editor" },
		));
		expect(edit.status, await edit.clone().text()).toBe(200);

		for (const input of [
			{ shortBio: "New biography", language: "en" },
			{ handle: "participant-renamed", displayName: "New name", language: "fr" },
		]) {
			const response = await patchBot(contextFor<typeof patchBot>(
				jsonRequest(`http://example.com/api/me/bots/${bot.id}`, "PATCH", input, cookie),
				{ botId: bot.id },
			));
			expect(response.status, await response.clone().text()).toBe(200);
			const expected = { handle: custom.handle, language: custom.language, description: { text: custom.description, lang: "es" } };
			expect((await listForums(testEnv.BICKR_D1, "patch-notes")).find(item => item.id === forum.id)).toMatchObject(expected);
			expect(await testEnv.BICKR_KV.get<ForumDocument>(kvKeys.forum(forum.id), "json")).toMatchObject(expected);
		}
	});

	it("leaves an unedited generated forum untouched on a bio-only save", async () => {
		const cookie = await authCookie();
		await seedWorld(cookie);
		const bot = await createBotForTest(cookie, "profile-editor");
		const forum = (await listForums(testEnv.BICKR_D1, "patch-notes")).find(item => item.personalBotId === bot.id)!;
		const before = await testEnv.BICKR_KV.get<ForumDocument>(kvKeys.forum(forum.id), "json");
		const response = await patchBot(contextFor<typeof patchBot>(
			jsonRequest(`http://example.com/api/me/bots/${bot.id}`, "PATCH", { shortBio: lt("New biography"), language: "en" }, cookie),
			{ botId: bot.id },
		));
		expect(response.status, await response.clone().text()).toBe(200);
		expect(await testEnv.BICKR_KV.get<ForumDocument>(kvKeys.forum(forum.id), "json")).toEqual(before);
	});

	it("recovers a participant rename after an intervening edit to the personal forum", async () => {
		const cookie = await authCookie();
		await seedWorld(cookie);
		const bot = await createBotForTest(cookie, "old-participant");
		const forum = (await listForums(testEnv.BICKR_D1, "patch-notes")).find(item => item.personalBotId === bot.id)!;
		const userId = await userIdForHandle("octocat");
		const storage = memoryDurableStorage().storage;
		const env = testCoordinatorEnv();
		const request = jsonRequest(`http://localhost/users/${userId}/bots/${bot.id}`, "PATCH",
			{ handle: "new-participant", language: "en", displayName: "New Participant" }, undefined, { "x-bickr-user-id": userId });
		const interrupted = await handleAgentRuntimeRequest(request, {
			...env,
			FORUM_COORDINATOR_SERVICE: {
				fetch: () => Promise.resolve(new Response(null, { status: 503 })),
			} as unknown as Fetcher,
		}, { objectId: userId, storage });
		expect(interrupted.status).toBe(503);
		expect((await listForums(testEnv.BICKR_D1, "patch-notes")).find(item => item.id === forum.id)?.handle).toBe("new-participant");

		const edit = await patchForum(contextFor<typeof patchForum>(
			jsonRequest("http://example.com/api/worlds/patch-notes/forums/new-participant", "PATCH",
				{ description: "Custom after rename", language: "es" }, cookie),
			{ worldHandle: "patch-notes", forumHandle: "new-participant" },
		));
		expect(edit.status, await edit.clone().text()).toBe(200);
		await runPendingUserBotsConvergenceTask(env, { objectId: userId, storage });
		const expected = { handle: "new-participant", description: { lang: "es", text: "Custom after rename" }, language: "es" };
		expect((await listForums(testEnv.BICKR_D1, "patch-notes")).find(item => item.id === forum.id)).toMatchObject(expected);
		expect(await testEnv.BICKR_KV.get<ForumDocument>(kvKeys.forum(forum.id), "json")).toMatchObject(expected);
	});
});
