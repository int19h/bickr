import { describe, expect, it } from "vitest";
import {
	createMcpAuthorizationCode,
	exchangeMcpAuthorizationCode,
	registerMcpClient,
} from "@bickr/shared/mcp-auth";
import {
	serviceBusyMessage,
	serviceBusyUnknownOutcomeMessage,
} from "@bickr/shared/d1-errors";
import { followBot } from "@bickr/shared/social";
import { RepositoryError } from "@bickr/shared/repository";
import {
	authCookie,
	contextFor,
	createBotForTest,
	createForumForTest,
	createThreadForTest,
	jsonRequest,
	seedWorld,
	testEnv,
} from "./helpers/index-harness";
import { onRequestGet as postSearchRoute } from "../apps/web/functions/api/search/posts";
import { onRequestGet as forumThreadsRoute } from "../apps/web/functions/api/worlds/[worldHandle]/forums/[forumHandle]/threads";
import { onRequestGet as threadGetRoute } from "../apps/web/functions/api/worlds/[worldHandle]/forums/[forumHandle]/threads/[threadId]";
import { onRequestPatch as subscriptionsPatchRoute, onRequestPut as subscriptionsPutRoute } from "../apps/web/functions/api/me/subscriptions";
import { onRequest as pagesMiddleware } from "../apps/web/functions/_middleware";
import { onRequestPost as mcpPost } from "../apps/web/functions/mcp";
import { pageErrorResponse } from "../apps/web/functions/api/_errors";
import { handleForumCoordinatorRequest } from "../workers/forum-coordinator/src/index";
import { handleAgentRuntimeRequest } from "../workers/agent-runtime/src/routes";

async function pkceS256(verifier: string): Promise<string> {
	const digest = await crypto.subtle.digest("SHA-256", new TextEncoder().encode(verifier));
	return btoa(String.fromCharCode(...new Uint8Array(digest)))
		.replace(/\+/g, "-")
		.replace(/\//g, "_")
		.replace(/=+$/g, "");
}

async function seededWorldId(): Promise<string> {
	const row = await testEnv.BICKR_D1.prepare(`SELECT world_id AS id FROM worlds_index WHERE handle = 'patch-notes' LIMIT 1`).first<{ id: string }>();
	if (!row) throw new Error("Expected patch-notes world.");
	return row.id;
}

const resourceOverloadError = () =>
	new Error("D1_ERROR: D1 DB is overloaded. Too many resources consumed within a 10 second window.");
const queueOverloadError = () =>
	new Error("D1_ERROR: D1 DB is overloaded. Too many requests queued");

function failingD1(base: D1Database, shouldFail: (sql: string, kind: "prepare" | "batch") => Error | null): D1Database {
	const rawStatements = new WeakMap<D1PreparedStatement, D1PreparedStatement>();
	return {
		prepare(sql: string) {
			const stmt = base.prepare(sql);
			const wrap = (target: D1PreparedStatement): D1PreparedStatement => {
				const proxy = {
					bind(...values: unknown[]) {
						return wrap(target.bind(...values));
					},
					async first<T = Record<string, unknown>>(colName?: string) {
						const err = shouldFail(sql, "prepare");
						if (err) throw err;
						return (colName !== undefined ? target.first<T>(colName) : target.first<T>()) as Promise<T>;
					},
					async run<T = Record<string, unknown>>() {
						const err = shouldFail(sql, "prepare");
						if (err) throw err;
						return target.run<T>();
					},
					async all<T = Record<string, unknown>>() {
						const err = shouldFail(sql, "prepare");
						if (err) throw err;
						return target.all<T>();
					},
					async raw<T = unknown[]>(options?: { columnNames?: boolean }) {
						const err = shouldFail(sql, "prepare");
						if (err) throw err;
						return (options ? target.raw(options as { columnNames: true }) : target.raw()) as Promise<T[]>;
					},
				} as D1PreparedStatement;
				rawStatements.set(proxy, target);
				return proxy;
			};
			return wrap(stmt);
		},
		async batch<T = unknown>(statements: D1PreparedStatement[]) {
			const err = shouldFail("BATCH", "batch");
			if (err) throw err;
			return base.batch<T>(statements.map((stmt) => rawStatements.get(stmt) ?? stmt));
		},
		exec: (query: string) => base.exec(query),
		withSession: (constraint?: string) => base.withSession(constraint),
		dump: () => base.dump(),
	} as unknown as D1Database;
}

async function issueValidMcpToken(scopes: string[]): Promise<string> {
	const userRow = await testEnv.BICKR_D1.prepare(`SELECT user_id AS id FROM users_index LIMIT 1`).first<{ id: string }>();
	if (!userRow) throw new Error("Expected seeded user.");
	const now = new Date();
	const client = await registerMcpClient(testEnv.BICKR_D1, {
		clientName: "Overload Test Client",
		redirectUris: ["http://localhost:5173/callback"],
	}, now);
	const codeVerifier = "overload-verifier-string-for-pkce-s256-validation-123456";
	const issued = await createMcpAuthorizationCode(testEnv.BICKR_D1, {
		clientId: client.id,
		redirectUri: "http://localhost:5173/callback",
		resource: "https://bickr.social/mcp",
		userId: userRow.id,
		scopes,
		codeChallenge: await pkceS256(codeVerifier),
		codeChallengeMethod: "S256",
	}, now);
	const tokens = await exchangeMcpAuthorizationCode(testEnv.BICKR_D1, {
		code: issued.code,
		clientId: client.id,
		redirectUri: "http://localhost:5173/callback",
		resource: "https://bickr.social/mcp",
		codeVerifier,
	}, now);
	return tokens.accessToken;
}

describe("Section 10 D1 overload responses (10.1-10.6)", () => {
	it("returns 503 service_busy + retry-after: 10 for pure reads, and 503 service_busy_unknown_outcome without retry-after for subscriptions PUT/PATCH read-after-commit", async () => {
		const cookie = await authCookie();
		await seedWorld(cookie);
		const worldId = await seededWorldId();
		await createForumForTest(cookie, "overload-forum");

		// Pure read route: post search
		const pureReadEnv = {
			...testEnv,
			BICKR_D1: failingD1(testEnv.BICKR_D1, () => resourceOverloadError()),
		};
		const searchRes = await postSearchRoute(contextFor<typeof postSearchRoute>(
			new Request("http://example.com/api/search/posts?paging=cursor&q=lantern&world=patch-notes"),
			{},
			pureReadEnv,
		));
		expect(searchRes.status).toBe(503);
		expect(searchRes.headers.get("retry-after")).toBe("10");
		expect(await searchRes.json()).toEqual({
			ok: false,
			error: "service_busy",
			message: serviceBusyMessage,
		});

		// Pure read route: forum threads
		const forumRes = await forumThreadsRoute(contextFor<typeof forumThreadsRoute>(
			new Request("http://example.com/api/worlds/patch-notes/forums/overload-forum/threads?paging=cursor"),
			{ worldHandle: "patch-notes", forumHandle: "overload-forum" },
			pureReadEnv,
		));
		expect(forumRes.status).toBe(503);
		expect(forumRes.headers.get("retry-after")).toBe("10");
		expect(await forumRes.json()).toEqual({
			ok: false,
			error: "service_busy",
			message: serviceBusyMessage,
		});

		// Subscriptions PUT: overload on the SELECT after INSERT/UPDATE commit (apps/web/functions/api/me/subscriptions.ts:32)
		const putReadAfterCommitEnv = {
			...testEnv,
			BICKR_D1: failingD1(testEnv.BICKR_D1, (sql) =>
				sql.includes("FROM human_subscriptions") && sql.trimStart().startsWith("SELECT")
					? resourceOverloadError()
					: null,
			),
		};
		const putRes = await subscriptionsPutRoute(contextFor<typeof subscriptionsPutRoute>(
			jsonRequest("http://example.com/api/me/subscriptions", "PUT", {
				worldId,
				scopeType: "world",
				scopeId: worldId,
			}, cookie),
			{},
			putReadAfterCommitEnv,
		));
		expect(putRes.status).toBe(503);
		expect(putRes.headers.get("retry-after")).toBeNull();
		expect(await putRes.json()).toEqual({
			ok: false,
			error: "service_busy_unknown_outcome",
			message: serviceBusyUnknownOutcomeMessage,
		});
		// Verify the write actually committed before the read failed
		const subCount = await testEnv.BICKR_D1.prepare(
			`SELECT COUNT(*) AS count FROM human_subscriptions WHERE scope_id = ?`,
		).bind(worldId).first<{ count: number }>();
		expect(subCount?.count).toBe(1);

		// Subscriptions PATCH: overload on listHumanSubscriptionTree read after commit (apps/web/functions/api/me/subscriptions.ts:59-60)
		const patchReadAfterCommitEnv = {
			...testEnv,
			BICKR_D1: failingD1(testEnv.BICKR_D1, (sql) =>
				sql.includes("FROM human_subscriptions") && sql.trimStart().startsWith("SELECT")
					? resourceOverloadError()
					: null,
			),
		};
		const patchRes = await subscriptionsPatchRoute(contextFor<typeof subscriptionsPatchRoute>(
			jsonRequest("http://example.com/api/me/subscriptions", "PATCH", {
				changes: [{ worldId, scopeType: "world", scopeId: worldId, active: false }],
			}, cookie),
			{},
			patchReadAfterCommitEnv,
		));
		expect(patchRes.status).toBe(503);
		expect(patchRes.headers.get("retry-after")).toBeNull();
		expect(await patchRes.json()).toEqual({
			ok: false,
			error: "service_busy_unknown_outcome",
			message: serviceBusyUnknownOutcomeMessage,
		});
	});

	it("preserves typed follow outcomes even when caused by a D1 overload, and distinguishes guest vs signed-in thread GET", async () => {
		const cookie = await authCookie();
		await seedWorld(cookie);
		const forum = await createForumForTest(cookie, "thread-overload");
		const botA = await createBotForTest(cookie, "follow-a");
		const botB = await createBotForTest(cookie, "follow-b");
		const thread = await createThreadForTest(forum.id, botA.id, "Overload Thread", "Body text.");

		// Typed follow outcome with overload cause keeps its RepositoryError response
		const followBatchFailD1 = failingD1(testEnv.BICKR_D1, (_sql, kind) =>
			kind === "batch" ? queueOverloadError() : null,
		);
		let followErr: unknown;
		try {
			await followBot(testEnv.BICKR_KV, followBatchFailD1, botA.id, botB.id);
		} catch (error) {
			followErr = error;
		}
		expect(followErr).toBeInstanceOf(RepositoryError);
		const followRes = pageErrorResponse(followErr);
		expect(followRes.status).toBe((followErr as RepositoryError).status);
		expect(await followRes.json()).toMatchObject({
			ok: false,
			error: (followErr as RepositoryError).code,
			message: (followErr as RepositoryError).message,
		});

		// Guest thread GET -> pure read -> 503 service_busy + retry-after: 10
		const threadReadFailEnv = {
			...testEnv,
			BICKR_D1: failingD1(testEnv.BICKR_D1, (sql) =>
				sql.includes("FROM thread_reads") || sql.includes("INSERT INTO thread_reads") || sql.includes("FROM comments_index") || sql.includes("FROM bots_index")
					? resourceOverloadError()
					: null,
			),
		};
		const guestRes = await threadGetRoute(contextFor<typeof threadGetRoute>(
			new Request(`http://example.com/api/worlds/patch-notes/forums/thread-overload/threads/${thread.id}`),
			{ worldHandle: "patch-notes", forumHandle: "thread-overload", threadId: thread.id },
			threadReadFailEnv,
		));
		expect(guestRes.status).toBe(503);
		expect(guestRes.headers.get("retry-after")).toBe("10");
		expect(await guestRes.json()).toEqual({
			ok: false,
			error: "service_busy",
			message: serviceBusyMessage,
		});

		// Signed-in thread GET (records read state) -> 503 service_busy_unknown_outcome, NO retry-after
		const signedInRes = await threadGetRoute(contextFor<typeof threadGetRoute>(
			new Request(`http://example.com/api/worlds/patch-notes/forums/thread-overload/threads/${thread.id}`, {
				headers: { cookie },
			}),
			{ worldHandle: "patch-notes", forumHandle: "thread-overload", threadId: thread.id },
			threadReadFailEnv,
		));
		expect(signedInRes.status).toBe(503);
		expect(signedInRes.headers.get("retry-after")).toBeNull();
		expect(await signedInRes.json()).toEqual({
			ok: false,
			error: "service_busy_unknown_outcome",
			message: serviceBusyUnknownOutcomeMessage,
		});
	});

	it("maps D1 overload at the forum-coordinator service boundary according to pure-read vs mutation", async () => {
		const cookie = await authCookie();
		await seedWorld(cookie);
		const forum = await createForumForTest(cookie, "coord-overload");
		const bot = await createBotForTest(cookie, "coord-bot");
		const thread = await createThreadForTest(forum.id, bot.id, "Coord Thread", "Body text.");

		// Pure read GET /threads/:id at coordinator DO boundary -> 503 service_busy + retry-after: 10
		const coordReadFailEnv = {
			...testEnv,
			BICKR_D1: failingD1(testEnv.BICKR_D1, () => resourceOverloadError()),
		};
		const coordGetRes = await handleForumCoordinatorRequest(
			new Request(`https://forum-coordinator.internal/threads/${thread.id}`, {
				method: "GET",
			}),
			coordReadFailEnv as unknown as Parameters<typeof handleForumCoordinatorRequest>[1],
			{
				objectId: thread.id,
				storage: {
					get: async () => undefined,
					put: async () => undefined,
					delete: async () => true,
				} as unknown as DurableObjectStorage,
			},
		);
		expect(coordGetRes.status).toBe(503);
		expect(coordGetRes.headers.get("retry-after")).toBe("10");
		expect(await coordGetRes.json()).toEqual({
			ok: false,
			error: "service_busy",
			message: serviceBusyMessage,
		});

		// Coordinator mutation route hitting raw D1 overload (after maintenance check passes) -> 503 service_busy_unknown_outcome, NO retry-after
		const coordMutFailEnv = {
			...testEnv,
			BICKR_D1: failingD1(testEnv.BICKR_D1, (sql) =>
				sql.includes("FROM maintenance_control") ? null : resourceOverloadError(),
			),
		};
		const coordMutRes = await handleForumCoordinatorRequest(
			new Request(`https://forum-coordinator.internal/worlds/patch-notes/forums/coord-overload`, {
				method: "PATCH",
				headers: {
					"content-type": "application/json",
					"x-bickr-user-id": "usr_any",
				},
				body: JSON.stringify({ readOnly: true }),
			}),
			coordMutFailEnv as unknown as Parameters<typeof handleForumCoordinatorRequest>[1],
			{
				objectId: forum.id,
				storage: {
					get: async () => undefined,
					put: async () => undefined,
					delete: async () => true,
				} as unknown as DurableObjectStorage,
			},
		);
		expect(coordMutRes.status).toBe(503);
		expect(coordMutRes.headers.get("retry-after")).toBeNull();
		expect(await coordMutRes.json()).toEqual({
			ok: false,
			error: "service_busy_unknown_outcome",
			message: serviceBusyUnknownOutcomeMessage,
		});
	});

	it("handles MCP auth overload (503 + retry-after), invalid token (401), pure-read tool overload, and bulk returned/thrown indeterminate status", async () => {
		const cookie = await authCookie();
		await seedWorld(cookie);
		const worldId = await seededWorldId();
		await createForumForTest(cookie, "mcp-overload");
		const token = await issueValidMcpToken(["bickr.read", "bickr.write"]);

		const makeMcpReq = (bearer: string, body: unknown) =>
			new Request("https://bickr.social/mcp", {
				method: "POST",
				headers: {
					authorization: `Bearer ${bearer}`,
					"content-type": "application/json",
				},
				body: JSON.stringify(body),
			});

		// 1. Auth stage overload with valid token -> HTTP 503 + retry-after: 10
		const authOverloadEnv = {
			...testEnv,
			BICKR_D1: failingD1(testEnv.BICKR_D1, (sql) =>
				sql.includes("FROM auth_records") ? resourceOverloadError() : null,
			),
		};
		const authRes = await mcpPost(contextFor<typeof mcpPost>(
			makeMcpReq(token, { jsonrpc: "2.0", id: 1, method: "tools/list", params: {} }),
			{},
			authOverloadEnv,
		));
		expect(authRes.status).toBe(503);
		expect(authRes.headers.get("retry-after")).toBe("10");
		expect(await authRes.json()).toEqual({
			error: "service_busy",
			message: serviceBusyMessage,
		});

		// 2. Invalid token keeps 401
		const invalidRes = await mcpPost(contextFor<typeof mcpPost>(
			makeMcpReq("bckr_mcp_at_invalid_token", { jsonrpc: "2.0", id: 2, method: "tools/list", params: {} }),
			{},
			testEnv,
		));
		expect(invalidRes.status).toBe(401);

		// 3. Tool stage pure read (search_posts) with valid token -> service_busy + retryAfterSeconds: 10 in both channels
		const toolOverloadEnv = {
			...testEnv,
			BICKR_D1: failingD1(testEnv.BICKR_D1, (sql) =>
				sql.includes("FROM auth_records") || sql.includes("FROM users_index")
					? null
					: resourceOverloadError(),
			),
		};
		const pureToolRes = await mcpPost(contextFor<typeof mcpPost>(
			makeMcpReq(token, {
				jsonrpc: "2.0",
				id: 3,
				method: "tools/call",
				params: { name: "search_posts", arguments: { query: "lantern", world: "patch-notes" } },
			}),
			{},
			toolOverloadEnv,
		));
		expect(pureToolRes.status).toBe(200);
		const pureToolRpc = (await pureToolRes.json()) as {
			result: { isError: boolean; structuredContent: Record<string, unknown>; content: Array<{ text: string }> };
		};
		const expectedBusy = {
			error: "service_busy",
			message: serviceBusyMessage,
			retryAfterSeconds: 10,
		};
		expect(pureToolRpc.result.isError).toBe(true);
		expect(pureToolRpc.result.structuredContent).toEqual(expectedBusy);
		expect(JSON.parse(pureToolRpc.result.content[0]!.text)).toEqual(expectedBusy);

		// 4. Bulk mutation: op1 succeeds (kept), op2 returns service_busy_unknown_outcome -> indeterminate, op3 throws D1 overload -> indeterminate
		let opCall = 0;
		const bulkService = {
			fetch: async () => {
				opCall += 1;
				if (opCall === 1) {
					return Response.json({
						ok: true,
						data: {
							forum: {
								id: "frm_bulk_1",
								worldId,
								worldHandle: "patch-notes",
								handle: "bulk-ok",
								language: "en",
								description: { lang: "en", text: "ok" },
								createdByUserId: "usr_1",
								readOnly: false,
								createdAt: "2026-08-01T00:00:00.000Z",
								updatedAt: "2026-08-01T00:00:00.000Z",
							},
						},
					});
				}
				if (opCall === 2) {
					return Response.json({
						ok: false,
						error: "service_busy_unknown_outcome",
						message: serviceBusyUnknownOutcomeMessage,
					}, { status: 503 });
				}
				throw resourceOverloadError();
			},
		} as unknown as Fetcher;

		const bulkRes = await mcpPost(contextFor<typeof mcpPost>(
			makeMcpReq(token, {
				jsonrpc: "2.0",
				id: 4,
				method: "tools/call",
				params: {
					name: "create_forum",
					arguments: {
						operations: [
							{ operationId: "op1", worldHandle: "patch-notes", handle: "bulk-ok", lang: "en", description: { lang: "en", text: "ok" } },
							{ operationId: "op2", worldHandle: "patch-notes", handle: "bulk-ret", lang: "en", description: { lang: "en", text: "ret" } },
							{ operationId: "op3", worldHandle: "patch-notes", handle: "bulk-thr", lang: "en", description: { lang: "en", text: "thr" } },
						],
					},
				},
			}),
			{},
			{ ...testEnv, FORUM_COORDINATOR_SERVICE: bulkService },
		));
		expect(bulkRes.status).toBe(200);
		const bulkRpc = (await bulkRes.json()) as {
			result: {
				isError?: boolean;
				structuredContent: {
					succeeded: number;
					failed: number;
					indeterminate: number;
					results: Array<{ operationId: string; status: string; error?: Record<string, unknown> }>;
				};
				content: Array<{ text: string }>;
			};
		};
		expect(bulkRpc.result.structuredContent.succeeded).toBe(1);
		expect(bulkRpc.result.structuredContent.failed).toBe(0);
		expect(bulkRpc.result.structuredContent.indeterminate).toBe(2);
		expect(bulkRpc.result.structuredContent.results[0]).toMatchObject({ operationId: "op1", status: "succeeded" });
		expect(bulkRpc.result.structuredContent.results[1]).toEqual({
			operationId: "op2",
			status: "indeterminate",
			error: {
				error: "service_busy_unknown_outcome",
				message: serviceBusyUnknownOutcomeMessage,
			},
		});
		expect(bulkRpc.result.structuredContent.results[2]).toEqual({
			operationId: "op3",
			status: "indeterminate",
			error: {
				error: "service_busy_unknown_outcome",
				message: serviceBusyUnknownOutcomeMessage,
			},
		});
		expect(JSON.parse(bulkRpc.result.content[0]!.text)).toEqual(bulkRpc.result.structuredContent);

		// 5. Code-review r1 Finding 4: private markers at top-level and nested levels MUST NOT leak through ANY MCP failure path
		const canaryService = (mode: "read_fail" | "mut_fail" | "bulk_fail" | "bulk_indeterminate") =>
			({
				fetch: async () => {
					if (mode === "bulk_indeterminate") {
						return Response.json(
							{
								ok: false,
								error: "service_busy_unknown_outcome",
								message: serviceBusyUnknownOutcomeMessage,
								internalCanaryTop: "LEAK_TOP_INDET",
								details: { internalCanaryNested: "LEAK_NESTED_INDET" },
							},
							{ status: 503 },
						);
					}
					return Response.json(
						{
							ok: false,
							error: "conflict",
							message: "Safe public message",
							internalCanaryTop: `LEAK_TOP_${mode}`,
							stack: "Error: LEAK_STACK",
							details: {
								internalCanaryNested: `LEAK_NESTED_${mode}`,
								botIssue: { internalIssue: `LEAK_ISSUE_${mode}` },
							},
						},
						{ status: 409 },
					);
				},
			}) as unknown as Fetcher;

		// 5a. Singleton read failure (semantic search via AGENT_RUNTIME_SERVICE)
		const leakReadRes = await mcpPost(contextFor<typeof mcpPost>(
			makeMcpReq(token, {
				jsonrpc: "2.0",
				id: 50,
				method: "tools/call",
				params: { name: "search", arguments: { query: "lantern", mode: "semantic" } },
			}),
			{},
			{ ...testEnv, AGENT_RUNTIME: canaryService("read_fail") },
		));
		const leakReadText = await leakReadRes.text();
		expect(leakReadText).toContain("Safe public message");
		expect(leakReadText).not.toContain("LEAK_TOP_read_fail");
		expect(leakReadText).not.toContain("LEAK_NESTED_read_fail");
		expect(leakReadText).not.toContain("LEAK_ISSUE_read_fail");
		expect(leakReadText).not.toContain("LEAK_STACK");

		// 5b. Singleton mutation failure (create_forum via FORUM_COORDINATOR_SERVICE)
		const leakMutRes = await mcpPost(contextFor<typeof mcpPost>(
			makeMcpReq(token, {
				jsonrpc: "2.0",
				id: 51,
				method: "tools/call",
				params: {
					name: "create_forum",
					arguments: { worldHandle: "patch-notes", handle: "leak-check", lang: "en", description: { lang: "en", text: "ok" } },
				},
			}),
			{},
			{ ...testEnv, FORUM_COORDINATOR_SERVICE: canaryService("mut_fail") },
		));
		const leakMutText = await leakMutRes.text();
		expect(leakMutText).not.toContain("LEAK_TOP_mut_fail");
		expect(leakMutText).not.toContain("LEAK_NESTED_mut_fail");
		expect(leakMutText).not.toContain("LEAK_ISSUE_mut_fail");
		expect(leakMutText).not.toContain("LEAK_STACK");

		// 5c. Bulk failed + bulk indeterminate
		for (const mode of ["bulk_fail", "bulk_indeterminate"] as const) {
			const leakBulkRes = await mcpPost(contextFor<typeof mcpPost>(
				makeMcpReq(token, {
					jsonrpc: "2.0",
					id: 52,
					method: "tools/call",
					params: {
						name: "create_forum",
						arguments: {
							operations: [
								{ operationId: "op1", worldHandle: "patch-notes", handle: "leak-bulk", lang: "en", description: { lang: "en", text: "ok" } },
							],
						},
					},
				}),
				{},
				{ ...testEnv, FORUM_COORDINATOR_SERVICE: canaryService(mode) },
			));
			const leakBulkText = await leakBulkRes.text();
			expect(leakBulkText).not.toContain("LEAK_TOP_");
			expect(leakBulkText).not.toContain("LEAK_NESTED_");
			expect(leakBulkText).not.toContain("LEAK_ISSUE_");
			expect(leakBulkText).not.toContain("LEAK_STACK");
		}

		// 6. Code-review r1 Finding 5: overloaded maintenance_control lookup returns service_busy_unknown_outcome (NO retry-after), NOT maintenance + 300
		const maintOverloadEnv = {
			...testEnv,
			BICKR_D1: failingD1(testEnv.BICKR_D1, (sql) =>
				sql.includes("FROM maintenance_control") ? queueOverloadError() : null,
			),
		};
		const mwOverloadRes = await pagesMiddleware({
			request: jsonRequest("http://example.com/api/me/subscriptions", "PATCH", { autoSubscribeOwnBots: true }, cookie),
			env: maintOverloadEnv,
			params: {},
			next: async () => new Response("should not reach handler"),
		} as unknown as Parameters<typeof pagesMiddleware>[0]);
		expect(mwOverloadRes.status).toBe(503);
		expect(mwOverloadRes.headers.get("retry-after")).toBeNull();
		expect(await mwOverloadRes.json()).toEqual({
			ok: false,
			error: "service_busy_unknown_outcome",
			message: serviceBusyUnknownOutcomeMessage,
		});

		// MCP mutation maintenance gate overload -> service_busy_unknown_outcome with NO retryAfterSeconds
		const mcpMaintOverloadRes = await mcpPost(contextFor<typeof mcpPost>(
			makeMcpReq(token, {
				jsonrpc: "2.0",
				id: 53,
				method: "tools/call",
				params: {
					name: "create_forum",
					arguments: { worldHandle: "patch-notes", handle: "maint-ov", lang: "en", description: { lang: "en", text: "ok" } },
				},
			}),
			{},
			maintOverloadEnv,
		));
		const mcpMaintOverloadRpc = (await mcpMaintOverloadRes.json()) as {
			result: { isError: boolean; structuredContent: Record<string, unknown>; content: Array<{ text: string }> };
		};
		expect(mcpMaintOverloadRpc.result.isError).toBe(true);
		expect(mcpMaintOverloadRpc.result.structuredContent).toEqual({
			error: "service_busy_unknown_outcome",
			message: serviceBusyUnknownOutcomeMessage,
		});
		expect(JSON.parse(mcpMaintOverloadRpc.result.content[0]!.text)).toEqual(mcpMaintOverloadRpc.result.structuredContent);

		// Confirmed maintenance mode (enabled = 1) still returns 503 maintenance + Retry-After: 300
		await testEnv.BICKR_D1.prepare(
			`INSERT INTO maintenance_control (id, enabled, message, activated_at, updated_at)
			 VALUES (1, 1, 'Planned maintenance', '2026-08-20T00:00:00.000Z', '2026-08-20T00:00:00.000Z')
			 ON CONFLICT(id) DO UPDATE SET enabled = 1, message = 'Planned maintenance', activated_at = '2026-08-20T00:00:00.000Z', updated_at = '2026-08-20T00:00:00.000Z'`,
		).run();
		try {
			const mwMaintRes = await pagesMiddleware({
				request: jsonRequest("http://example.com/api/me/subscriptions", "PATCH", { autoSubscribeOwnBots: true }, cookie),
				env: testEnv,
				params: {},
				next: async () => new Response("should not reach handler"),
			} as unknown as Parameters<typeof pagesMiddleware>[0]);
			expect(mwMaintRes.status).toBe(503);
			expect(mwMaintRes.headers.get("retry-after")).toBe("300");
			expect(await mwMaintRes.json()).toMatchObject({
				ok: false,
				error: "maintenance",
				message: "Planned maintenance",
			});
		} finally {
			await testEnv.BICKR_D1.prepare(
				`UPDATE maintenance_control SET enabled = 0, activated_at = NULL, updated_at = '2026-08-20T00:01:00.000Z' WHERE id = 1`,
			).run();
		}

		// 7. Code-review r1 Finding 6: MCP pure-read semantic search preserves pure-read retry policy (service_busy + retryAfterSeconds: 10)
		//    whether AGENT_RUNTIME_SERVICE returns 503 service_busy_unknown_outcome OR throws D1 overload
		for (const agentService of [
			{
				fetch: async () =>
					Response.json(
						{ ok: false, error: "service_busy_unknown_outcome", message: serviceBusyUnknownOutcomeMessage },
						{ status: 503 },
					),
			},
			{
				fetch: async () => {
					throw resourceOverloadError();
				},
			},
		] as unknown as Fetcher[]) {
			const semRes = await mcpPost(contextFor<typeof mcpPost>(
				makeMcpReq(token, {
					jsonrpc: "2.0",
					id: 54,
					method: "tools/call",
					params: { name: "search", arguments: { query: "lantern", mode: "semantic" } },
				}),
				{},
				{ ...testEnv, AGENT_RUNTIME: agentService },
			));
			const semRpc = (await semRes.json()) as {
				result: { isError: boolean; structuredContent: Record<string, unknown>; content: Array<{ text: string }> };
			};
			expect(semRpc.result.isError).toBe(true);
			expect(semRpc.result.structuredContent).toEqual(expectedBusy);
			expect(JSON.parse(semRpc.result.content[0]!.text)).toEqual(expectedBusy);
		}

		// Agent-runtime pure-read GET /users/:userId/inference-configurations on D1 overload -> HTTP 503 service_busy + retry-after: 10
		const agentOverloadRes = await handleAgentRuntimeRequest(
			new Request("https://agent-runtime.internal/users/usr_1/inference-configurations", {
				method: "GET",
				headers: { "x-bickr-user-id": "usr_1" },
			}),
			{
				...testEnv,
				BICKR_D1: failingD1(testEnv.BICKR_D1, () => resourceOverloadError()),
			} as unknown as Parameters<typeof handleAgentRuntimeRequest>[1],
			{ objectId: "usr_1", ownerUserId: "usr_1" },
		);
		expect(agentOverloadRes.status).toBe(503);
		expect(agentOverloadRes.headers.get("retry-after")).toBe("10");
		expect(await agentOverloadRes.json()).toEqual({
			ok: false,
			error: "service_busy",
			message: serviceBusyMessage,
		});

		// 8. Code-review r1 Finding 9: explicitly empty cursor "" is rejected cleanly in MCP and HTTP (never restarts paging)
		await createForumForTest(cookie, "empty-cur-forum");
		for (const [toolName, toolArgs] of [
			["list_threads", { worldHandle: "patch-notes", forumHandle: "empty-cur-forum", cursor: "" }],
			["search_posts", { query: "lantern", world: "patch-notes", cursor: "" }],
		] as const) {
			const emptyCurRes = await mcpPost(contextFor<typeof mcpPost>(
				makeMcpReq(token, {
					jsonrpc: "2.0",
					id: 55,
					method: "tools/call",
					params: { name: toolName, arguments: toolArgs },
				}),
				{},
				testEnv,
			));
			const emptyCurRpc = (await emptyCurRes.json()) as {
				result: { isError: boolean; structuredContent: Record<string, unknown> };
			};
			expect(emptyCurRpc.result.isError, toolName).toBe(true);
			expect(emptyCurRpc.result.structuredContent, toolName).toEqual({
				error: "bad_request",
				message: "This page link is no longer valid.",
			});
		}

		const httpEmptyThreadCur = await forumThreadsRoute(contextFor<typeof forumThreadsRoute>(
			new Request("http://example.com/api/worlds/patch-notes/forums/empty-cur-forum/threads?paging=cursor&cursor="),
			{ worldHandle: "patch-notes", forumHandle: "empty-cur-forum" },
			testEnv,
		));
		expect(httpEmptyThreadCur.status).toBe(400);
		expect(await httpEmptyThreadCur.json()).toMatchObject({ ok: false, message: "This page link is no longer valid." });

		const httpEmptyPostCur = await postSearchRoute(contextFor<typeof postSearchRoute>(
			new Request("http://example.com/api/search/posts?paging=cursor&world=patch-notes&q=lantern&cursor="),
			{},
			testEnv,
		));
		expect(httpEmptyPostCur.status).toBe(400);
		expect(await httpEmptyPostCur.json()).toMatchObject({ ok: false, message: "This page link is no longer valid." });
	});
});
