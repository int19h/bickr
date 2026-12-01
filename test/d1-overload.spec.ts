import { describe, expect, it } from "vitest";
import {
	createMcpAuthorizationCode,
	exchangeMcpAuthorizationCode,
	registerMcpClient,
} from "@bickr/shared/mcp-auth";
import { botServiceIssue } from "@bickr/shared/bot-service-issues";
import {
	internalServiceOverloadHeader,
	ServiceBusyError,
	serviceBusyMessage,
	serviceBusyUnknownOutcomeMessage,
} from "@bickr/shared/d1-errors";
import { classifyLifecycleFailure } from "@bickr/shared/entity-lifecycle";
import { repairObjectIndexes, requestObjectIndexRepair } from "@bickr/shared/index-repair";
import {
	decodeInternalServiceResponse,
	internalServiceAuthHeader,
	internalServiceUrl,
} from "@bickr/shared/internal-service";
import {
	MaintenanceControlUnavailableError,
	maintenanceFailureResponse,
	MaintenanceModeEnabledError,
} from "@bickr/shared/maintenance";
import { localizedText, type LanguageTag, type WorldSummary } from "@bickr/shared/model";
import { followBot } from "@bickr/shared/social";
import { kvKeys } from "@bickr/shared/storage";
import { RepositoryError } from "@bickr/shared/repository";
import { InputError } from "@bickr/shared/validation";
import {
	authCookie,
	contextFor,
	createBotForTest,
	createForumForTest,
	createThreadForTest,
	createWorldForTest,
	ExclusiveOperationQueue,
	jsonRequest,
	seedWorld,
	testEnv,
} from "./helpers/index-harness";
import { onRequestGet as postSearchRoute } from "../apps/web/functions/api/search/posts";
import { onRequestGet as forumThreadsRoute } from "../apps/web/functions/api/worlds/[worldHandle]/forums/[forumHandle]/threads";
import { onRequestGet as threadGetRoute } from "../apps/web/functions/api/worlds/[worldHandle]/forums/[forumHandle]/threads/[threadId]";
import { onRequestPatch as subscriptionsPatchRoute, onRequestPut as subscriptionsPutRoute } from "../apps/web/functions/api/me/subscriptions";
import { onRequestPost as notesListRoute } from "../apps/web/functions/api/me/bots/[botId]/notes/list";
import { onRequestPost as notesReadRoute } from "../apps/web/functions/api/me/bots/[botId]/notes/read";
import { onRequestPost as notesWriteRoute } from "../apps/web/functions/api/me/bots/[botId]/notes/write";
import { onRequest as runtimeMonitorRoute } from "../apps/web/functions/api/me/bots/[botId]/runtime/monitor";
import { onRequest as inferenceConfigsRoute } from "../apps/web/functions/api/me/inference-configurations/[[path]]";
import { onRequestPost as serviceProxyRoute } from "../apps/web/functions/api/__test__/service-proxy";
import { onRequest as pagesMiddleware } from "../apps/web/functions/_middleware";
import { onRequestPost as mcpPost } from "../apps/web/functions/mcp";
import { pageErrorResponse } from "../apps/web/functions/api/_errors";
import forumCoordinatorWorker, { handleForumCoordinatorRequest } from "../workers/forum-coordinator/src/index";
import { handleAgentRuntimeRequest, handleAgentRuntimeWorkerRequest } from "../workers/agent-runtime/src/routes";
import { BotRuntime, errorResponse as agentErrorResponse } from "../workers/agent-runtime/src/runtime/bot-runtime";
import { requestCoordinatorGovernanceDeletion } from "../workers/agent-runtime/src/lifecycle/common";
import { requestOwnerWorldMutation } from "../workers/agent-runtime/src/lifecycle/world";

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

		// 9. Code-review r2 Finding 4: classify typed committed issues BEFORE public projection (bulk & singleton),
		//    keeping ONLY declared public fields/parameters and stripping private markers at every level!
		let r2OpIndex = 0;
		const r2OutcomeService = {
			fetch: async () => {
				r2OpIndex += 1;
				if (r2OpIndex === 1) {
					// Known commit with private markers on top level, details, botIssue, and parameters
					return Response.json({
						ok: false,
						error: "server_error",
						message: "The mutation committed, but its result is unavailable.",
						internalTop: "LEAK_COMMIT_TOP",
						details: {
							internalDetails: "LEAK_COMMIT_DETAILS",
							botIssue: {
								key: "issue.service.mutationReceiptUnavailableInThread",
								parameters: { threadRef: "t/thr_committed_1", secretParam: "LEAK_COMMIT_PARAM" },
								internalIssueField: "LEAK_COMMIT_ISSUE",
							},
						},
					}, { status: 503 });
				}
				if (r2OpIndex === 2) {
					// Refused repository outcome with declared parameters + private markers
					return Response.json({
						ok: false,
						error: "conflict",
						message: "A thread with that title already exists.",
						internalTop: "LEAK_REFUSED_TOP",
						details: {
							botIssue: {
								key: "issue.service.duplicateTitle",
								parameters: {
									title: "Existing",
									forumRef: "f/general",
									threadRef: "t/thr_existing",
									secretParam: "LEAK_REFUSED_PARAM",
								},
								internalIssueField: "LEAK_REFUSED_ISSUE",
							},
						},
					}, { status: 409 });
				}
				// Unknown outcome (overload) + private markers
				return Response.json({
					ok: false,
					error: "service_busy_unknown_outcome",
					message: serviceBusyUnknownOutcomeMessage,
					internalTop: "LEAK_UNKNOWN_TOP",
					details: { internalDetails: "LEAK_UNKNOWN_DETAILS" },
				}, { status: 503 });
			},
		} as unknown as Fetcher;

		const r2BulkRes = await mcpPost(contextFor<typeof mcpPost>(
			makeMcpReq(token, {
				jsonrpc: "2.0",
				id: 60,
				method: "tools/call",
				params: {
					name: "create_forum",
					arguments: {
						operations: [
							{ operationId: "op_commit", worldHandle: "patch-notes", handle: "f-commit", lang: "en", description: { lang: "en", text: "ok" } },
							{ operationId: "op_refuse", worldHandle: "patch-notes", handle: "f-refuse", lang: "en", description: { lang: "en", text: "ok" } },
							{ operationId: "op_indet", worldHandle: "patch-notes", handle: "f-indet", lang: "en", description: { lang: "en", text: "ok" } },
						],
					},
				},
			}),
			{},
			{ ...testEnv, FORUM_COORDINATOR_SERVICE: r2OutcomeService },
		));
		const r2BulkRaw = await r2BulkRes.text();
		expect(r2BulkRaw).not.toContain("LEAK_");
		const r2BulkRpc = JSON.parse(r2BulkRaw) as {
			result: {
				isError?: boolean;
				structuredContent: {
					succeeded: number;
					failed: number;
					indeterminate: number;
					results: Array<Record<string, unknown>>;
				};
				content: Array<{ text: string }>;
			};
		};
		expect(r2BulkRpc.result.isError).toBeUndefined();
		expect(r2BulkRpc.result.structuredContent).toEqual({
			succeeded: 1,
			failed: 1,
			indeterminate: 1,
			results: [
				{
					operationId: "op_commit",
					status: "succeeded",
					result: null,
					resultWarning: {
						kind: "committed_result_unavailable",
						error: "server_error",
						message: "The mutation committed, but its result is unavailable.",
						issue: {
							key: "issue.service.mutationReceiptUnavailableInThread",
							parameters: { threadRef: "t/thr_committed_1" },
						},
					},
				},
				{
					operationId: "op_refuse",
					status: "failed",
					error: {
						ok: false,
						error: "conflict",
						message: "A thread with that title already exists.",
						issue: {
							key: "issue.service.duplicateTitle",
							parameters: {
								title: "Existing",
								forumRef: "f/general",
								threadRef: "t/thr_existing",
							},
						},
					},
				},
				{
					operationId: "op_indet",
					status: "indeterminate",
					error: {
						error: "service_busy_unknown_outcome",
						message: serviceBusyUnknownOutcomeMessage,
					},
				},
			],
		});
		expect(JSON.parse(r2BulkRpc.result.content[0]!.text)).toEqual(r2BulkRpc.result.structuredContent);

		// Singleton known commit: NOT isError, returns bounded resultWarning with declared issue and zero leaks
		r2OpIndex = 0;
		const r2SingletonRes = await mcpPost(contextFor<typeof mcpPost>(
			makeMcpReq(token, {
				jsonrpc: "2.0",
				id: 61,
				method: "tools/call",
				params: {
					name: "create_forum",
					arguments: { worldHandle: "patch-notes", handle: "f-single-commit", lang: "en", description: { lang: "en", text: "ok" } },
				},
			}),
			{},
			{ ...testEnv, FORUM_COORDINATOR_SERVICE: r2OutcomeService },
		));
		const r2SingletonRaw = await r2SingletonRes.text();
		expect(r2SingletonRaw).not.toContain("LEAK_");
		const r2SingletonRpc = JSON.parse(r2SingletonRaw) as {
			result: { isError?: boolean; structuredContent: Record<string, unknown>; content: Array<{ text: string }> };
		};
		expect(r2SingletonRpc.result.isError).toBeUndefined();
		expect(r2SingletonRpc.result.structuredContent).toEqual({
			result: null,
			resultWarning: {
				kind: "committed_result_unavailable",
				error: "server_error",
				message: "The mutation committed, but its result is unavailable.",
				issue: {
					key: "issue.service.mutationReceiptUnavailableInThread",
					parameters: { threadRef: "t/thr_committed_1" },
				},
			},
		});
		expect(JSON.parse(r2SingletonRpc.result.content[0]!.text)).toEqual(r2SingletonRpc.result.structuredContent);

		// 10. Code-review r2 Finding 7: registered agent-runtime routes declare pureRead on the route itself
		//     (including read-only POST get-inference-consumer-annotations) and use it in BOTH outer Worker and inner DO!
		const overloadedAgentEnv = {
			...testEnv,
			INTERNAL_SERVICE_SECRET: "test-secret",
			BICKR_D1: failingD1(testEnv.BICKR_D1, () => resourceOverloadError()),
			USER_BOTS: {
				idFromName: (id: string) => id as unknown as DurableObjectId,
				get: (id: DurableObjectId) => ({
					fetch: (req: Request) =>
						handleAgentRuntimeRequest(
							req,
							{
								...testEnv,
								INTERNAL_SERVICE_SECRET: "test-secret",
								BICKR_D1: failingD1(testEnv.BICKR_D1, () => resourceOverloadError()),
							} as unknown as Parameters<typeof handleAgentRuntimeRequest>[1],
							{ objectId: String(id), ownerUserId: String(id) },
						),
				}),
			} as unknown as DurableObjectNamespace,
		};

		// 10a. POST /users/usr_1/inference-consumers/annotations (read-only POST) -> 503 service_busy + retry-after: 10
		const annotationsOverloadRes = await handleAgentRuntimeWorkerRequest(
			new Request(internalServiceUrl("/users/usr_1/inference-consumers/annotations"), {
				method: "POST",
				headers: {
					"content-type": "application/json",
					[internalServiceAuthHeader]: "test-secret",
					"x-bickr-user-id": "usr_1",
				},
				body: JSON.stringify({ accountDefault: true }),
			}),
			overloadedAgentEnv as unknown as Parameters<typeof handleAgentRuntimeWorkerRequest>[1],
		);
		expect(annotationsOverloadRes.status).toBe(503);
		expect(annotationsOverloadRes.headers.get("retry-after")).toBe("10");
		expect(await annotationsOverloadRes.json()).toEqual({
			ok: false,
			error: "service_busy",
			message: serviceBusyMessage,
		});

		// 10b. GET parent-candidates & GET translation annotation -> 503 service_busy + retry-after: 10
		for (const pureReadPath of [
			"/users/usr_1/inference-configurations/cfg_1/parent-candidates",
			"/users/usr_1/inference-translation/annotation",
		]) {
			const res = await handleAgentRuntimeWorkerRequest(
				new Request(internalServiceUrl(pureReadPath), {
					method: "GET",
					headers: {
						[internalServiceAuthHeader]: "test-secret",
						"x-bickr-user-id": "usr_1",
					},
				}),
				overloadedAgentEnv as unknown as Parameters<typeof handleAgentRuntimeWorkerRequest>[1],
			);
			expect(res.status, pureReadPath).toBe(503);
			expect(res.headers.get("retry-after"), pureReadPath).toBe("10");
			expect(await res.json(), pureReadPath).toEqual({
				ok: false,
				error: "service_busy",
				message: serviceBusyMessage,
			});
		}

		// 10c. Mutating POST /users/usr_1/inference-configurations -> 503 service_busy_unknown_outcome, NO retry-after
		const mutateAgentOverloadRes = await handleAgentRuntimeWorkerRequest(
			new Request(internalServiceUrl("/users/usr_1/inference-configurations"), {
				method: "POST",
				headers: {
					"content-type": "application/json",
					[internalServiceAuthHeader]: "test-secret",
					"x-bickr-user-id": "usr_1",
				},
				body: JSON.stringify({}),
			}),
			overloadedAgentEnv as unknown as Parameters<typeof handleAgentRuntimeWorkerRequest>[1],
		);
		expect(mutateAgentOverloadRes.status).toBe(503);
		expect(mutateAgentOverloadRes.headers.get("retry-after")).toBeNull();
		expect(await mutateAgentOverloadRes.json()).toEqual({
			ok: false,
			error: "service_busy_unknown_outcome",
			message: serviceBusyUnknownOutcomeMessage,
		});
	});

	it("Code-review r2 Finding 5: every coordinator service adapter uses the shared typed response decoder and preserves overload and repository outcomes", async () => {
		const cookie = await authCookie();
		await seedWorld(cookie);
		const forum = await createForumForTest(cookie, "adapter-overload");
		const bot = await createBotForTest(cookie, "adapter-bot");
		const thread = await createThreadForTest(forum.id, bot.id, "Adapter Thread", "Body text.");

		const overloadResponse = () =>
			Response.json(
				{
					ok: false,
					error: "service_busy_unknown_outcome",
					message: serviceBusyUnknownOutcomeMessage,
				},
				{ status: 503 },
			);
		const overloadFetcher = { fetch: async () => overloadResponse() };
		const overloadNamespace = {
			idFromName: (id: string) => id as unknown as DurableObjectId,
			idFromString: (id: string) => id as unknown as DurableObjectId,
			get: () => overloadFetcher,
		} as unknown as DurableObjectNamespace;

		// 1. Shared decoder preserves typed RepositoryError + botIssue AND ServiceBusyError
		const anyData = (data: unknown) => (data && typeof data === "object" ? data : null);
		await expect(
			decodeInternalServiceResponse(
				Response.json(
					{
						ok: false,
						error: "conflict",
						message: "Already taken",
						details: { botIssue: botServiceIssue("issue.service.forumReadOnly", {}) },
					},
					{ status: 409 },
				),
				"fallback",
				{ parseData: anyData },
			),
		).rejects.toMatchObject({
			name: "RepositoryError",
			code: "conflict",
			status: 409,
			details: { botIssue: { key: "issue.service.forumReadOnly", parameters: {} } },
		});
		await expect(
			decodeInternalServiceResponse(overloadResponse(), "fallback", { parseData: anyData }),
		).rejects.toBeInstanceOf(ServiceBusyError);

		// 2. requestObjectIndexRepair preserves ServiceBusyError
		await expect(
			requestObjectIndexRepair(overloadFetcher, "test-secret", {
				entityType: "thread",
				id: thread.id,
				documentUpdatedAt: "2026-08-20T00:00:00.000Z",
			}),
		).rejects.toBeInstanceOf(ServiceBusyError);

		const workerEnv = {
			BICKR_D1: testEnv.BICKR_D1,
			BICKR_KV: testEnv.BICKR_KV,
			FORUM_COORDINATOR: overloadNamespace,
			WORLD_COORDINATOR: overloadNamespace,
			AGENT_RUNTIME_SERVICE: overloadFetcher as unknown as Fetcher,
			INTERNAL_SERVICE_SECRET: "test-secret",
		} as unknown as Parameters<typeof forumCoordinatorWorker.fetch>[1];

		// 3. Account index repair (user) preserves HTTP 503 service_busy_unknown_outcome (NOT 500)
		const acctRepairRes = await forumCoordinatorWorker.fetch(
			new Request(internalServiceUrl("/maintenance/indexes/user/usr_1"), {
				method: "POST",
				headers: {
					"content-type": "application/json",
					[internalServiceAuthHeader]: "test-secret",
				},
				body: JSON.stringify({ documentUpdatedAt: "2026-08-20T00:00:00.000Z" }),
			}) as never,
			workerEnv,
		);
		expect(acctRepairRes.status).toBe(503);
		expect(await acctRepairRes.json()).toEqual({
			ok: false,
			error: "service_busy_unknown_outcome",
			message: serviceBusyUnknownOutcomeMessage,
		});

		// 4. Thread normalization sweep preserves HTTP 503 service_busy_unknown_outcome (NOT 500)
		//    Mark stored thread document with legacy schemaVersion = 1 so the sweep actually calls requestThreadNormalization!
		const threadKey = `v1:thread:${thread.id}`;
		const rawThread = JSON.parse((await testEnv.BICKR_KV.get(threadKey))!) as Record<string, unknown>;
		rawThread.schemaVersion = 1;
		rawThread.updatedAt = "2026-01-01T00:00:00.000Z";
		await testEnv.BICKR_KV.put(threadKey, JSON.stringify(rawThread));
		const normRes = await forumCoordinatorWorker.fetch(
			new Request(internalServiceUrl("/maintenance/kv-normalize-sweep"), {
				method: "POST",
				headers: {
					"content-type": "application/json",
					[internalServiceAuthHeader]: "test-secret",
				},
				body: JSON.stringify({ entityType: "thread", maxRowsPerRun: 10, maxWritesPerRun: 10 }),
			}) as never,
			workerEnv,
		);
		expect(normRes.status).toBe(503);
		expect(await normRes.json()).toEqual({
			ok: false,
			error: "service_busy_unknown_outcome",
			message: serviceBusyUnknownOutcomeMessage,
		});

		// 5. Forum deletion cascading to thread soft-deletion preserves HTTP 503 service_busy_unknown_outcome
		const forumOwnerRow = (await testEnv.BICKR_D1.prepare(
			`SELECT created_by_user_id AS ownerId FROM forums_index WHERE forum_id = ? LIMIT 1`,
		).bind(forum.id).first<{ ownerId: string }>())!;
		const forumDelRes = await handleForumCoordinatorRequest(
			new Request(internalServiceUrl(`/worlds/patch-notes/forums/${forum.handle}`), {
				method: "DELETE",
				headers: {
					[internalServiceAuthHeader]: "test-secret",
					"x-bickr-user-id": forumOwnerRow.ownerId,
				},
			}),
			{
				BICKR_D1: testEnv.BICKR_D1,
				BICKR_KV: testEnv.BICKR_KV,
				FORUM_COORDINATOR: overloadNamespace,
				WORLD_COORDINATOR: overloadNamespace,
				INTERNAL_SERVICE_SECRET: "test-secret",
			} as unknown as Parameters<typeof handleForumCoordinatorRequest>[1],
			{ objectId: forum.id, queue: new ExclusiveOperationQueue() },
		);
		expect(forumDelRes.status).toBe(503);
		expect(await forumDelRes.json()).toEqual({
			ok: false,
			error: "service_busy_unknown_outcome",
			message: serviceBusyUnknownOutcomeMessage,
		});

		// 6. World deletion cascading to forum soft-deletion preserves HTTP 503 service_busy_unknown_outcome
		await createWorldForTest(cookie, "adapter-world", "Adapter World");
		const worldRow = (await testEnv.BICKR_D1.prepare(
			`SELECT world_id AS id, created_by_user_id AS ownerId FROM worlds_index WHERE handle = 'adapter-world' LIMIT 1`,
		).first<{ id: string; ownerId: string }>())!;
		const worldDelRes = await handleForumCoordinatorRequest(
			new Request(internalServiceUrl("/worlds/adapter-world"), {
				method: "DELETE",
				headers: {
					[internalServiceAuthHeader]: "test-secret",
					"x-bickr-user-coordinator": "1",
					"x-bickr-user-id": worldRow.ownerId,
				},
			}),
			{
				BICKR_D1: testEnv.BICKR_D1,
				BICKR_KV: testEnv.BICKR_KV,
				FORUM_COORDINATOR: overloadNamespace,
				WORLD_COORDINATOR: overloadNamespace,
				INTERNAL_SERVICE_SECRET: "test-secret",
			} as unknown as Parameters<typeof handleForumCoordinatorRequest>[1],
			{ objectId: worldRow.id, queue: new ExclusiveOperationQueue() },
		);
		expect(worldDelRes.status).toBe(503);
		expect(await worldDelRes.json()).toEqual({
			ok: false,
			error: "service_busy_unknown_outcome",
			message: serviceBusyUnknownOutcomeMessage,
		});
	});

	it("Code-review r3 Findings 1, 3, 4, 5, and 7: strict service decoding, MCP thrown vs returned outcomes, maintenance/issue projection, BotRuntime read policy, and lifecycle failure classification", async () => {
		const cookie = await authCookie();
		await seedWorld(cookie);
		const bot = await createBotForTest(cookie, "r3-bot");
		const worldId = await seededWorldId();

		// Finding 1a: Object index repair receiving HTTP 200 invalid JSON or HTTP 204 returns HTTP 502 (never 200 error body or 204 TypeError)
		for (const malformedResponse of [
			() => new Response("{not-json", { status: 200, headers: { "content-type": "application/json" } }),
			() => new Response(null, { status: 204 }),
		]) {
			const malformedFetcher = { fetch: async () => malformedResponse() };
			const res = await forumCoordinatorWorker.fetch(
				new Request(internalServiceUrl("/maintenance/indexes/user/usr_1"), {
					method: "POST",
					headers: {
						"content-type": "application/json",
						[internalServiceAuthHeader]: "test-secret",
					},
					body: JSON.stringify({ documentUpdatedAt: "2026-08-20T00:00:00.000Z" }),
				}) as never,
				{
					BICKR_D1: testEnv.BICKR_D1,
					BICKR_KV: testEnv.BICKR_KV,
					AGENT_RUNTIME_SERVICE: malformedFetcher as unknown as Fetcher,
					INTERNAL_SERVICE_SECRET: "test-secret",
				} as unknown as Parameters<typeof forumCoordinatorWorker.fetch>[1],
			);
			expect(res.status).toBe(502);
			expect(await res.json()).toMatchObject({ ok: false, error: "server_error" });
		}

		// Finding 1b: World lifecycle decoder rejects truncated HTTP 200 JSON with 502 server_error (never 400 InputError blaming owner)
		await expect(
			requestOwnerWorldMutation(
				{
					env: {
						...testEnv,
						INTERNAL_SERVICE_SECRET: "test-secret",
						FORUM_COORDINATOR_SERVICE: {
							fetch: async () => new Response('{"ok":true,"data":', { status: 200, headers: { "content-type": "application/json" } }),
						} as unknown as Fetcher,
					} as unknown as Parameters<typeof requestOwnerWorldMutation>[0]["env"],
					coordinator: { objectId: "usr_owner" },
				},
				worldId,
				"usr_owner",
				{ kind: "bot_group_delete", worldHandle: "patch-notes", groupId: "grp_1" },
			),
		).rejects.toMatchObject({ name: "RepositoryError", code: "server_error", status: 502 });

		// Finding 1c: Account governance deletion rejects empty HTTP 200 without forum payload with 502 server_error
		await expect(
			requestCoordinatorGovernanceDeletion(
				{
					INTERNAL_SERVICE_SECRET: "test-secret",
					FORUM_COORDINATOR_SERVICE: {
						fetch: async () => Response.json({ ok: true, data: {} }, { status: 200 }),
					} as unknown as Fetcher,
				},
				"/worlds/patch-notes/forums/general",
				"usr_owner",
			),
		).rejects.toMatchObject({ name: "RepositoryError", code: "server_error", status: 502 });

		// Finding 4a: Maintenance reason (maintenanceUnavailable vs maintenanceEnabled) survives decodeInternalServiceResponse AND governance deletion -> agentErrorResponse
		const unavailRes = maintenanceFailureResponse(new MaintenanceControlUnavailableError("control unreadable"));
		const enabledRes = maintenanceFailureResponse(
			new MaintenanceModeEnabledError({ enabled: true, message: "Scheduled maintenance.", activatedAt: null, updatedAt: "2026-11-30T00:00:00.000Z" }),
		);
		let caughtUnavail: unknown;
		try {
			await requestCoordinatorGovernanceDeletion(
				{
					INTERNAL_SERVICE_SECRET: "test-secret",
					FORUM_COORDINATOR_SERVICE: { fetch: async () => unavailRes.clone() } as unknown as Fetcher,
				},
				"/worlds/patch-notes/forums/general",
				"usr_owner",
			);
		} catch (error) {
			caughtUnavail = error;
		}
		expect(caughtUnavail).toBeInstanceOf(MaintenanceControlUnavailableError);
		const forwardedUnavail = agentErrorResponse(caughtUnavail, { pureRead: false });
		expect(forwardedUnavail.status).toBe(503);
		expect(await forwardedUnavail.json()).toMatchObject({
			ok: false,
			error: "maintenance",
			details: { botIssue: { key: "issue.service.maintenanceUnavailable", parameters: {} } },
		});

		let caughtEnabled: unknown;
		try {
			await requestCoordinatorGovernanceDeletion(
				{
					INTERNAL_SERVICE_SECRET: "test-secret",
					FORUM_COORDINATOR_SERVICE: { fetch: async () => enabledRes.clone() } as unknown as Fetcher,
				},
				"/worlds/patch-notes/forums/general",
				"usr_owner",
			);
		} catch (error) {
			caughtEnabled = error;
		}
		expect(caughtEnabled).toBeInstanceOf(MaintenanceModeEnabledError);
		const forwardedEnabled = agentErrorResponse(caughtEnabled, { pureRead: false });
		expect(forwardedEnabled.status).toBe(503);
		expect(await forwardedEnabled.json()).toMatchObject({
			ok: false,
			error: "maintenance",
			details: { botIssue: { key: "issue.service.maintenanceEnabled", parameters: {} } },
		});

		// Finding 4b: Committed issue with extra private fields on botIssue and parameters survives decoding with private fields dropped
		let caughtCommitted: unknown;
		try {
			await decodeInternalServiceResponse(
				Response.json(
					{
						ok: false,
						error: "not_found",
						message: "The mutation succeeded, but its result was deleted.",
						details: {
							botIssue: {
								key: "issue.service.mutationResultDeletedInThread",
								parameters: { threadRef: "t/thr_r3_1", privateParam: "LEAK_PARAM" },
								privateTop: "LEAK_TOP",
							},
						},
					},
					{ status: 410 },
				),
				"fallback",
				{ parseData: (d) => (d && typeof d === "object" ? d : null) },
			);
		} catch (error) {
			caughtCommitted = error;
		}
		expect(caughtCommitted).toBeInstanceOf(RepositoryError);
		expect(JSON.stringify((caughtCommitted as RepositoryError).details)).not.toContain("LEAK_");
		expect((caughtCommitted as RepositoryError).details).toEqual({
			botIssue: {
				key: "issue.service.mutationResultDeletedInThread",
				parameters: { threadRef: "t/thr_r3_1" },
			},
		});

		// Finding 3: MCP bulk classifies thrown refusal (missing forum), thrown commit (with stripped private field), and thrown unknown/overload consistently with returned outcomes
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
		const missingForumBulkRes = await mcpPost(contextFor<typeof mcpPost>(
			makeMcpReq(token, {
				jsonrpc: "2.0",
				id: 70,
				method: "tools/call",
				params: {
					name: "create_thread",
					arguments: {
						operations: [
							{
								operationId: "op_missing_forum",
								worldHandle: "patch-notes",
								forumHandle: "no-such-forum-r3",
								botId: bot.id,
								title: { lang: "en", text: "Hello" },
								body: { lang: "en", text: "Body" },
							},
						],
					},
				},
			}),
			{},
			{ ...testEnv },
		));
		const missingForumRpc = await missingForumBulkRes.json() as {
			result: {
				structuredContent: {
					succeeded: number;
					failed: number;
					indeterminate: number;
					results: Array<Record<string, unknown>>;
				};
			};
		};
		expect(missingForumRpc.result.structuredContent).toMatchObject({
			succeeded: 0,
			failed: 1,
			indeterminate: 0,
		});
		expect(missingForumRpc.result.structuredContent.results[0]).toEqual({
			operationId: "op_missing_forum",
			status: "failed",
			error: {
				error: "not_found",
				message: "Forum not found.",
				issue: {
					key: "issue.service.forumMissing",
					parameters: {},
				},
			},
		});

		// Thrown committed issue (decoded through decodeInternalServiceResponse from a response with extra private fields),
		// thrown unknown error, and thrown ServiceBusyError in one bulk call
		let thrownOpIdx = 0;
		const thrownService = {
			fetch: async () => {
				thrownOpIdx += 1;
				if (thrownOpIdx === 1) {
					throw caughtCommitted;
				}
				if (thrownOpIdx === 2) {
					throw new Error("socket hang up");
				}
				throw new ServiceBusyError("service_busy_unknown_outcome", serviceBusyUnknownOutcomeMessage);
			},
		} as unknown as Fetcher;
		const thrownBulkRes = await mcpPost(contextFor<typeof mcpPost>(
			makeMcpReq(token, {
				jsonrpc: "2.0",
				id: 71,
				method: "tools/call",
				params: {
					name: "create_forum",
					arguments: {
						operations: [
							{ operationId: "op_thrown_commit", worldHandle: "patch-notes", handle: "f-r3-1", lang: "en", description: { lang: "en", text: "a" } },
							{ operationId: "op_thrown_unknown", worldHandle: "patch-notes", handle: "f-r3-2", lang: "en", description: { lang: "en", text: "b" } },
							{ operationId: "op_thrown_busy", worldHandle: "patch-notes", handle: "f-r3-3", lang: "en", description: { lang: "en", text: "c" } },
						],
					},
				},
			}),
			{},
			{ ...testEnv, FORUM_COORDINATOR_SERVICE: thrownService },
		));
		const thrownBulkRaw = await thrownBulkRes.text();
		expect(thrownBulkRaw).not.toContain("LEAK_");
		const thrownBulkRpc = JSON.parse(thrownBulkRaw) as {
			result: {
				structuredContent: {
					succeeded: number;
					failed: number;
					indeterminate: number;
					results: Array<Record<string, unknown>>;
				};
			};
		};
		expect(thrownBulkRpc.result.structuredContent).toMatchObject({
			succeeded: 1,
			failed: 0,
			indeterminate: 2,
		});
		expect(thrownBulkRpc.result.structuredContent.results[0]).toMatchObject({
			operationId: "op_thrown_commit",
			status: "succeeded",
			result: null,
			resultWarning: {
				kind: "committed_result_unavailable",
				issue: {
					key: "issue.service.mutationResultDeletedInThread",
					parameters: { threadRef: "t/thr_r3_1" },
				},
			},
		});
		expect(thrownBulkRpc.result.structuredContent.results[1]).toMatchObject({
			operationId: "op_thrown_unknown",
			status: "indeterminate",
		});
		expect(thrownBulkRpc.result.structuredContent.results[2]).toMatchObject({
			operationId: "op_thrown_busy",
			status: "indeterminate",
			error: {
				error: "service_busy_unknown_outcome",
				message: serviceBusyUnknownOutcomeMessage,
			},
		});

		// Finding 5: BotRuntime wildcard routes apply explicit pureRead policy identically at BOTH outer Worker and inner DO
		const overloadedD1 = failingD1(testEnv.BICKR_D1, () => resourceOverloadError());
		const outerBotEnv = {
			...testEnv,
			INTERNAL_SERVICE_SECRET: "test-secret",
			BICKR_D1: testEnv.BICKR_D1,
			BOT_RUNTIME: {
				idFromName: (id: string) => id as unknown as DurableObjectId,
				get: () => ({
					fetch: async () => {
						throw resourceOverloadError();
					},
				}),
			} as unknown as DurableObjectNamespace,
		};
		const makeInnerBotRuntime = () => {
			const runtime = Object.create(BotRuntime.prototype) as BotRuntime;
			Object.assign(runtime, {
				env: {
					...testEnv,
					INTERNAL_SERVICE_SECRET: "test-secret",
					BICKR_D1: overloadedD1,
				},
				state: {},
			});
			return runtime;
		};
		const botReq = (path: string, method = "GET") =>
			new Request(internalServiceUrl(path), {
				method,
				headers: {
					[internalServiceAuthHeader]: "test-secret",
					"x-bickr-user-id": "usr_owner",
				},
			});

		// 5a. Declared pure read GET /bots/:id/status -> service_busy + Retry-After: 10 at BOTH boundaries
		for (const res of [
			await handleAgentRuntimeWorkerRequest(botReq(`/bots/${bot.id}/status`), outerBotEnv as unknown as Parameters<typeof handleAgentRuntimeWorkerRequest>[1]),
			await makeInnerBotRuntime().fetch(botReq(`/bots/${bot.id}/status`)),
		]) {
			expect(res.status).toBe(503);
			expect(res.headers.get("retry-after")).toBe("10");
			expect(await res.json()).toEqual({
				ok: false,
				error: "service_busy",
				message: serviceBusyMessage,
			});
		}

		// 5b. Side-effecting GET /bots/:id/monitor and undeclared GET /bots/:id/unknown -> neutral service_busy_unknown_outcome (NO Retry-After) at BOTH boundaries
		for (const path of [`/bots/${bot.id}/monitor`, `/bots/${bot.id}/unknown`]) {
			const outerRes = await handleAgentRuntimeWorkerRequest(
				botReq(path),
				outerBotEnv as unknown as Parameters<typeof handleAgentRuntimeWorkerRequest>[1],
			);
			expect(outerRes.status, `outer ${path}`).toBe(503);
			expect(outerRes.headers.get("retry-after"), `outer ${path}`).toBeNull();
			expect(await outerRes.json(), `outer ${path}`).toEqual({
				ok: false,
				error: "service_busy_unknown_outcome",
				message: serviceBusyUnknownOutcomeMessage,
			});
		}
		const innerMonitorRes = await makeInnerBotRuntime().fetch(botReq(`/bots/${bot.id}/monitor`));
		expect(innerMonitorRes.status).toBe(503);
		expect(innerMonitorRes.headers.get("retry-after")).toBeNull();
		expect(await innerMonitorRes.json()).toEqual({
			ok: false,
			error: "service_busy_unknown_outcome",
			message: serviceBusyUnknownOutcomeMessage,
		});

		// Finding 7: classifyLifecycleFailure maps ServiceBusyError, D1 overload, and maintenance errors to external_retryable with stable codes
		expect(classifyLifecycleFailure(new ServiceBusyError("service_busy_unknown_outcome", serviceBusyUnknownOutcomeMessage))).toEqual({
			category: "external_retryable",
			code: "service_busy_unknown_outcome",
			retryable: true,
		});
		expect(classifyLifecycleFailure(new ServiceBusyError("service_busy", serviceBusyMessage))).toEqual({
			category: "external_retryable",
			code: "service_busy",
			retryable: true,
		});
		expect(classifyLifecycleFailure(resourceOverloadError())).toEqual({
			category: "external_retryable",
			code: "service_busy_unknown_outcome",
			retryable: true,
		});
		expect(classifyLifecycleFailure(new MaintenanceControlUnavailableError("control unavailable"))).toEqual({
			category: "external_retryable",
			code: "maintenance",
			retryable: true,
		});
	});

	it("Code-review r4 Findings 1, 2, 4, and 5: unified MCP outcome rule, InputError formatting, committed rename follow-ups, strict acknowledgment/identity validation, and pure-read note POSTs", async () => {
		const cookie = await authCookie();
		await seedWorld(cookie);
		const worldId = await seededWorldId();
		const forum = await createForumForTest(cookie, "r4-forum");
		const bot = await createBotForTest(cookie, "r4-bot");
		const threadA = await createThreadForTest(forum.id, bot.id, "Thread A", "Body A");
		const threadB = await createThreadForTest(forum.id, bot.id, "Thread B", "Body B");
		const token = await issueValidMcpToken(["bickr.read", "bickr.write"]);
		const makeMcpReq = (body: unknown) =>
			new Request("https://bickr.social/mcp", {
				method: "POST",
				headers: {
					authorization: `Bearer ${token}`,
					"content-type": "application/json",
				},
				body: JSON.stringify(body),
			});

		// Finding 1a + Finding 5: Pre-dispatch validation errors (update_profile "!", mark_notifications_read invalid anchor)
		// send ZERO service requests and report failed (refusal) with public code "bad_request" (never "InputError" or indeterminate).
		let profileCalls = 0;
		const countingAgentService = {
			fetch: async () => {
				profileCalls += 1;
				return Response.json({ ok: true, data: {} });
			},
		} as unknown as Fetcher;
		const invalidProfileRes = await mcpPost(contextFor<typeof mcpPost>(
			makeMcpReq({
				jsonrpc: "2.0",
				id: 80,
				method: "tools/call",
				params: {
					name: "update_profile",
					arguments: {
						operations: [{ operationId: "op_bad_handle", handle: "!" }],
					},
				},
			}),
			{},
			{ ...testEnv, AGENT_RUNTIME: countingAgentService },
		));
		expect(profileCalls).toBe(0);
		const invalidProfileRpc = await invalidProfileRes.json() as {
			result: {
				structuredContent: {
					succeeded: number;
					failed: number;
					indeterminate: number;
					results: Array<{ operationId: string; status: string; error?: Record<string, unknown> }>;
				};
				content: Array<{ text: string }>;
			};
		};
		expect(invalidProfileRpc.result.structuredContent).toMatchObject({ succeeded: 0, failed: 1, indeterminate: 0 });
		expect(invalidProfileRpc.result.structuredContent.results[0]).toMatchObject({
			operationId: "op_bad_handle",
			status: "failed",
			error: { error: "bad_request" },
		});
		expect(JSON.parse(invalidProfileRpc.result.content[0]!.text)).toEqual(invalidProfileRpc.result.structuredContent);

		const invalidAnchorRes = await mcpPost(contextFor<typeof mcpPost>(
			makeMcpReq({
				jsonrpc: "2.0",
				id: 81,
				method: "tools/call",
				params: {
					name: "mark_notifications_read",
					arguments: {
						operations: [{ operationId: "op_bad_anchor", anchorNotificationId: "ntf_1", anchorCreatedAt: "not-a-date" }],
					},
				},
			}),
			{},
			{ ...testEnv },
		));
		const invalidAnchorRpc = await invalidAnchorRes.json() as {
			result: {
				structuredContent: {
					succeeded: number;
					failed: number;
					indeterminate: number;
					results: Array<{ operationId: string; status: string; error?: Record<string, unknown> }>;
				};
			};
		};
		expect(invalidAnchorRpc.result.structuredContent).toMatchObject({ succeeded: 0, failed: 1, indeterminate: 0 });
		expect(invalidAnchorRpc.result.structuredContent.results[0]).toMatchObject({
			operationId: "op_bad_anchor",
			status: "failed",
			error: { error: "bad_request" },
		});

		// Finding 5: Thrown InputError with a declared botIssue formats as bad_request + issue in BOTH channels
		const textRequiredRes = await mcpPost(contextFor<typeof mcpPost>(
			makeMcpReq({
				jsonrpc: "2.0",
				id: 82,
				method: "tools/call",
				params: {
					name: "create_forum",
					arguments: {
						operations: [{ operationId: "op_text_req", worldHandle: "patch-notes", handle: "f-r4-txt", lang: "en", description: { lang: "en", text: "ok" } }],
					},
				},
			}),
			{},
			{
				...testEnv,
				FORUM_COORDINATOR_SERVICE: {
					fetch: async () => {
						throw new InputError("body.text is required.", botServiceIssue("issue.service.textRequired", { field: "body.text" }));
					},
				} as unknown as Fetcher,
			},
		));
		const textRequiredRpc = await textRequiredRes.json() as {
			result: {
				structuredContent: {
					failed: number;
					indeterminate: number;
					results: Array<{ operationId: string; status: string; error?: Record<string, unknown> }>;
				};
				content: Array<{ text: string }>;
			};
		};
		expect(textRequiredRpc.result.structuredContent).toMatchObject({ failed: 1, indeterminate: 0 });
		expect(textRequiredRpc.result.structuredContent.results[0]).toEqual({
			operationId: "op_text_req",
			status: "failed",
			error: {
				error: "bad_request",
				message: "body.text is required.",
				issue: {
					key: "issue.service.textRequired",
					parameters: { field: "body.text" },
				},
			},
		});
		expect(JSON.parse(textRequiredRpc.result.content[0]!.text)).toEqual(textRequiredRpc.result.structuredContent);

		// Finding 1b: After dispatch without a typed issue: 5xx (returned or thrown) -> indeterminate; 4xx -> failed
		let dispatchIdx = 0;
		const statusOutcomeService = {
			fetch: async () => {
				dispatchIdx += 1;
				if (dispatchIdx === 1) {
					return Response.json({ ok: false, error: "server_error", message: "Unexpected failure" }, { status: 500 });
				}
				if (dispatchIdx === 2) {
					throw new Error("transport reset");
				}
				return Response.json({ ok: false, error: "not_found", message: "Missing entity" }, { status: 404 });
			},
		} as unknown as Fetcher;
		const postDispatchRes = await mcpPost(contextFor<typeof mcpPost>(
			makeMcpReq({
				jsonrpc: "2.0",
				id: 83,
				method: "tools/call",
				params: {
					name: "create_forum",
					arguments: {
						operations: [
							{ operationId: "op_500_ret", worldHandle: "patch-notes", handle: "f-r4-a", lang: "en", description: { lang: "en", text: "a" } },
							{ operationId: "op_throw", worldHandle: "patch-notes", handle: "f-r4-b", lang: "en", description: { lang: "en", text: "b" } },
							{ operationId: "op_404_ret", worldHandle: "patch-notes", handle: "f-r4-c", lang: "en", description: { lang: "en", text: "c" } },
						],
					},
				},
			}),
			{},
			{ ...testEnv, FORUM_COORDINATOR_SERVICE: statusOutcomeService },
		));
		const postDispatchRpc = await postDispatchRes.json() as {
			result: {
				structuredContent: {
					succeeded: number;
					failed: number;
					indeterminate: number;
					results: Array<{ operationId: string; status: string }>;
				};
			};
		};
		expect(postDispatchRpc.result.structuredContent).toMatchObject({ succeeded: 0, failed: 1, indeterminate: 2 });
		expect(postDispatchRpc.result.structuredContent.results.map((r) => [r.operationId, r.status])).toEqual([
			["op_500_ret", "indeterminate"],
			["op_throw", "indeterminate"],
			["op_404_ret", "failed"],
		]);

		// Finding 1c: Real coordinator forum rename & world rename with failing setAlarm return 503 committed issue -> MCP reports succeeded + resultWarning
		const failingAlarmStorage = {
			get: async () => undefined,
			put: async () => undefined,
			delete: async () => true,
			setAlarm: async () => {
				throw new Error("simulated setAlarm failure");
			},
			deleteAlarm: async () => undefined,
		} as unknown as DurableObjectStorage;
		const realRenameCoordinator = {
			fetch: (request: Request) => handleForumCoordinatorRequest(request, {
				...testEnv,
				INTERNAL_SERVICE_SECRET: "test-secret",
			} as unknown as Parameters<typeof handleForumCoordinatorRequest>[1], {
				objectId: forum.id,
				queue: new ExclusiveOperationQueue(),
				storage: failingAlarmStorage,
			}),
		} as unknown as Fetcher;
		const forumRenameRes = await mcpPost(contextFor<typeof mcpPost>(
			makeMcpReq({
				jsonrpc: "2.0",
				id: 84,
				method: "tools/call",
				params: {
					name: "update_forum",
					arguments: {
						operations: [{ operationId: "op_rename_forum", worldHandle: "patch-notes", forumHandle: forum.handle, handle: "r4-forum-renamed" }],
					},
				},
			}),
			{},
			{ ...testEnv, INTERNAL_SERVICE_SECRET: "test-secret", FORUM_COORDINATOR_SERVICE: realRenameCoordinator },
		));
		const forumRenameRpc = await forumRenameRes.json() as {
			result: {
				structuredContent: {
					succeeded: number;
					failed: number;
					indeterminate: number;
					results: Array<{ operationId: string; status: string; result: unknown; resultWarning?: Record<string, unknown> }>;
				};
			};
		};
		expect(forumRenameRpc.result.structuredContent).toMatchObject({ succeeded: 1, failed: 0, indeterminate: 0 });
		expect(forumRenameRpc.result.structuredContent.results[0]).toMatchObject({
			operationId: "op_rename_forum",
			status: "succeeded",
			result: null,
			resultWarning: {
				kind: "committed_result_unavailable",
				issue: { key: "issue.service.mutationReceiptUnavailable", parameters: {} },
			},
		});

		// Direct world PATCH rename with failing setAlarm also returns 503 with issue.service.mutationReceiptUnavailable
		await createWorldForTest(cookie, "r4-rename-world", "R4 Rename World");
		const worldRow = (await testEnv.BICKR_D1.prepare(
			`SELECT world_id AS id, created_by_user_id AS ownerId FROM worlds_index WHERE handle = 'r4-rename-world' LIMIT 1`,
		).first<{ id: string; ownerId: string }>())!;
		const worldPatchRes = await handleForumCoordinatorRequest(
			new Request(internalServiceUrl("/worlds/r4-rename-world"), {
				method: "PATCH",
				headers: {
					"content-type": "application/json",
					[internalServiceAuthHeader]: "test-secret",
					"x-bickr-user-coordinator": "1",
					"x-bickr-user-id": worldRow.ownerId,
				},
				body: JSON.stringify({ handle: "r4-renamed-world" }),
			}),
			{
				...testEnv,
				INTERNAL_SERVICE_SECRET: "test-secret",
			} as unknown as Parameters<typeof handleForumCoordinatorRequest>[1],
			{ objectId: worldRow.id, queue: new ExclusiveOperationQueue(), storage: failingAlarmStorage },
		);
		expect(worldPatchRes.status).toBe(503);
		expect(await worldPatchRes.json()).toMatchObject({
			ok: false,
			error: "server_error",
			details: { botIssue: { key: "issue.service.mutationReceiptUnavailable", parameters: {} } },
		});

		// Owner world mutation (/owner/worlds/:id/mutate world_update) rename with failing setAlarm also returns 503 committed issue
		const ownerWorldRenameRes = await handleForumCoordinatorRequest(
			new Request(internalServiceUrl(`/owner/worlds/${encodeURIComponent(worldRow.id)}/mutate`), {
				method: "POST",
				headers: {
					"content-type": "application/json",
					[internalServiceAuthHeader]: "test-secret",
					"x-bickr-user-coordinator": "1",
					"x-bickr-user-id": worldRow.ownerId,
				},
				body: JSON.stringify({ kind: "world_update", worldHandle: "r4-renamed-world", input: { handle: "r4-renamed-world-2" } }),
			}),
			{
				...testEnv,
				INTERNAL_SERVICE_SECRET: "test-secret",
			} as unknown as Parameters<typeof handleForumCoordinatorRequest>[1],
			{ objectId: worldRow.id, queue: new ExclusiveOperationQueue(), storage: failingAlarmStorage },
		);
		expect(ownerWorldRenameRes.status).toBe(503);
		expect(await ownerWorldRenameRes.json()).toMatchObject({
			ok: false,
			error: "server_error",
			details: { botIssue: { key: "issue.service.mutationReceiptUnavailable", parameters: {} } },
		});

		// Finding 2: Strict acknowledgment validation, identity comparison, document projection, and sweep checkpoint preservation
		// 2a. Contradictory ok:true + error field rejected with 502 before parseData
		await expect(
			decodeInternalServiceResponse(
				Response.json({ ok: true, error: "service_busy_unknown_outcome", data: { committed: true } }, { status: 200 }),
				"fallback",
				{ parseData: (d) => (d && typeof d === "object" ? d : null) },
			),
		).rejects.toMatchObject({ name: "RepositoryError", code: "server_error", status: 502 });

		// 2b. NUL repair rejects unknown status ("nonsense") and wrong thread/post ID with HTTP 502
		for (const badOutcome of [
			{ id: threadA.id, kind: "thread", threadId: threadA.id, status: "nonsense" },
			{ id: threadB.id, kind: "thread", threadId: threadB.id, status: "repaired" },
		]) {
			const badNulRes = await forumCoordinatorWorker.fetch(
				new Request(internalServiceUrl("/maintenance/search-index/repair"), {
					method: "POST",
					headers: {
						"content-type": "application/json",
						[internalServiceAuthHeader]: "test-secret",
					},
					body: JSON.stringify({ posts: [{ kind: "thread", id: threadA.id }] }),
				}) as never,
				{
					BICKR_D1: testEnv.BICKR_D1,
					BICKR_KV: testEnv.BICKR_KV,
					FORUM_COORDINATOR: {
						idFromName: (id: string) => id as unknown as DurableObjectId,
						get: () => ({ fetch: async () => Response.json({ ok: true, data: { outcome: badOutcome } }) }),
					} as unknown as DurableObjectNamespace,
					INTERNAL_SERVICE_SECRET: "test-secret",
				} as unknown as Parameters<typeof forumCoordinatorWorker.fetch>[1],
			);
			expect(badNulRes.status).toBe(502);
		}

		// 2c. Object index repair rejects missing document and wrong entity/id, and sweep does NOT advance its cursor
		await expect(
			requestObjectIndexRepair(
				{ fetch: async () => Response.json({ ok: true, data: { repair: { kind: "repaired" } } }) },
				"test-secret",
				{ entityType: "thread", id: threadA.id },
			),
		).rejects.toMatchObject({ name: "RepositoryError", code: "server_error", status: 502 });
		const forumDoc = JSON.parse((await testEnv.BICKR_KV.get(kvKeys.forum(forum.id)))!);
		await expect(
			requestObjectIndexRepair(
				{ fetch: async () => Response.json({ ok: true, data: { repair: { kind: "repaired", document: forumDoc } } }) },
				"test-secret",
				{ entityType: "thread", id: threadA.id },
			),
		).rejects.toMatchObject({ name: "RepositoryError", code: "server_error", status: 502 });

		// Force threadA to look stale in objects_index so repairObjectIndexes calls repairOwnedObject, then inject a bad result
		await testEnv.BICKR_D1.prepare(`UPDATE objects_index SET revision = 0 WHERE object_id = ?`).bind(threadA.id).run();
		await testEnv.BICKR_KV.delete(kvKeys.objectIndexRepairCursor);
		await expect(
			repairObjectIndexes({
				BICKR_D1: testEnv.BICKR_D1,
				BICKR_KV: testEnv.BICKR_KV,
				repairOwnedObject: async () => ({ kind: "repaired", document: forumDoc }),
			}, { chunkSize: 1, maxRowsPerRun: 10 }),
		).rejects.toMatchObject({ name: "RepositoryError", code: "server_error", status: 502 });
		// Saved cursor may checkpoint earlier clean chunks before threadA, but MUST NOT advance to or past threadA.id!
		const savedCursorRaw = await testEnv.BICKR_KV.get(kvKeys.objectIndexRepairCursor);
		const savedCursor = savedCursorRaw ? (JSON.parse(savedCursorRaw) as { afterObjectId?: string }) : null;
		expect(savedCursor?.afterObjectId).not.toBe(threadA.id);
		if (savedCursor?.afterObjectId) {
			expect(savedCursor.afterObjectId < threadA.id).toBe(true);
		}

		// 2d. Owner world mutation rejects empty world and wrong world ID, and strips undeclared privateMarker from valid world summary
		const lang = "en" as LanguageTag;
		const validWorldA: WorldSummary = {
			id: worldId,
			handle: "patch-notes",
			language: lang,
			name: localizedText("Patch Notes", lang),
			description: localizedText("Desc", lang),
			prompt: localizedText("Prompt", lang),
			recurringPromptEnabled: false,
			recurringPrompt: localizedText("", lang),
			initialBotNotification: localizedText("Welcome", lang),
			createdByUserId: "usr_owner",
			createdAt: "2026-08-01T00:00:00.000Z",
			updatedAt: "2026-08-01T00:00:00.000Z",
		};
		for (const badWorld of [{}, { ...validWorldA, id: "wld_wrong_b" }]) {
			await expect(
				requestOwnerWorldMutation(
					{
						env: {
							...testEnv,
							INTERNAL_SERVICE_SECRET: "test-secret",
							FORUM_COORDINATOR_SERVICE: {
								fetch: async () => Response.json({ ok: true, data: { result: { kind: "world_updated", world: badWorld } } }),
							} as unknown as Fetcher,
						} as unknown as Parameters<typeof requestOwnerWorldMutation>[0]["env"],
						coordinator: { objectId: "usr_owner" },
					},
					worldId,
					"usr_owner",
					{ kind: "world_update", worldHandle: "patch-notes", input: {} },
				),
			).rejects.toMatchObject({ name: "RepositoryError", code: "server_error", status: 502 });
		}
		const projectedOwnerWorld = await requestOwnerWorldMutation(
			{
				env: {
					...testEnv,
					INTERNAL_SERVICE_SECRET: "test-secret",
					FORUM_COORDINATOR_SERVICE: {
						fetch: async () => Response.json({
							ok: true,
							data: { result: { kind: "world_updated", world: { ...validWorldA, privateMarker: "PRIVATE_MARKER" } } },
						}),
					} as unknown as Fetcher,
				} as unknown as Parameters<typeof requestOwnerWorldMutation>[0]["env"],
				coordinator: { objectId: "usr_owner" },
			},
			worldId,
			"usr_owner",
			{ kind: "world_update", worldHandle: "patch-notes", input: {} },
		);
		expect(projectedOwnerWorld).toEqual({ kind: "world_updated", world: validWorldA });
		expect(JSON.stringify(projectedOwnerWorld)).not.toContain("PRIVATE_MARKER");

		// 2e. Governance deletion rejects mismatched forum ID with 502
		await expect(
			requestCoordinatorGovernanceDeletion(
				{
					INTERNAL_SERVICE_SECRET: "test-secret",
					FORUM_COORDINATOR_SERVICE: {
						fetch: async () => Response.json({ ok: true, data: { forum: { ...forum, id: "frm_other_wrong" } } }),
					} as unknown as Fetcher,
				},
				`/worlds/patch-notes/forums/${forum.handle}`,
				"usr_owner",
				{ forumId: forum.id, worldHandle: "patch-notes" },
			),
		).rejects.toMatchObject({ name: "RepositoryError", code: "server_error", status: 502 });

		// Finding 4: POST /bots/:id/notes/list and /read are pure reads at outer Worker, inner DO, and Pages maintenance middleware;
		// POST /notes/write stays non-pure-read and blocked under maintenance.
		const overloadedD1 = failingD1(testEnv.BICKR_D1, () => resourceOverloadError());
		const outerBotEnv = {
			...testEnv,
			INTERNAL_SERVICE_SECRET: "test-secret",
			BICKR_D1: testEnv.BICKR_D1,
			BOT_RUNTIME: {
				idFromName: (id: string) => id as unknown as DurableObjectId,
				get: () => ({
					fetch: async () => {
						throw resourceOverloadError();
					},
				}),
			} as unknown as DurableObjectNamespace,
		};
		const makeInnerBotRuntime = (d1: D1Database) => {
			const runtime = Object.create(BotRuntime.prototype) as BotRuntime;
			Object.assign(runtime, {
				env: { ...testEnv, INTERNAL_SERVICE_SECRET: "test-secret", BICKR_D1: d1 },
				state: {},
			});
			return runtime;
		};
		const notePostReq = (path: string, body: unknown = {}) =>
			new Request(internalServiceUrl(path), {
				method: "POST",
				headers: {
					"content-type": "application/json",
					[internalServiceAuthHeader]: "test-secret",
					"x-bickr-user-id": "usr_owner",
				},
				body: JSON.stringify(body),
			});

		for (const readNotePath of [`/bots/${bot.id}/notes/list`, `/bots/${bot.id}/notes/read`]) {
			const body = readNotePath.endsWith("/read") ? { id: "PLAN" } : {};
			for (const res of [
				await handleAgentRuntimeWorkerRequest(notePostReq(readNotePath, body), outerBotEnv as unknown as Parameters<typeof handleAgentRuntimeWorkerRequest>[1]),
				await makeInnerBotRuntime(overloadedD1).fetch(notePostReq(readNotePath, body)),
			]) {
				expect(res.status, readNotePath).toBe(503);
				expect(res.headers.get("retry-after"), readNotePath).toBe("10");
				expect(await res.json(), readNotePath).toEqual({
					ok: false,
					error: "service_busy",
					message: serviceBusyMessage,
				});
			}
		}
		for (const res of [
			await handleAgentRuntimeWorkerRequest(
				notePostReq(`/bots/${bot.id}/notes/write`, { id: "note", content: "hi" }),
				outerBotEnv as unknown as Parameters<typeof handleAgentRuntimeWorkerRequest>[1],
			),
			await makeInnerBotRuntime(overloadedD1).fetch(notePostReq(`/bots/${bot.id}/notes/write`, { id: "note", content: "hi" })),
		]) {
			expect(res.status).toBe(503);
			expect(res.headers.get("retry-after")).toBeNull();
			expect(await res.json()).toEqual({
				ok: false,
				error: "service_busy_unknown_outcome",
				message: serviceBusyUnknownOutcomeMessage,
			});
		}

		// Under maintenance enabled: Pages middleware allows POST /api/me/bots/:id/notes/list and /read through, blocks /notes/write
		await testEnv.BICKR_D1.prepare(
			`UPDATE maintenance_control SET enabled = 1, activated_at = '2026-11-30T00:00:00.000Z', message = 'Maintenance active.' WHERE id = 1`,
		).run();
		try {
			for (const readPath of [`/api/me/bots/${bot.id}/notes/list`, `/api/me/bots/${bot.id}/notes/read`]) {
				let reachedNext = false;
				const mwRes = await pagesMiddleware({
					request: new Request(`https://bickr.social${readPath}`, { method: "POST", headers: { "content-type": "application/json" }, body: "{}" }),
					env: testEnv,
					next: async () => {
						reachedNext = true;
						return Response.json({ ok: true });
					},
				} as unknown as Parameters<typeof pagesMiddleware>[0]);
				expect(reachedNext, readPath).toBe(true);
				expect(mwRes.status, readPath).toBe(200);
			}
			let writeReachedNext = false;
			const mwWriteRes = await pagesMiddleware({
				request: new Request(`https://bickr.social/api/me/bots/${bot.id}/notes/write`, { method: "POST", headers: { "content-type": "application/json" }, body: "{}" }),
				env: testEnv,
				next: async () => {
					writeReachedNext = true;
					return Response.json({ ok: true });
				},
			} as unknown as Parameters<typeof pagesMiddleware>[0]);
			expect(writeReachedNext).toBe(false);
			expect(mwWriteRes.status).toBe(503);
			expect(await mwWriteRes.json()).toMatchObject({ ok: false, error: "maintenance" });
		} finally {
			await testEnv.BICKR_D1.prepare(`UPDATE maintenance_control SET enabled = 0, activated_at = NULL WHERE id = 1`).run();
		}
	});

	it("code-review r5 Finding 4: awaits Pages bindings inside try, preserves service-proxy Retry-After & pureRead policy, and enforces outer Worker busy policy on completed 503s", async () => {
		const cookie = await authCookie();
		await seedWorld(cookie);
		const bot = await createBotForTest(cookie, "r5-f4-bot");

		const rejectingAgentEnv = {
			...testEnv,
			AGENT_RUNTIME: {
				fetch: async () => {
					throw resourceOverloadError();
				},
			} as unknown as Fetcher,
		};

		// 1. Pages pure-read note POST routes catch rejecting AGENT_RUNTIME.fetch -> 503 service_busy + Retry-After: 10
		for (const [label, route, url, body] of [
			["notes/list", notesListRoute, `https://bickr.social/api/me/bots/${bot.id}/notes/list`, {}],
			["notes/read", notesReadRoute, `https://bickr.social/api/me/bots/${bot.id}/notes/read`, { id: "PLAN" }],
		] as const) {
			const res = await route(contextFor<typeof notesListRoute>(
				jsonRequest(url, "POST", body, cookie),
				{ botId: bot.id },
				rejectingAgentEnv,
			));
			expect(res.status, label).toBe(503);
			expect(res.headers.get("retry-after"), label).toBe("10");
			expect(await res.json(), label).toEqual({
				ok: false,
				error: "service_busy",
				message: serviceBusyMessage,
			});
		}

		// 2. Pages non-pure-read routes (notes/write and runtime/monitor) catch rejecting binding -> neutral 503 service_busy_unknown_outcome with no Retry-After
		const writeRes = await notesWriteRoute(contextFor<typeof notesWriteRoute>(
			jsonRequest(`https://bickr.social/api/me/bots/${bot.id}/notes/write`, "POST", { id: "PLAN", content: "hi" }, cookie),
			{ botId: bot.id },
			rejectingAgentEnv,
		));
		expect(writeRes.status).toBe(503);
		expect(writeRes.headers.get("retry-after")).toBeNull();
		expect(await writeRes.json()).toEqual({
			ok: false,
			error: "service_busy_unknown_outcome",
			message: serviceBusyUnknownOutcomeMessage,
		});

		const monitorRes = await runtimeMonitorRoute(contextFor<typeof runtimeMonitorRoute>(
			new Request(`https://bickr.social/api/me/bots/${bot.id}/runtime/monitor`, { headers: { cookie } }),
			{ botId: bot.id },
			rejectingAgentEnv,
		));
		expect(monitorRes.status).toBe(503);
		expect(monitorRes.headers.get("retry-after")).toBeNull();
		expect(await monitorRes.json()).toEqual({
			ok: false,
			error: "service_busy_unknown_outcome",
			message: serviceBusyUnknownOutcomeMessage,
		});

		// 3. Mixed-method inference-configurations route: GET is pureRead, POST is non-pure-read
		const icGetRes = await inferenceConfigsRoute(contextFor<typeof inferenceConfigsRoute>(
			new Request("https://bickr.social/api/me/inference-configurations", { method: "GET", headers: { cookie } }),
			{ path: [] },
			rejectingAgentEnv,
		));
		expect(icGetRes.status).toBe(503);
		expect(icGetRes.headers.get("retry-after")).toBe("10");
		expect(await icGetRes.json()).toEqual({ ok: false, error: "service_busy", message: serviceBusyMessage });

		const icPostRes = await inferenceConfigsRoute(contextFor<typeof inferenceConfigsRoute>(
			jsonRequest("https://bickr.social/api/me/inference-configurations", "POST", { name: "x" }, cookie),
			{ path: [] },
			rejectingAgentEnv,
		));
		expect(icPostRes.status).toBe(503);
		expect(icPostRes.headers.get("retry-after")).toBeNull();
		expect(await icPostRes.json()).toEqual({
			ok: false,
			error: "service_busy_unknown_outcome",
			message: serviceBusyUnknownOutcomeMessage,
		});

		// 4. Test service-proxy preserves Retry-After on completed 503 and applies inner pureRead policy when binding rejects
		const proxyHeaders = {
			"content-type": "application/json",
			"x-test-auth-secret": "test-proxy-secret",
		};
		const completedBusyProxyEnv = {
			...testEnv,
			TEST_AUTH_SECRET: "test-proxy-secret",
			INTERNAL_SERVICE_SECRET: "test-secret",
			AGENT_RUNTIME: {
				fetch: async () => Response.json(
					{ ok: false, error: "service_busy", message: serviceBusyMessage },
					{ status: 503, headers: { "retry-after": "10" } },
				),
			} as unknown as Fetcher,
		};
		const proxyCompletedRes = await serviceProxyRoute(contextFor<typeof serviceProxyRoute>(
			new Request("http://127.0.0.1/api/__test__/service-proxy", {
				method: "POST",
				headers: proxyHeaders,
				body: JSON.stringify({
					service: "agent-runtime",
					method: "GET",
					path: `/bots/${bot.id}/status`,
					headers: { "x-bickr-user-id": "usr_owner" },
				}),
			}),
			{},
			completedBusyProxyEnv,
		));
		expect(proxyCompletedRes.status).toBe(503);
		expect(proxyCompletedRes.headers.get("retry-after")).toBe("10");
		expect(await proxyCompletedRes.json()).toEqual({
			ok: false,
			error: "service_busy",
			message: serviceBusyMessage,
		});

		const rejectingProxyEnv = {
			...completedBusyProxyEnv,
			AGENT_RUNTIME: {
				fetch: async () => {
					throw resourceOverloadError();
				},
			} as unknown as Fetcher,
		};
		const proxyPureReadReject = await serviceProxyRoute(contextFor<typeof serviceProxyRoute>(
			new Request("http://127.0.0.1/api/__test__/service-proxy", {
				method: "POST",
				headers: proxyHeaders,
				body: JSON.stringify({
					service: "agent-runtime",
					method: "POST",
					path: `/bots/${bot.id}/notes/list`,
					headers: { "x-bickr-user-id": "usr_owner" },
					body: {},
				}),
			}),
			{},
			rejectingProxyEnv,
		));
		expect(proxyPureReadReject.status).toBe(503);
		expect(proxyPureReadReject.headers.get("retry-after")).toBe("10");
		expect(await proxyPureReadReject.json()).toEqual({
			ok: false,
			error: "service_busy",
			message: serviceBusyMessage,
		});

		const proxyWriteReject = await serviceProxyRoute(contextFor<typeof serviceProxyRoute>(
			new Request("http://127.0.0.1/api/__test__/service-proxy", {
				method: "POST",
				headers: proxyHeaders,
				body: JSON.stringify({
					service: "agent-runtime",
					method: "POST",
					path: `/bots/${bot.id}/notes/write`,
					headers: { "x-bickr-user-id": "usr_owner" },
					body: { id: "PLAN", content: "hi" },
				}),
			}),
			{},
			rejectingProxyEnv,
		));
		expect(proxyWriteReject.status).toBe(503);
		expect(proxyWriteReject.headers.get("retry-after")).toBeNull();
		expect(await proxyWriteReject.json()).toEqual({
			ok: false,
			error: "service_busy_unknown_outcome",
			message: serviceBusyUnknownOutcomeMessage,
		});

		// 5. Outer agent-runtime Worker re-applies declared pureRead policy and strips private fields from completed inner DO 503 busy responses
		const makeCompletedBusyOuterEnv = (innerResponse: () => Response) => ({
			...testEnv,
			INTERNAL_SERVICE_SECRET: "test-secret",
			BOT_RUNTIME: {
				idFromName: (name: string) => name as unknown as DurableObjectId,
				get: () => ({ fetch: async () => innerResponse() }),
			} as unknown as DurableObjectNamespace,
		});

		const outerStatusRes = await handleAgentRuntimeWorkerRequest(
			new Request(internalServiceUrl(`/bots/${bot.id}/status`), {
				method: "GET",
				headers: { [internalServiceAuthHeader]: "test-secret", "x-bickr-user-id": "usr_owner" },
			}),
			makeCompletedBusyOuterEnv(() => Response.json(
				{ ok: false, error: "service_busy_unknown_outcome", message: "inner busy", privateCanary: "LEAK_OUTER" },
				{ status: 503 },
			)) as unknown as Parameters<typeof handleAgentRuntimeWorkerRequest>[1],
		);
		expect(outerStatusRes.status).toBe(503);
		expect(outerStatusRes.headers.get("retry-after")).toBe("10");
		const outerStatusBody = await outerStatusRes.json();
		expect(outerStatusBody).toEqual({ ok: false, error: "service_busy", message: serviceBusyMessage });
		expect(JSON.stringify(outerStatusBody)).not.toContain("LEAK_OUTER");

		const outerMonitorRes = await handleAgentRuntimeWorkerRequest(
			new Request(internalServiceUrl(`/bots/${bot.id}/monitor`), {
				method: "GET",
				headers: { [internalServiceAuthHeader]: "test-secret", "x-bickr-user-id": "usr_owner" },
			}),
			makeCompletedBusyOuterEnv(() => Response.json(
				{ ok: false, error: "service_busy", message: "inner busy", privateCanary: "LEAK_MONITOR" },
				{ status: 503, headers: { "retry-after": "10" } },
			)) as unknown as Parameters<typeof handleAgentRuntimeWorkerRequest>[1],
		);
		expect(outerMonitorRes.status).toBe(503);
		expect(outerMonitorRes.headers.get("retry-after")).toBeNull();
		const outerMonitorBody = await outerMonitorRes.json();
		expect(outerMonitorBody).toEqual({
			ok: false,
			error: "service_busy_unknown_outcome",
			message: serviceBusyUnknownOutcomeMessage,
		});
		expect(JSON.stringify(outerMonitorBody)).not.toContain("LEAK_MONITOR");

		// 6. Outer forum-coordinator Worker likewise enforces pureRead policy on completed 503 busy responses
		const forumOuterRes = await forumCoordinatorWorker.fetch(
			new Request(internalServiceUrl("/threads/thr_busy_outer"), {
				method: "GET",
				headers: { [internalServiceAuthHeader]: "test-secret" },
			}),
			{
				...testEnv,
				INTERNAL_SERVICE_SECRET: "test-secret",
				FORUM_COORDINATOR: {
					idFromName: (name: string) => name as unknown as DurableObjectId,
					get: () => ({
						fetch: async () => Response.json(
							{ error: "service_busy_unknown_outcome", message: "inner", privateCanary: "LEAK_FORUM_OUTER" },
							{ status: 503 },
						),
					}),
				} as unknown as DurableObjectNamespace,
			} as unknown as Parameters<typeof forumCoordinatorWorker.fetch>[1],
		);
		expect(forumOuterRes.status).toBe(503);
		expect(forumOuterRes.headers.get("retry-after")).toBe("10");
		const forumOuterBody = await forumOuterRes.json();
		expect(forumOuterBody).toEqual({ ok: false, error: "service_busy", message: serviceBusyMessage });
		expect(JSON.stringify(forumOuterBody)).not.toContain("LEAK_FORUM_OUTER");
	});

	it("code-review r6 Findings 1, 5, and 6: preserves declared outcomes across forwarding workers, reuses runtime route policy in service-proxy, and bounds 503 inspection", async () => {
		const cookie = await authCookie();
		await seedWorld(cookie);
		const bot = await createBotForTest(cookie, "r6-f156-bot");

		// Finding 1: outer agent-runtime and forum-coordinator preserve declared BotServiceIssue (committed & refused) even when inner 503 carries service_busy_unknown_outcome.
		const makeOuterBotEnv = (respond: () => Response) => ({
			...testEnv,
			INTERNAL_SERVICE_SECRET: "test-secret",
			BOT_RUNTIME: {
				idFromName: (name: string) => name as unknown as DurableObjectId,
				get: () => ({ fetch: async () => respond() }),
			} as unknown as DurableObjectNamespace,
		});

		const committedOuterRes = await handleAgentRuntimeWorkerRequest(
			new Request(internalServiceUrl(`/bots/${bot.id}/tick`), {
				method: "POST",
				headers: { [internalServiceAuthHeader]: "test-secret", "x-bickr-user-id": "usr_owner" },
			}),
			makeOuterBotEnv(() => Response.json(
				{
					ok: false,
					error: "service_busy_unknown_outcome",
					message: "The mutation committed, but its result is unavailable.",
					details: { botIssue: botServiceIssue("issue.service.mutationReceiptUnavailable", {}) },
					privateCanary: "LEAK_COMMITTED",
				},
				{ status: 503 },
			)) as unknown as Parameters<typeof handleAgentRuntimeWorkerRequest>[1],
		);
		expect(committedOuterRes.status).toBe(503);
		expect(committedOuterRes.headers.get("retry-after")).toBeNull();
		const committedBody = await committedOuterRes.json();
		expect(committedBody).toEqual({
			ok: false,
			error: "server_error",
			message: "The mutation committed, but its result is unavailable.",
			details: { botIssue: { key: "issue.service.mutationReceiptUnavailable", parameters: {} } },
		});
		expect(JSON.stringify(committedBody)).not.toContain("LEAK_COMMITTED");

		const refusedOuterRes = await handleAgentRuntimeWorkerRequest(
			new Request(internalServiceUrl(`/bots/${bot.id}/tick`), {
				method: "POST",
				headers: { [internalServiceAuthHeader]: "test-secret", "x-bickr-user-id": "usr_owner" },
			}),
			makeOuterBotEnv(() => Response.json(
				{
					ok: false,
					error: "service_busy_unknown_outcome",
					message: "Forum not found.",
					details: { botIssue: botServiceIssue("issue.service.forumMissing", {}) },
					privateCanary: "LEAK_REFUSED",
				},
				{ status: 503 },
			)) as unknown as Parameters<typeof handleAgentRuntimeWorkerRequest>[1],
		);
		expect(refusedOuterRes.status).toBe(503);
		const refusedBody = await refusedOuterRes.json();
		expect(refusedBody).toEqual({
			ok: false,
			error: "not_found",
			message: "Forum not found.",
			details: { botIssue: { key: "issue.service.forumMissing", parameters: {} } },
		});
		expect(JSON.stringify(refusedBody)).not.toContain("LEAK_REFUSED");

		// Forum worker also preserves a declared issue on 503.
		const forumCommittedRes = await forumCoordinatorWorker.fetch(
			new Request(internalServiceUrl("/threads/thr_r6/comments"), {
				method: "POST",
				headers: {
					[internalServiceAuthHeader]: "test-secret",
					"x-bickr-user-id": "usr_owner",
					"content-type": "application/json",
				},
				body: JSON.stringify({ body: { lang: "en", text: "hi" } }),
			}),
			{
				...testEnv,
				INTERNAL_SERVICE_SECRET: "test-secret",
				FORUM_COORDINATOR: {
					idFromName: (name: string) => name as unknown as DurableObjectId,
					get: () => ({
						fetch: async () => Response.json(
							{
								ok: false,
								error: "service_busy_unknown_outcome",
								message: "Committed in forum.",
								details: { botIssue: botServiceIssue("issue.service.mutationReceiptUnavailable", {}) },
								privateCanary: "LEAK_FORUM_COMMITTED",
							},
							{ status: 503 },
						),
					}),
				} as unknown as DurableObjectNamespace,
			} as unknown as Parameters<typeof forumCoordinatorWorker.fetch>[1],
		);
		expect(forumCommittedRes.status).toBe(503);
		const forumCommittedBody = await forumCommittedRes.json();
		expect(forumCommittedBody).toEqual({
			ok: false,
			error: "server_error",
			message: "Committed in forum.",
			details: { botIssue: { key: "issue.service.mutationReceiptUnavailable", parameters: {} } },
		});
		expect(JSON.stringify(forumCommittedBody)).not.toContain("LEAK_FORUM_COMMITTED");

		// Minor 5: service-proxy uses runtime route declarations for both rejected and completed overloads, keeping maintenance separate.
		const proxyHeaders = {
			"content-type": "application/json",
			"x-test-auth-secret": "test-proxy-secret",
		};
		const rejectingProxyEnv = {
			...testEnv,
			TEST_AUTH_SECRET: "test-proxy-secret",
			INTERNAL_SERVICE_SECRET: "test-secret",
			AGENT_RUNTIME: {
				fetch: async () => {
					throw resourceOverloadError();
				},
			} as unknown as Fetcher,
		};
		for (const pureReadPath of [
			`/bots/${bot.id}/notes/export`,
			`/bots/${bot.id}/localization/status`,
			"/users/usr_owner/inference-translation/annotation",
			"/users/usr_owner/inference-configurations/fixed/account_default",
		]) {
			const res = await serviceProxyRoute(contextFor<typeof serviceProxyRoute>(
				new Request("http://127.0.0.1/api/__test__/service-proxy", {
					method: "POST",
					headers: proxyHeaders,
					body: JSON.stringify({
						service: "agent-runtime",
						method: "GET",
						path: pureReadPath,
						headers: { "x-bickr-user-id": "usr_owner" },
					}),
				}),
				{},
				rejectingProxyEnv,
			));
			expect(res.status, pureReadPath).toBe(503);
			expect(res.headers.get("retry-after"), pureReadPath).toBe("10");
			expect(await res.json(), pureReadPath).toEqual({
				ok: false,
				error: "service_busy",
				message: serviceBusyMessage,
			});
		}

		// Completed read-style 503 on POST /notes/write (non-pure-read) is corrected to neutral unknown-outcome with no Retry-After.
		const completedReadBusyOnWriteEnv = {
			...testEnv,
			TEST_AUTH_SECRET: "test-proxy-secret",
			INTERNAL_SERVICE_SECRET: "test-secret",
			AGENT_RUNTIME: {
				fetch: async () => Response.json(
					{ ok: false, error: "service_busy", message: serviceBusyMessage },
					{ status: 503, headers: { "retry-after": "10" } },
				),
			} as unknown as Fetcher,
		};
		const writeBusyRes = await serviceProxyRoute(contextFor<typeof serviceProxyRoute>(
			new Request("http://127.0.0.1/api/__test__/service-proxy", {
				method: "POST",
				headers: proxyHeaders,
				body: JSON.stringify({
					service: "agent-runtime",
					method: "POST",
					path: `/bots/${bot.id}/notes/write`,
					headers: { "x-bickr-user-id": "usr_owner" },
					body: { id: "PLAN", content: "hi" },
				}),
			}),
			{},
			completedReadBusyOnWriteEnv,
		));
		expect(writeBusyRes.status).toBe(503);
		expect(writeBusyRes.headers.get("retry-after")).toBeNull();
		expect(await writeBusyRes.json()).toEqual({
			ok: false,
			error: "service_busy_unknown_outcome",
			message: serviceBusyUnknownOutcomeMessage,
		});

		// Maintenance 503 stays separate and preserves its Retry-After: 300 header.
		const completedMaintEnv = {
			...completedReadBusyOnWriteEnv,
			AGENT_RUNTIME: {
				fetch: async () => Response.json(
					{
						ok: false,
						error: "maintenance",
						message: "Maintenance active.",
						details: { botIssue: botServiceIssue("issue.service.maintenanceEnabled", {}) },
					},
					{ status: 503, headers: { "retry-after": "300" } },
				),
			} as unknown as Fetcher,
		};
		const maintRes = await serviceProxyRoute(contextFor<typeof serviceProxyRoute>(
			new Request("http://127.0.0.1/api/__test__/service-proxy", {
				method: "POST",
				headers: proxyHeaders,
				body: JSON.stringify({
					service: "agent-runtime",
					method: "POST",
					path: `/bots/${bot.id}/notes/write`,
					headers: { "x-bickr-user-id": "usr_owner" },
					body: { id: "PLAN", content: "hi" },
				}),
			}),
			{},
			completedMaintEnv,
		));
		expect(maintRes.status).toBe(503);
		expect(maintRes.headers.get("retry-after")).toBe("300");
		expect(await maintRes.json()).toMatchObject({ ok: false, error: "maintenance" });

		// Minor 6: non-JSON 503 stream returns immediately before the stream closes, delivering the original body untouched.
		let streamController: ReadableStreamDefaultController<Uint8Array> | null = null;
		const openTextStream = new ReadableStream<Uint8Array>({
			start(controller) {
				streamController = controller;
				controller.enqueue(new TextEncoder().encode("chunk-1:"));
			},
		});
		const streamRes = await handleAgentRuntimeWorkerRequest(
			new Request(internalServiceUrl(`/bots/${bot.id}/status`), {
				method: "GET",
				headers: { [internalServiceAuthHeader]: "test-secret", "x-bickr-user-id": "usr_owner" },
			}),
			makeOuterBotEnv(() => new Response(openTextStream, {
				status: 503,
				headers: { "content-type": "text/plain; charset=utf-8" },
			})) as unknown as Parameters<typeof handleAgentRuntimeWorkerRequest>[1],
		);
		expect(streamRes.status).toBe(503);
		expect(streamRes.headers.get("content-type")).toBe("text/plain; charset=utf-8");
		// Stream is still open; enqueue second chunk and close after response headers have already resolved.
		streamController!.enqueue(new TextEncoder().encode("chunk-2"));
		streamController!.close();
		expect(await streamRes.text()).toBe("chunk-1:chunk-2");

		// Code-review r8 Finding 3 & Minor 6:
		// Bounded (64 KiB / 250 ms) inspection applies generic overload policy to
		// slow/oversized bodies ONLY when marked x-bickr-internal-overload: 1;
		// unmarked slow/oversized definite outcomes, maintenance refusals, and
		// ordinary 503s pass through unchanged (minus any reserved internal header).
		const makeDelayedStream = (payload: string, delayMs = 400) =>
			new ReadableStream<Uint8Array>({
				start(controller) {
					setTimeout(() => {
						try {
							controller.enqueue(new TextEncoder().encode(payload));
							controller.close();
						} catch {
							// Stream was already cancelled.
						}
					}, delayMs);
				},
			});

		// 1. Marked (x-bickr-internal-overload: 1) 70 KiB mutation overload -> neutral unknown-outcome, no Retry-After, no inner body.
		const oversizedMutationJson = JSON.stringify({
			ok: false,
			error: "service_busy",
			message: serviceBusyMessage,
			extraCanary: "LEAK_OVERSIZED_MUTATION",
			padding: "x".repeat(70 * 1024),
		});
		const oversizedTickRes = await handleAgentRuntimeWorkerRequest(
			new Request(internalServiceUrl(`/bots/${bot.id}/tick`), {
				method: "POST",
				headers: { [internalServiceAuthHeader]: "test-secret", "x-bickr-user-id": "usr_owner" },
			}),
			makeOuterBotEnv(() => new Response(oversizedMutationJson, {
				status: 503,
				headers: {
					"content-type": "application/json",
					"retry-after": "10",
					[internalServiceOverloadHeader]: "1",
				},
			})) as unknown as Parameters<typeof handleAgentRuntimeWorkerRequest>[1],
		);
		expect(oversizedTickRes.status).toBe(503);
		expect(oversizedTickRes.headers.get("retry-after")).toBeNull();
		expect(oversizedTickRes.headers.get(internalServiceOverloadHeader)).toBeNull();
		const oversizedTickBody = await oversizedTickRes.json();
		expect(oversizedTickBody).toEqual({
			ok: false,
			error: "service_busy_unknown_outcome",
			message: serviceBusyUnknownOutcomeMessage,
		});
		expect(JSON.stringify(oversizedTickBody)).not.toContain("LEAK_OVERSIZED_MUTATION");

		// 2. Marked slow (>250ms) mutation overload -> neutral unknown-outcome, no Retry-After, no inner body.
		const slowTickRes = await handleAgentRuntimeWorkerRequest(
			new Request(internalServiceUrl(`/bots/${bot.id}/tick`), {
				method: "POST",
				headers: { [internalServiceAuthHeader]: "test-secret", "x-bickr-user-id": "usr_owner" },
			}),
			makeOuterBotEnv(() => new Response(
				makeDelayedStream(JSON.stringify({ ok: false, error: "service_busy", extraCanary: "LEAK_SLOW" })),
				{
					status: 503,
					headers: {
						"content-type": "application/json",
						"retry-after": "10",
						[internalServiceOverloadHeader]: "1",
					},
				},
			)) as unknown as Parameters<typeof handleAgentRuntimeWorkerRequest>[1],
		);
		expect(slowTickRes.status).toBe(503);
		expect(slowTickRes.headers.get("retry-after")).toBeNull();
		expect(slowTickRes.headers.get(internalServiceOverloadHeader)).toBeNull();
		expect(await slowTickRes.json()).toEqual({
			ok: false,
			error: "service_busy_unknown_outcome",
			message: serviceBusyUnknownOutcomeMessage,
		});

		// 3. Marked 70 KiB pure read overload -> service_busy + Retry-After: 10, no inner body.
		const oversizedReadJson = JSON.stringify({
			ok: false,
			error: "service_busy_unknown_outcome",
			extraCanary: "LEAK_OVERSIZED_READ",
			padding: "x".repeat(70 * 1024),
		});
		const oversizedStatusRes = await handleAgentRuntimeWorkerRequest(
			new Request(internalServiceUrl(`/bots/${bot.id}/status`), {
				method: "GET",
				headers: { [internalServiceAuthHeader]: "test-secret", "x-bickr-user-id": "usr_owner" },
			}),
			makeOuterBotEnv(() => new Response(oversizedReadJson, {
				status: 503,
				headers: {
					"content-type": "application/json",
					[internalServiceOverloadHeader]: "1",
				},
			})) as unknown as Parameters<typeof handleAgentRuntimeWorkerRequest>[1],
		);
		expect(oversizedStatusRes.status).toBe(503);
		expect(oversizedStatusRes.headers.get("retry-after")).toBe("10");
		expect(oversizedStatusRes.headers.get(internalServiceOverloadHeader)).toBeNull();
		expect(await oversizedStatusRes.json()).toEqual({
			ok: false,
			error: "service_busy",
			message: serviceBusyMessage,
		});

		// 4. Unmarked slow (400ms) committed server_error with issue.service.mutationReceiptUnavailable -> preserved unchanged.
		const slowCommitPayload = JSON.stringify({
			ok: false,
			error: "server_error",
			message: "The mutation committed, but its result is unavailable.",
			details: { botIssue: { key: "issue.service.mutationReceiptUnavailable", params: {} } },
		});
		const slowCommitRes = await handleAgentRuntimeWorkerRequest(
			new Request(internalServiceUrl(`/bots/${bot.id}/tick`), {
				method: "POST",
				headers: { [internalServiceAuthHeader]: "test-secret", "x-bickr-user-id": "usr_owner" },
			}),
			makeOuterBotEnv(() => new Response(makeDelayedStream(slowCommitPayload), {
				status: 503,
				headers: { "content-type": "application/json" },
			})) as unknown as Parameters<typeof handleAgentRuntimeWorkerRequest>[1],
		);
		expect(slowCommitRes.status).toBe(503);
		expect(await slowCommitRes.json()).toEqual(JSON.parse(slowCommitPayload));

		// 5. Unmarked slow (400ms) maintenance 503 and 70 KiB maintenance 503 -> preserve maintenance and Retry-After: 300.
		const slowMaintPayload = JSON.stringify({
			ok: false,
			error: "maintenance",
			message: "Bickr is in maintenance mode.",
			details: { botIssue: { key: "issue.service.maintenance", params: {} } },
		});
		const slowMaintRes = await handleAgentRuntimeWorkerRequest(
			new Request(internalServiceUrl(`/bots/${bot.id}/tick`), {
				method: "POST",
				headers: { [internalServiceAuthHeader]: "test-secret", "x-bickr-user-id": "usr_owner" },
			}),
			makeOuterBotEnv(() => new Response(makeDelayedStream(slowMaintPayload), {
				status: 503,
				headers: { "content-type": "application/json", "retry-after": "300" },
			})) as unknown as Parameters<typeof handleAgentRuntimeWorkerRequest>[1],
		);
		expect(slowMaintRes.status).toBe(503);
		expect(slowMaintRes.headers.get("retry-after")).toBe("300");
		expect(await slowMaintRes.json()).toEqual(JSON.parse(slowMaintPayload));

		const oversizedMaintPayload = JSON.stringify({
			ok: false,
			error: "maintenance",
			message: "M".repeat(70 * 1024),
			details: { botIssue: { key: "issue.service.maintenance", params: {} } },
		});
		const oversizedMaintRes = await handleAgentRuntimeWorkerRequest(
			new Request(internalServiceUrl(`/bots/${bot.id}/tick`), {
				method: "POST",
				headers: { [internalServiceAuthHeader]: "test-secret", "x-bickr-user-id": "usr_owner" },
			}),
			makeOuterBotEnv(() => new Response(oversizedMaintPayload, {
				status: 503,
				headers: { "content-type": "application/json", "retry-after": "300" },
			})) as unknown as Parameters<typeof handleAgentRuntimeWorkerRequest>[1],
		);
		expect(oversizedMaintRes.status).toBe(503);
		expect(oversizedMaintRes.headers.get("retry-after")).toBe("300");
		expect((await oversizedMaintRes.json() as { error: string }).error).toBe("maintenance");

		// 6. Unmarked slow (400ms) semantic_unavailable -> preserved unchanged.
		const slowSemanticPayload = JSON.stringify({
			ok: false,
			error: "semantic_unavailable",
			message: "Semantic search is temporarily unavailable.",
		});
		const slowSemanticRes = await handleAgentRuntimeWorkerRequest(
			new Request(internalServiceUrl(`/bots/${bot.id}/tick`), {
				method: "POST",
				headers: { [internalServiceAuthHeader]: "test-secret", "x-bickr-user-id": "usr_owner" },
			}),
			makeOuterBotEnv(() => new Response(makeDelayedStream(slowSemanticPayload), {
				status: 503,
				headers: { "content-type": "application/json" },
			})) as unknown as Parameters<typeof handleAgentRuntimeWorkerRequest>[1],
		);
		expect(slowSemanticRes.status).toBe(503);
		expect(await slowSemanticRes.json()).toEqual(JSON.parse(slowSemanticPayload));

		// 7. Non-JSON 503 explicitly marked with x-bickr-internal-overload: 1 applies outer policy and strips the internal header.
		const markedTextRes = await handleAgentRuntimeWorkerRequest(
			new Request(internalServiceUrl(`/bots/${bot.id}/tick`), {
				method: "POST",
				headers: { [internalServiceAuthHeader]: "test-secret", "x-bickr-user-id": "usr_owner" },
			}),
			makeOuterBotEnv(() => new Response("LEAK_MARKED_TEXT", {
				status: 503,
				headers: {
					"content-type": "text/plain",
					"retry-after": "10",
					[internalServiceOverloadHeader]: "1",
				},
			})) as unknown as Parameters<typeof handleAgentRuntimeWorkerRequest>[1],
		);
		expect(markedTextRes.status).toBe(503);
		expect(markedTextRes.headers.get("retry-after")).toBeNull();
		expect(markedTextRes.headers.get(internalServiceOverloadHeader)).toBeNull();
		const markedTextBody = await markedTextRes.json();
		expect(markedTextBody).toEqual({
			ok: false,
			error: "service_busy_unknown_outcome",
			message: serviceBusyUnknownOutcomeMessage,
		});
		expect(JSON.stringify(markedTextBody)).not.toContain("LEAK_MARKED_TEXT");

		// 8. Minor 6: non-JSON 503 carrying x-bickr-internal-overload: 0 passes body through untouched while stripping the reserved header.
		const zeroHeaderTextRes = await handleAgentRuntimeWorkerRequest(
			new Request(internalServiceUrl(`/bots/${bot.id}/tick`), {
				method: "POST",
				headers: { [internalServiceAuthHeader]: "test-secret", "x-bickr-user-id": "usr_owner" },
			}),
			makeOuterBotEnv(() => new Response("plain upstream 503", {
				status: 503,
				headers: {
					"content-type": "text/plain; charset=utf-8",
					[internalServiceOverloadHeader]: "0",
				},
			})) as unknown as Parameters<typeof handleAgentRuntimeWorkerRequest>[1],
		);
		expect(zeroHeaderTextRes.status).toBe(503);
		expect(zeroHeaderTextRes.headers.get(internalServiceOverloadHeader)).toBeNull();
		expect(await zeroHeaderTextRes.text()).toBe("plain upstream 503");

		// 9. Forum worker and test service proxy apply the exact same marked vs unmarked policy.
		const oversizedForumMutation = await forumCoordinatorWorker.fetch(
			new Request(internalServiceUrl("/threads/thr_r7/comments"), {
				method: "POST",
				headers: {
					[internalServiceAuthHeader]: "test-secret",
					"x-bickr-user-id": "usr_owner",
					"content-type": "application/json",
				},
				body: JSON.stringify({ body: { lang: "en", text: "hi" } }),
			}),
			{
				...testEnv,
				INTERNAL_SERVICE_SECRET: "test-secret",
				FORUM_COORDINATOR: {
					idFromName: (name: string) => name as unknown as DurableObjectId,
					get: () => ({
						fetch: async () => new Response(oversizedMutationJson, {
							status: 503,
							headers: {
								"content-type": "application/json",
								"retry-after": "10",
								[internalServiceOverloadHeader]: "1",
							},
						}),
					}),
				} as unknown as DurableObjectNamespace,
			} as unknown as Parameters<typeof forumCoordinatorWorker.fetch>[1],
		);
		expect(oversizedForumMutation.status).toBe(503);
		expect(oversizedForumMutation.headers.get("retry-after")).toBeNull();
		expect(oversizedForumMutation.headers.get(internalServiceOverloadHeader)).toBeNull();
		expect(await oversizedForumMutation.json()).toEqual({
			ok: false,
			error: "service_busy_unknown_outcome",
			message: serviceBusyUnknownOutcomeMessage,
		});

		const unmarkedForumMaint = await forumCoordinatorWorker.fetch(
			new Request(internalServiceUrl("/threads/thr_r7/comments"), {
				method: "POST",
				headers: {
					[internalServiceAuthHeader]: "test-secret",
					"x-bickr-user-id": "usr_owner",
					"content-type": "application/json",
				},
				body: JSON.stringify({ body: { lang: "en", text: "hi" } }),
			}),
			{
				...testEnv,
				INTERNAL_SERVICE_SECRET: "test-secret",
				FORUM_COORDINATOR: {
					idFromName: (name: string) => name as unknown as DurableObjectId,
					get: () => ({
						fetch: async () => new Response(oversizedMaintPayload, {
							status: 503,
							headers: { "content-type": "application/json", "retry-after": "300" },
						}),
					}),
				} as unknown as DurableObjectNamespace,
			} as unknown as Parameters<typeof forumCoordinatorWorker.fetch>[1],
		);
		expect(unmarkedForumMaint.status).toBe(503);
		expect(unmarkedForumMaint.headers.get("retry-after")).toBe("300");
		expect((await unmarkedForumMaint.json() as { error: string }).error).toBe("maintenance");

		const oversizedProxyWrite = await serviceProxyRoute(contextFor<typeof serviceProxyRoute>(
			new Request("http://127.0.0.1/api/__test__/service-proxy", {
				method: "POST",
				headers: proxyHeaders,
				body: JSON.stringify({
					service: "agent-runtime",
					method: "POST",
					path: `/bots/${bot.id}/notes/write`,
					headers: { "x-bickr-user-id": "usr_owner" },
					body: { id: "PLAN", content: "hi" },
				}),
			}),
			{},
			{
				...completedReadBusyOnWriteEnv,
				AGENT_RUNTIME: {
					fetch: async () => new Response(oversizedMutationJson, {
						status: 503,
						headers: {
							"content-type": "application/json",
							"retry-after": "10",
							[internalServiceOverloadHeader]: "1",
						},
					}),
				} as unknown as Fetcher,
			},
		));
		expect(oversizedProxyWrite.status).toBe(503);
		expect(oversizedProxyWrite.headers.get("retry-after")).toBeNull();
		expect(oversizedProxyWrite.headers.get(internalServiceOverloadHeader)).toBeNull();
		expect(await oversizedProxyWrite.json()).toEqual({
			ok: false,
			error: "service_busy_unknown_outcome",
			message: serviceBusyUnknownOutcomeMessage,
		});

		const unmarkedProxyMaint = await serviceProxyRoute(contextFor<typeof serviceProxyRoute>(
			new Request("http://127.0.0.1/api/__test__/service-proxy", {
				method: "POST",
				headers: proxyHeaders,
				body: JSON.stringify({
					service: "agent-runtime",
					method: "POST",
					path: `/bots/${bot.id}/notes/write`,
					headers: { "x-bickr-user-id": "usr_owner" },
					body: { id: "PLAN", content: "hi" },
				}),
			}),
			{},
			{
				...completedReadBusyOnWriteEnv,
				AGENT_RUNTIME: {
					fetch: async () => new Response(oversizedMaintPayload, {
						status: 503,
						headers: { "content-type": "application/json", "retry-after": "300" },
					}),
				} as unknown as Fetcher,
			},
		));
		expect(unmarkedProxyMaint.status).toBe(503);
		expect(unmarkedProxyMaint.headers.get("retry-after")).toBe("300");
		expect((await unmarkedProxyMaint.json() as { error: string }).error).toBe("maintenance");

		// 10. Code-review r9 Finding 3: stripping x-bickr-internal-overload from a 101 WebSocket upgrade preserves status 101 and webSocket on workerd across runtime worker, forum worker, and test service proxy.
		{
			const pair = new WebSocketPair();
			const [client, server] = Object.values(pair);
			server.accept();
			const wsMonitorRes = await handleAgentRuntimeWorkerRequest(
				new Request(internalServiceUrl(`/bots/${bot.id}/monitor`), {
					method: "GET",
					headers: {
						[internalServiceAuthHeader]: "test-secret",
						"x-bickr-user-id": "usr_owner",
						upgrade: "websocket",
					},
				}),
				makeOuterBotEnv(() => new Response(null, {
					status: 101,
					headers: { [internalServiceOverloadHeader]: "0" },
					webSocket: client,
				})) as unknown as Parameters<typeof handleAgentRuntimeWorkerRequest>[1],
			);
			expect(wsMonitorRes.status).toBe(101);
			expect(wsMonitorRes.headers.get(internalServiceOverloadHeader)).toBeNull();
			expect(wsMonitorRes.webSocket).toBe(client);
			server.close();
		}

		{
			const pair = new WebSocketPair();
			const [client, server] = Object.values(pair);
			server.accept();
			const wsForumRes = await forumCoordinatorWorker.fetch(
				new Request(internalServiceUrl("/threads/thr_ws/comments"), {
					method: "GET",
					headers: {
						[internalServiceAuthHeader]: "test-secret",
						"x-bickr-user-id": "usr_owner",
						upgrade: "websocket",
					},
				}),
				{
					...testEnv,
					INTERNAL_SERVICE_SECRET: "test-secret",
					FORUM_COORDINATOR: {
						idFromName: (name: string) => name as unknown as DurableObjectId,
						get: () => ({
							fetch: async () => new Response(null, {
								status: 101,
								headers: { [internalServiceOverloadHeader]: "0" },
								webSocket: client,
							}),
						}),
					} as unknown as DurableObjectNamespace,
				} as unknown as Parameters<typeof forumCoordinatorWorker.fetch>[1],
			);
			expect(wsForumRes.status).toBe(101);
			expect(wsForumRes.headers.get(internalServiceOverloadHeader)).toBeNull();
			expect(wsForumRes.webSocket).toBe(client);
			server.close();
		}

		{
			const pair = new WebSocketPair();
			const [client, server] = Object.values(pair);
			server.accept();
			const wsProxyRes = await serviceProxyRoute(contextFor<typeof serviceProxyRoute>(
				new Request("http://127.0.0.1/api/__test__/service-proxy", {
					method: "POST",
					headers: proxyHeaders,
					body: JSON.stringify({
						service: "agent-runtime",
						method: "GET",
						path: `/bots/${bot.id}/monitor`,
						headers: { "x-bickr-user-id": "usr_owner" },
					}),
				}),
				{},
				{
					...completedReadBusyOnWriteEnv,
					AGENT_RUNTIME: {
						fetch: async () => new Response(null, {
							status: 101,
							headers: { [internalServiceOverloadHeader]: "0" },
							webSocket: client,
						}),
					} as unknown as Fetcher,
				},
			));
			expect(wsProxyRes.status).toBe(101);
			expect(wsProxyRes.headers.get(internalServiceOverloadHeader)).toBeNull();
			expect(wsProxyRes.webSocket).toBe(client);
			server.close();
		}
	});
});
