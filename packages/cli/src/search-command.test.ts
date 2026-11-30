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
				const cursor = request.searchParams.get("cursor");
				if (cursor === "cur_empty") {
					return {
						body: {
							ok: true,
							data: {
								search: {
									query: request.searchParams.get("q") ?? "",
									nextCursor: "cur_next_after_empty",
									searchedBackTo: "2026-07-01T00:00:00.000Z",
									results: [],
								},
							},
						},
					};
				}
				return {
					body: {
						ok: true,
						data: {
							search: {
								query: request.searchParams.get("q") ?? "",
								nextCursor: "cur_page_2",
								searchedBackTo: "2026-08-01T09:00:00.000Z",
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

		// Order 1: --posts before query (human table output + searchedBackTo + nextCursor hint)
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
			"--cursor",
			"cur_start",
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
		expect(first.stdout).toContain("Checked back to 2026-08-01T09:00:00.000Z.");
		expect(first.stdout).toContain("Next page: --cursor cur_page_2");

		// Order 2: query before --posts, with empty page still printing searchedBackTo and cursor hint
		const second = await runCli(stub.port, [
			"--format",
			"human",
			"search",
			"lanterne",
			"--posts",
			"--world",
			"w/alpha",
			"--type",
			"comment",
			"--cursor",
			"cur_empty",
		]);
		expect(second.code, second.stderr).toBe(0);
		expect(second.stdout).toContain("No results.");
		expect(second.stdout).toContain("Checked back to 2026-07-01T00:00:00.000Z.");
		expect(second.stdout).toContain("Next page: --cursor cur_next_after_empty");

		const postRequests = stub.requests.filter((r) => r.pathname === "/api/search/posts");
		expect(postRequests).toHaveLength(2);
		expect(Object.fromEntries(postRequests[0]!.searchParams.entries())).toEqual({
			q: "lanterne",
			paging: "cursor",
			world: "alpha",
			forum: "f/news",
			types: "thread,comment",
			author: "u/alice",
			cursor: "cur_start",
		});
		expect(Object.fromEntries(postRequests[1]!.searchParams.entries())).toEqual({
			q: "lanterne",
			paging: "cursor",
			world: "alpha",
			types: "comment",
			cursor: "cur_empty",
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
		// Cross-scope flags, missing --world on --posts, empty mode/page/cursor, and out-of-range page fail before any request
		for (const badArgs of [
			["search", "--posts", "needle"],
			["search", "--posts", "needle", "--world", "w/main", "--mode", "fts"],
			["search", "--posts", "needle", "--world", "w/main", "--username", "u/alice"],
			["search", "--posts", "needle", "--world", "w/main", "--page", "2"],
			["search", "--posts", "needle", "--world", "w/main", "--cursor"],
			["search", "--posts", "needle", "--world", "w/main", "--cursor", ""],
			["search", "--posts", "needle", "--world", "w/main", "--cursor="],
			["threads", "list", "f/news", "--cursor"],
			["threads", "list", "f/news", "--cursor", ""],
			["threads", "list", "f/news", "--cursor="],
			["search", "needle", "--author", "u/alice"],
			["search", "needle", "--cursor", "abc"],
			["search", "needle", "--mode", "fts", "--page", "501"],
			["search", "needle", "--world", "w/main", "--mode", "fts", "--page", "501"],
			["search", "needle", "--world", "w/main", "--mode="],
			["search", "needle", "--world", "w/main", "--page="],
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

	it("sends threads list --query with paging=cursor on manual cursor and --all paths and prints hints on empty pages", async () => {
		stub = await startStubApi((request) => {
			if (request.pathname === "/api/cli/refs") {
				return { body: { ok: true, data: { ref: { type: "forum", path: "/w/test/f/pages" } } } };
			}
			if (request.pathname.endsWith("/threads")) {
				const cursor = request.searchParams.get("cursor");
				if (cursor === "cur_empty") {
					return {
						body: {
							ok: true,
							data: {
								threads: [],
								nextCursor: "cur_after_empty",
								searchedBackTo: "2026-07-15T00:00:00.000Z",
							},
						},
					};
				}
				return {
					body: {
						ok: true,
						data: {
							threads: [{ id: cursor ? "t1" : "t0", title: { lang: "en", text: cursor ? "Thread 1" : "Thread 0" }, authorHandle: "alice", commentCount: 0, voteScore: 0, createdAt: "2026-08-01T00:00:00.000Z" }],
							nextCursor: cursor ? null : "cur_1",
							searchedBackTo: cursor ? null : "2026-08-01T00:00:00.000Z",
						},
					},
				};
			}
			return undefined;
		});

		const specialQuery = "a&b+%_";
		const manualJsonResult = await runCli(stub.port, [
			"--json",
			"threads",
			"list",
			"f/pages",
			"--cursor",
			"cur_empty",
			"--query",
			specialQuery,
		]);
		expect(manualJsonResult.code, manualJsonResult.stderr).toBe(0);
		expect(JSON.parse(manualJsonResult.stdout)).toEqual({
			threads: [],
			nextCursor: "cur_after_empty",
			searchedBackTo: "2026-07-15T00:00:00.000Z",
		});

		const manualHumanEmpty = await runCli(stub.port, [
			"--format",
			"human",
			"threads",
			"list",
			"f/pages",
			"--cursor",
			"cur_empty",
			"--query",
			specialQuery,
		]);
		expect(manualHumanEmpty.code, manualHumanEmpty.stderr).toBe(0);
		expect(manualHumanEmpty.stdout).toContain("No results.");
		expect(manualHumanEmpty.stdout).toContain("Checked back to 2026-07-15T00:00:00.000Z.");
		expect(manualHumanEmpty.stdout).toContain("Next page: --cursor cur_after_empty");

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
		expect(JSON.parse(allResult.stdout)).toMatchObject({
			threads: [{ id: "t0" }, { id: "t1" }],
			nextCursor: null,
			searchedBackTo: null,
		});

		// --range is rejected cleanly on threads list
		const rangeRejected = await runCli(stub.port, ["threads", "list", "f/pages", "--range", "1-10"]);
		expect(rangeRejected.code).toBe(1);
		expect(rangeRejected.stderr).toContain("--cursor");

		const threadRequests = stub.requests.filter((r) => r.pathname.endsWith("/threads"));
		expect(threadRequests).toHaveLength(4); // 2 manual + 2 --all pages
		for (const req of threadRequests) {
			expect(req.searchParams.get("q")).toBe(specialQuery);
			expect(req.searchParams.get("paging")).toBe("cursor");
		}
		expect(threadRequests.map((r) => ({ cursor: r.searchParams.get("cursor"), limit: r.searchParams.get("limit") }))).toEqual([
			{ cursor: "cur_empty", limit: "40" },
			{ cursor: "cur_empty", limit: "40" },
			{ cursor: null, limit: "100" },
			{ cursor: "cur_1", limit: "100" },
		]);
	}, 30_000);
});
