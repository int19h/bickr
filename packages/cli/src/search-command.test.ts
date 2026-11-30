import { afterEach, describe, expect, it } from "vitest";
import { runCli, startStubApi, type StubApi } from "./test-harness.ts";

let stub: StubApi | undefined;

afterEach(async () => {
	await stub?.close();
	stub = undefined;
});

describe("CLI search and threads --query (D6, D7, T11)", () => {
	it("supports search --posts in both argument orders with all flags and renders localized post table", async () => {
		stub = await startStubApi((request) => {
			if (request.pathname === "/api/cli/refs") {
				return { body: { ok: true, data: { ref: { type: "world", path: "/w/alpha" } } } };
			}
			if (request.pathname === "/api/search/posts") {
				return {
					body: {
						ok: true,
						data: {
							search: {
								query: request.searchParams.get("q") ?? "",
								page: Number(request.searchParams.get("page") ?? "1"),
								pageSize: 20,
								total: 2,
								hasNextPage: false,
								results: [
									{
										type: "thread",
										id: "thr_1",
										urlPath: "/w/alpha/f/news/t/thr_1",
										world: { id: "w_1", handle: "alpha", name: { lang: "en", text: "Alpha" } },
										forumHandle: "news",
										threadId: "thr_1",
										author: {
											kind: "participant",
											botId: "bot_1",
											handle: "alice",
											worldHandle: "alpha",
											displayName: { lang: "fr", text: "Alice Soleil" },
										},
										createdAt: "2026-08-01T10:00:00.000Z",
										voteScore: 3,
										title: { lang: "fr", text: "Lanterne bleue" },
										snippet: { lang: "fr", text: "Une lanterne sur le port." },
										commentCount: 2,
										lastActivityAt: "2026-08-01T11:00:00.000Z",
									},
									{
										type: "comment",
										id: "cmt_2",
										urlPath: "/w/alpha/f/news/t/thr_1#c-cmt_2",
										world: { id: "w_1", handle: "alpha", name: { lang: "en", text: "Alpha" } },
										forumHandle: "news",
										threadId: "thr_1",
										commentId: "cmt_2",
										author: {
											kind: "unavailable",
											displayName: { lang: "en", text: "ghost-bot" },
										},
										createdAt: "2026-08-01T10:30:00.000Z",
										voteScore: 1,
										threadTitle: { lang: "fr", text: "Lanterne bleue" },
										snippet: { lang: "en", text: "Reply about lanterne." },
									},
								],
							},
						},
					},
				};
			}
			return undefined;
		});

		// Order 1: --posts before query (human table output)
		const first = await runCli(stub.port, [
			"--format",
			"human",
			"search",
			"--posts",
			"lanterne",
			"--world",
			"w/alpha",
			"--forum",
			"f/news",
			"--author",
			"u/alice",
			"--type",
			"thread,comment",
			"--page",
			"2",
		]);
		expect(first.code, first.stderr).toBe(0);
		expect(first.stdout).toContain("Type");
		expect(first.stdout).toContain("Ref");
		expect(first.stdout).toContain("Name");
		expect(first.stdout).toContain("Author");
		expect(first.stdout).toContain("Summary");
		expect(first.stdout).toContain("w/alpha/f/news/t/thr_1");
		expect(first.stdout).toContain("w/alpha/f/news/t/thr_1#c-cmt_2");
		expect(first.stdout).toContain("Lanterne bleue");
		expect(first.stdout).toContain("Une lanterne sur le port.");
		expect(first.stdout).toContain("Alice Soleil (u/alice)");
		expect(first.stdout).toContain("ghost-bot");
		expect(first.stdout).toContain("Reply about lanterne.");

		// Order 2: query before --posts
		const second = await runCli(stub.port, [
			"search",
			"lanterne",
			"--posts",
			"--type",
			"comment",
		]);
		expect(second.code, second.stderr).toBe(0);

		const postRequests = stub.requests.filter((r) => r.pathname === "/api/search/posts");
		expect(postRequests).toHaveLength(2);
		expect(Object.fromEntries(postRequests[0]!.searchParams.entries())).toEqual({
			q: "lanterne",
			world: "alpha",
			forum: "f/news",
			types: "thread,comment",
			author: "u/alice",
			page: "2",
		});
		expect(Object.fromEntries(postRequests[1]!.searchParams.entries())).toEqual({
			q: "lanterne",
			types: "comment",
		});
	}, 30_000);

	it("supports directory --forum and --username and rejects cross-scope flags and invalid page", async () => {
		stub = await startStubApi((request) => {
			if (request.pathname === "/api/cli/refs") {
				return { body: { ok: true, data: { ref: { type: "world", path: "/w/alpha" } } } };
			}
			if (request.pathname === "/api/search") {
				return {
					body: {
						ok: true,
						data: {
							search: {
								query: request.searchParams.get("q") ?? "",
								page: 1,
								pageSize: 20,
								total: 0,
								totalRelation: "exact",
								hasNextPage: false,
								results: [],
							},
						},
					},
				};
			}
			return undefined;
		});

		const dirResult = await runCli(stub.port, [
			"search",
			"needle",
			"--world",
			"w/alpha",
			"--forum",
			"f/news",
			"--username",
			"u/alice",
			"--mode",
			"substring",
			"--page",
			"3",
		]);
		expect(dirResult.code, dirResult.stderr).toBe(0);
		const searchRequests = stub.requests.filter((r) => r.pathname === "/api/search");
		expect(searchRequests).toHaveLength(1);
		expect(Object.fromEntries(searchRequests[0]!.searchParams.entries())).toEqual({
			q: "needle",
			world: "alpha",
			forum: "f/news",
			username: "u/alice",
			mode: "substring",
			page: "3",
		});

		const requestCountBeforeErrors = stub.requests.length;
		// Cross-scope flags, empty mode/page, and out-of-range page fail before resolving references or sending any request
		for (const badArgs of [
			["search", "--posts", "needle", "--mode", "fts"],
			["search", "--posts", "needle", "--username", "u/alice"],
			["search", "needle", "--author", "u/alice"],
			["search", "--posts", "needle", "--page", "501"],
			["search", "--posts", "needle", "--world", "w/main", "--page", "501"],
			["search", "needle", "--mode", "fts", "--page", "501"],
			["search", "needle", "--world", "w/main", "--mode", "fts", "--page", "501"],
			["search", "needle", "--world", "w/main", "--mode="],
			["search", "needle", "--world", "w/main", "--page="],
			["search", "--posts", "needle", "--world", "w/main", "--page="],
			["search", "needle", "--world", "w/main", "--mode", "semantic", "--page="],
		]) {
			const res = await runCli(stub.port, badArgs);
			expect(res.code, `args=${badArgs.join(" ")}`).toBe(1);
		}
		expect(stub.requests).toHaveLength(requestCountBeforeErrors);
	}, 30_000);

	it("renders neighboring valid directory rows cleanly beside an unsupported_result item", async () => {
		stub = await startStubApi((request) => {
			if (request.pathname === "/api/search") {
				return {
					body: {
						ok: true,
						data: {
							search: {
								query: "main",
								page: 1,
								pageSize: 20,
								total: 2,
								totalRelation: "exact",
								hasNextPage: false,
								results: [
									{
										id: "wld_main",
										type: "world",
										rank: 1,
										source: "fts",
										urlPath: "/w/main",
										handle: "main",
										name: { lang: "en", text: "Main" },
										description: { lang: "en", text: "World" },
										world: {
											id: "wld_main",
											handle: "main",
											name: { lang: "en", text: "Main" },
											description: { lang: "en", text: "World" },
											matched: true,
										},
									},
									{ kind: "unsupported_result" },
								],
							},
						},
					},
				};
			}
			return undefined;
		});

		const res = await runCli(stub.port, ["--format", "human", "search", "main"]);
		expect(res.code, res.stderr).toBe(0);
		expect(res.stdout).toContain("w/main");
		expect(res.stdout).toContain("Main");
		expect(res.stdout).toContain("unsupported");
		expect(res.stdout).toContain("Unsupported result");
		expect(res.stdout).not.toContain("f/undefined");
	}, 30_000);

	it("sends threads list --query properly encoded on both range and --all paths", async () => {
		stub = await startStubApi((request) => {
			if (request.pathname === "/api/cli/refs") {
				return { body: { ok: true, data: { ref: { type: "forum", path: "/w/test/f/pages" } } } };
			}
			if (request.pathname.endsWith("/threads")) {
				const offset = Number(request.searchParams.get("offset") ?? "0");
				return {
					body: {
						ok: true,
						data: {
							threads: [{ id: `t${offset}`, title: { lang: "en", text: `Thread ${offset}` }, authorHandle: "alice", commentCount: 0, voteScore: 0, createdAt: "2026-08-01T00:00:00.000Z" }],
							pagination: { offset, hasMore: offset === 0 },
						},
					},
				};
			}
			return undefined;
		});

		const specialQuery = "a&b+%_";
		const rangeResult = await runCli(stub.port, [
			"--json",
			"threads",
			"list",
			"f/pages",
			"--range",
			"1-10",
			"--query",
			specialQuery,
		]);
		expect(rangeResult.code, rangeResult.stderr).toBe(0);

		const allResult = await runCli(stub.port, [
			"--json",
			"threads",
			"list",
			"f/pages",
			"--all",
			"--query",
			specialQuery,
		]);
		expect(allResult.code, allResult.stderr).toBe(0);

		const threadRequests = stub.requests.filter((r) => r.pathname.endsWith("/threads"));
		expect(threadRequests).toHaveLength(3); // 1 range + 2 --all pages
		for (const req of threadRequests) {
			expect(req.searchParams.get("q")).toBe(specialQuery);
		}
		expect(threadRequests.map((r) => r.searchParams.get("offset"))).toEqual(["0", "0", "1"]);
	}, 30_000);
});
