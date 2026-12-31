import type { BotDocument, ForumDocument, UserDocument, WorldDocument } from "@bickr/shared/model";
import {
	authCookie, contextFor, createBotForTest, createBotInWorld, createForumForTest, describe, expect, it, jsonRequest,
	kvKeys, patchBot, patchForum, patchProfile, patchWorld, seedWorld, testEnv, userIdForHandle,
} from "./helpers/index-harness";

const resources = {
	bot: { text: "prompt", oldText: "You are Editor Bot.", other: "shortBio", oldOther: "Editor Bot test bot.", newOther: "New bio" },
	world: { text: "name", oldText: "Patch Notes", other: "description", oldOther: "Change discussion", newOther: "New description" },
	forum: { text: "description", oldText: "editor-forum discussions", other: "readOnly", oldOther: false, newOther: true },
	profile: { text: "displayName", oldText: "Octo Cat", other: "uiLocale", oldOther: "system", newOther: "es" },
} as const;

type Resource = keyof typeof resources;

function edit(id: string, changes: object, expected: object, worldId?: string) {
	return { kind: "owner_edit", id, changes, expected, ...(worldId ? { worldId } : {}) };
}

async function setup(resource: Resource) {
	const cookie = await authCookie();
	if (resource !== "profile") await seedWorld(cookie);
	const botId = resource === "bot" ? (await createBotForTest(cookie, "editor-bot")).id : "";
	const forum = resource === "forum" ? await createForumForTest(cookie, "editor-forum") : null;
	const worldHandle = "patch-notes";
	const worldId = resource === "world" ? (await testEnv.BICKR_D1.prepare(
		"SELECT world_id AS id FROM worlds_index WHERE handle = ?",
	).bind(worldHandle).first<{ id: string }>())!.id : "";
	const id = botId || forum?.id || worldId || await userIdForHandle("octocat");
	const key = { bot: kvKeys.bot, world: kvKeys.world, forum: kvKeys.forum, profile: kvKeys.user }[resource](id);
	const request = (body: unknown) => jsonRequest("http://example.com/edit", "PATCH", body, cookie);
	function send(body: unknown) {
		switch (resource) {
			case "bot": return patchBot(contextFor<typeof patchBot>(request(body), { botId }));
			case "world": return patchWorld(contextFor<typeof patchWorld>(request(body), { worldHandle }));
			case "forum": return patchForum(contextFor<typeof patchForum>(request(body), { worldHandle, forumHandle: "editor-forum" }));
			case "profile": return patchProfile(contextFor<typeof patchProfile>(request(body)));
		}
	}
	return {
		id, key, send,
		save: (changes: object, expected: object) => send(edit(id, changes, expected, forum?.worldId)),
		read: () => testEnv.BICKR_KV.get<BotDocument | WorldDocument | ForumDocument | UserDocument>(key, "json"),
	};
}

async function saved(response: Response) {
	expect(response.status, await response.clone().text()).toBe(200);
	return response;
}

describe("owner edits through Pages", () => {
	describe.each(Object.entries(resources) as [Resource, (typeof resources)[Resource]][])("%s", (resource, fields) => {
		it.each([false, true])("preserves disjoint edits in both orders (reverse %s)", async reverse => {
			const { save, read } = await setup(resource);
			const textEdit = () => save({ [fields.text]: "New text" }, { [fields.text]: fields.oldText });
			const otherEdit = () => save({ [fields.other]: fields.newOther }, { [fields.other]: fields.oldOther });
			await saved(await (reverse ? otherEdit() : textEdit()));
			await saved(await (reverse ? textEdit() : otherEdit()));
			expect(await read()).toMatchObject({
				[fields.text]: { text: "New text", lang: "en" },
				[fields.other]: typeof fields.newOther === "boolean" || resource === "profile"
					? fields.newOther
					: { text: fields.newOther, lang: "en" },
			});
		});

		it("refuses all touched fields on a conflict and accepts an already saved wish", async () => {
			const { save, read } = await setup(resource);
			await saved(await save({ [fields.text]: "Newer text" }, { [fields.text]: fields.oldText }));
			const before = await read();
			const response = await save({ [fields.text]: "Other text", [fields.other]: fields.newOther },
				{ [fields.text]: fields.oldText, [fields.other]: fields.oldOther });
			expect(response.status, await response.clone().text()).toBe(409);
			expect(await response.json()).toMatchObject({
				error: "conflict", details: { editCause: "changed", editConflicts: { [fields.text]: "Newer text" } },
			});
			expect(await read()).toEqual(before);
			await saved(await save({ [fields.text]: "Newer text" }, { [fields.text]: fields.oldText }));
			expect(await read()).toEqual(before);
		});
	});

	it.each(["bot", "world", "forum", "profile"] as const)("follows a %s rename using the stable ID", async resource => {
		const { save, read } = await setup(resource);
		const oldHandle = { bot: "editor-bot", world: "patch-notes", forum: "editor-forum", profile: "octocat" }[resource];
		const { text, oldText } = resources[resource];
		await saved(await save({ handle: "new-handle" }, { handle: oldHandle }));
		await saved(await save({ [text]: "From the old tab" }, { [text]: oldText }));
		expect(await read()).toMatchObject({ handle: "new-handle", [text]: { text: "From the old tab" } });
	});

	it("tags changed text with the merged language and preserves untouched text", async () => {
		const { save, read } = await setup("bot");
		await saved(await save({ language: "es", prompt: "Nuevo texto" }, { language: "en", prompt: resources.bot.oldText }));
		expect(await read()).toMatchObject({
			language: "es", prompt: { text: "Nuevo texto", lang: "es" }, shortBio: { lang: "en" },
		});
		await saved(await save({ shortBio: "Biografía nueva" }, { shortBio: resources.bot.oldOther }));
		expect(await read()).toMatchObject({ language: "es", shortBio: { text: "Biografía nueva", lang: "es" } });
	});

	it("clears a nested setting and retains legacy request bodies", async () => {
		const { save, send, read } = await setup("world");
		await saved(await send({ postingSettings: { threadBodyCharacters: 1000, commentBodyCharacters: 900 } }));
		await saved(await save({ "postingSettings.threadBodyCharacters": null }, { "postingSettings.threadBodyCharacters": 1000 }));
		expect((await read() as WorldDocument).postingSettings).toEqual({ commentBodyCharacters: 900 });
	});

	it("checks local clone overrides independently of the source preview", async () => {
		const cookie = await authCookie();
		await seedWorld(cookie);
		const source = await createBotForTest(cookie, "source-editor");
		const clone = await createBotInWorld(cookie, "patch-notes", {
			handle: "linked-editor", cloneSourceBotId: source.id, language: null, displayName: "", shortBio: "", prompt: "",
		});
		const send = (botId: string, body: unknown) => patchBot(contextFor<typeof patchBot>(
			jsonRequest("http://example.com/edit", "PATCH", body, cookie), { botId },
		));
		await saved(await send(source.id, { shortBio: "New inherited bio", language: "en" }));
		await saved(await send(clone.id, edit(clone.id, { prompt: "Clone prompt" }, { prompt: "" })));
		const stored = await testEnv.BICKR_KV.get<BotDocument>(kvKeys.bot(clone.id), "json");
		expect(stored).toMatchObject({ language: null, shortBio: { text: "" }, prompt: { text: "Clone prompt" } });
	});

	it("waits for KV when older than D1, and saves when KV is ahead", async () => {
		const { id, key, save, read } = await setup("bot");
		const original = await read();
		await saved(await save({ prompt: "Newer prompt" }, { prompt: resources.bot.oldText }));
		const current = await read();
		await testEnv.BICKR_KV.put(key, JSON.stringify(original));
		const waiting = await save({ shortBio: "New biography" }, { shortBio: resources.bot.oldOther });
		expect(waiting.status).toBe(503);
		expect(await waiting.json()).toMatchObject({ details: { editCause: "waiting_for_current" } });
		expect(await read()).toEqual(original);

		await testEnv.BICKR_KV.put(key, JSON.stringify(current));
		await testEnv.BICKR_D1.prepare("UPDATE objects_index SET revision = revision - 1 WHERE object_id = ?").bind(id).run();
		await saved(await save({ shortBio: "New biography" }, { shortBio: resources.bot.oldOther }));
		expect(await read()).toMatchObject({ prompt: { text: "Newer prompt" }, shortBio: { text: "New biography" } });
	});

	it("rejects mismatched paths and unsupported fields without legacy fallback", async () => {
		const { send, id } = await setup("bot");
		for (const body of [
			{ ...edit(id, { shortBio: "A" }, { prompt: "B" }), language: "en", shortBio: "Fallback" },
			edit(id, { "tickSettings.enabled": true }, { "tickSettings.enabled": false }),
			edit(id, { "timeSettings.mode": [] }, { "timeSettings.mode": "utc" }),
		]) {
			const response = await send(body);
			expect(response.status).toBe(400);
			expect(await response.json()).toMatchObject({ error: "bad_request" });
		}
	});
});
