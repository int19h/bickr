import {
	authCookie,
	contextFor,
	createBot,
	describe,
	expect,
	followBot,
	it,
	jsonRequest,
	searchBots,
	seedWorld,
	testEnv,
	type BotBody,
} from "./helpers/index-harness";
import { queryBotFollowUsernamesByHandle } from "@bickr/shared/social";
import { RepositoryError } from "@bickr/shared/repository";
import { utf8ByteLength } from "@bickr/shared/indexed-substring-search";
import { likePatternForSearchGlob } from "@bickr/shared/search";
import { recordD1Calls } from "./helpers/d1-call-boundary";

async function createProfileBot(
	cookie: string,
	input: { handle: string; displayName: string; shortBio?: string },
): Promise<BotBody> {
	const response = await createBot(
		contextFor<typeof createBot>(
			jsonRequest(
				"http://example.com/api/worlds/patch-notes/bots",
				"POST",
				{
					handle: input.handle,
					language: "en",
					displayName: input.displayName,
					shortBio: input.shortBio ?? `${input.displayName} bio.`,
					prompt: `You are ${input.displayName}.`,
				},
				cookie,
			),
			{ worldHandle: "patch-notes" },
		),
	);
	expect(response.status).toBe(201);
	const body = (await response.json()) as { data: { bot: BotBody } };
	return body.data.bot;
}

describe("Profile and follow-username search (S7)", () => {
	it("keeps the follower query total and usernames on the same side of a deletion", async () => {
		const cookie = await authCookie();
		await seedWorld(cookie);
		const target = await createProfileBot(cookie, { handle: "target", displayName: "Target" });
		const follower = await createProfileBot(cookie, { handle: "follower", displayName: "Follower" });
		const db = testEnv.BICKR_D1;
		await db.prepare("INSERT INTO follows (world_id, follower_bot_id, followed_bot_id, created_at) VALUES (?, ?, ?, ?)")
			.bind(target.homeWorldId, follower.id, target.id, follower.createdAt).run();
		const isCount = (sql: string) => sql.includes("SELECT COUNT(*) AS total") && sql.includes("FROM follows f");
		const { binding, calls } = recordD1Calls(db, async call => {
			if (call.queries.some(query => isCount(query.sql))) {
				await db.prepare("UPDATE bots_index SET lifecycle_state = 'deleting' WHERE bot_id = ?").bind(follower.id).run();
			}
		});
		const query = (database: typeof binding) => queryBotFollowUsernamesByHandle(testEnv.BICKR_KV, database, target.homeWorldId, target.handle, "followers");
		expect(await query(binding)).toMatchObject({ total: 1, usernames: ["u/follower"] });
		expect(calls.find(call => call.queries.some(query => isCount(query.sql)))).toMatchObject({
			method: "batch", queries: [expect.objectContaining({ sql: expect.stringContaining("SELECT COUNT(*)") }), expect.anything()],
		});
		expect(await query(db)).toMatchObject({ total: 0, usernames: [] });
	});

	it("preserves literal matching, whitespace collapsing, and long queries in searchBots", async () => {
		const cookie = await authCookie();
		await seedWorld(cookie);

		const redFox = await createProfileBot(cookie, {
			handle: "red_fox",
			displayName: "Red Fox",
			shortBio: "Tracks a*b literal %_\\ tokens and 東京 skies and " + "z".repeat(60),
		});
		const axxb = await createProfileBot(cookie, {
			handle: "axxb_bot",
			displayName: "AxxB Bot",
			shortBio: "Contains axxb and stars **",
		});

		// Whitespace collapsing still finds Red Fox
		expect((await searchBots(testEnv.BICKR_KV, testEnv.BICKR_D1, redFox.homeWorldId, "red  fox")).map((b) => b.id)).toEqual([redFox.id]);
		// Literal a*b matches only the literal text a*b, not axxb
		expect((await searchBots(testEnv.BICKR_KV, testEnv.BICKR_D1, redFox.homeWorldId, "a*b")).map((b) => b.id)).toEqual([redFox.id]);
		// Single "*" is too short (< 2 chars), "**" matches literal "**"
		expect(await searchBots(testEnv.BICKR_KV, testEnv.BICKR_D1, redFox.homeWorldId, "*")).toEqual([]);
		expect((await searchBots(testEnv.BICKR_KV, testEnv.BICKR_D1, redFox.homeWorldId, "**")).map((b) => b.id)).toEqual([axxb.id]);
		// Literal %, _, \, and multibyte text
		expect((await searchBots(testEnv.BICKR_KV, testEnv.BICKR_D1, redFox.homeWorldId, "%_\\")).map((b) => b.id)).toEqual([redFox.id]);
		expect((await searchBots(testEnv.BICKR_KV, testEnv.BICKR_D1, redFox.homeWorldId, "東京")).map((b) => b.id)).toEqual([redFox.id]);
		// Long query (> 50 bytes) succeeds instead of hitting D1 LIKE limits
		expect((await searchBots(testEnv.BICKR_KV, testEnv.BICKR_D1, redFox.homeWorldId, "z".repeat(60))).map((b) => b.id)).toEqual([redFox.id]);
	});

	it("preserves glob semantics and enforces 50-byte LIKE limit in follow-username queries", async () => {
		const cookie = await authCookie();
		await seedWorld(cookie);

		const target = await createProfileBot(cookie, { handle: "target_bot", displayName: "Target" });
		const axxb = await createProfileBot(cookie, { handle: "axxb_user", displayName: "AxxB" });
		const under = await createProfileBot(cookie, { handle: "has_under_1", displayName: "Under" });
		// 16 underscores + 16 letters = 32 chars; escaped LIKE pattern %...% is exactly 50 UTF-8 bytes.
		const exact50Handle = "c_d_e_f_g_h_i_j_k_l_m_n_o_p_q__z";
		expect(utf8ByteLength(likePatternForSearchGlob(exact50Handle)!)).toBe(50);
		expect(utf8ByteLength(likePatternForSearchGlob(`${exact50Handle}*`)!)).toBe(51);
		const exact50Bot = await createProfileBot(cookie, { handle: exact50Handle, displayName: "Exact50" });

		await followBot(testEnv.BICKR_KV, testEnv.BICKR_D1, axxb.id, target.id);
		await followBot(testEnv.BICKR_KV, testEnv.BICKR_D1, under.id, target.id);
		await followBot(testEnv.BICKR_KV, testEnv.BICKR_D1, exact50Bot.id, target.id);

		// Empty filter and "*" / "**" match all followers
		expect((await queryBotFollowUsernamesByHandle(testEnv.BICKR_KV, testEnv.BICKR_D1, target.homeWorldId, target.handle, "followers")).total).toBe(3);
		expect((await queryBotFollowUsernamesByHandle(testEnv.BICKR_KV, testEnv.BICKR_D1, target.homeWorldId, target.handle, "followers", "*")).total).toBe(3);
		expect((await queryBotFollowUsernamesByHandle(testEnv.BICKR_KV, testEnv.BICKR_D1, target.homeWorldId, target.handle, "followers", "**")).total).toBe(3);
		// Glob a*b matches axxb_user, optional u/ prefix works
		expect((await queryBotFollowUsernamesByHandle(testEnv.BICKR_KV, testEnv.BICKR_D1, target.homeWorldId, target.handle, "followers", "a*b")).usernames).toEqual(["u/axxb_user"]);
		expect((await queryBotFollowUsernamesByHandle(testEnv.BICKR_KV, testEnv.BICKR_D1, target.homeWorldId, target.handle, "followers", "u/a*b")).usernames).toEqual(["u/axxb_user"]);
		// Literal %, _, \ are escaped in LIKE
		expect((await queryBotFollowUsernamesByHandle(testEnv.BICKR_KV, testEnv.BICKR_D1, target.homeWorldId, target.handle, "followers", "has_under")).usernames).toEqual(["u/has_under_1"]);
		expect((await queryBotFollowUsernamesByHandle(testEnv.BICKR_KV, testEnv.BICKR_D1, target.homeWorldId, target.handle, "followers", "%_")).total).toBe(0);
		expect((await queryBotFollowUsernamesByHandle(testEnv.BICKR_KV, testEnv.BICKR_D1, target.homeWorldId, target.handle, "followers", "a\\b")).total).toBe(0);
		// Multibyte pattern within 50 bytes runs cleanly (16 * 3 + 2 = 50 bytes)
		expect((await queryBotFollowUsernamesByHandle(testEnv.BICKR_KV, testEnv.BICKR_D1, target.homeWorldId, target.handle, "followers", "界".repeat(16))).total).toBe(0);
		// Exact 50-byte pattern finds exact50Bot
		const exact50 = await queryBotFollowUsernamesByHandle(testEnv.BICKR_KV, testEnv.BICKR_D1, target.homeWorldId, target.handle, "followers", exact50Handle);
		expect(exact50.usernames).toEqual([`u/${exact50Handle}`]);
		// 51-byte pattern skips SQL and returns empty with real target shape
		const over51 = await queryBotFollowUsernamesByHandle(testEnv.BICKR_KV, testEnv.BICKR_D1, target.homeWorldId, target.handle, "followers", `${exact50Handle}*`);
		expect(over51).toEqual({
			total: 0,
			usernames: [],
			profile: { id: target.id, handle: target.handle },
			direction: "followers",
			participants: [],
		});
		// Missing target with oversized glob still throws typed 404
		await expect(
			queryBotFollowUsernamesByHandle(testEnv.BICKR_KV, testEnv.BICKR_D1, target.homeWorldId, "no_such_bot", "followers", "a".repeat(60)),
		).rejects.toMatchObject({ name: "RepositoryError", status: 404, code: "not_found" });
		await expect(
			queryBotFollowUsernamesByHandle(testEnv.BICKR_KV, testEnv.BICKR_D1, target.homeWorldId, "no_such_bot", "followers", "a".repeat(60)),
		).rejects.toBeInstanceOf(RepositoryError);
	});
});
