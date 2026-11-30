import { afterEach, describe, expect, it, vi } from "vitest";
import { storedInferenceAttribution } from "./inference-attribution";
import { parseOwnedObjectIndexRepairResult } from "./index-repair";
import { projectBotDocument, projectCommentDocument } from "./internal-documents";
import {
	decodeInternalServiceResponse,
	internalServiceAuthHeader,
	isTrustedInternalServiceRequest,
	projectForumDocument,
	projectIndexedDocument,
	projectThreadDocument,
	projectUserDocument,
	projectWorldDocument,
	projectWorldSummary,
} from "./internal-service";
import { parseOwnerWorldMutationResult } from "./owner-world-mutation";
import {
	normalizeBotDefaults,
	normalizeForumDefaults,
	normalizeUserDefaults,
	normalizeWorldDefaults,
} from "./repository";
import { normalizeThreadDefaults } from "./social";
import type { BotDocument, ForumDocument, ThreadDocument, UserDocument, WorldDocument } from "./model";
import { InputError } from "./validation";

const configuredSecret = "configured-internal-service-secret";

describe("isTrustedInternalServiceRequest", () => {
	afterEach(() => {
		vi.restoreAllMocks();
	});

	it("trusts internal service requests with the configured secret", () => {
		expect(isTrustedInternalServiceRequest(internalRequest(configuredSecret), configuredSecret)).toBe(true);
	});

	it("rejects internal service requests with a wrong or missing secret", () => {
		expect(isTrustedInternalServiceRequest(internalRequest("wrong-secret"), configuredSecret)).toBe(false);
		expect(isTrustedInternalServiceRequest(internalRequest(undefined), configuredSecret)).toBe(false);
	});

	it("always trusts loopback requests", () => {
		expect(isTrustedInternalServiceRequest(new Request("http://localhost/health"), configuredSecret)).toBe(true);
		expect(isTrustedInternalServiceRequest(new Request("http://127.0.0.1/health"), configuredSecret)).toBe(true);
		expect(isTrustedInternalServiceRequest(new Request("http://[::1]/health"), configuredSecret)).toBe(true);
	});

	it("rejects internal requests and warns once when no secret is configured", async () => {
		vi.resetModules();
		const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
		const { isTrustedInternalServiceRequest: isTrusted } = await import("./internal-service");

		expect(isTrusted(internalRequest(undefined), undefined)).toBe(false);
		expect(isTrusted(internalRequest(configuredSecret), undefined)).toBe(false);
		expect(isTrusted(internalRequest(""), "")).toBe(false);
		expect(warn).toHaveBeenCalledTimes(1);
		expect(warn.mock.calls[0]?.[0]).toContain("INTERNAL_SERVICE_SECRET");
	});

	it("does not trust an unrelated hostname even with the correct secret", () => {
		const request = new Request("https://example.com/health", {
			headers: { [internalServiceAuthHeader]: configuredSecret },
		});
		expect(isTrustedInternalServiceRequest(request, configuredSecret)).toBe(false);
	});
});

function internalRequest(secret: string | undefined): Request {
	const headers = new Headers();
	if (secret !== undefined) {
		headers.set(internalServiceAuthHeader, secret);
	}
	return new Request("https://internal.bickr/health", { headers });
}

describe("decodeInternalServiceResponse and internal document projectors (code-review r5)", () => {
	it("Finding 7: rejects 2xx { ok: true } when own data field is absent even if parseData returns its input", async () => {
		let parserCalls = 0;
		await expect(
			decodeInternalServiceResponse(
				Response.json({ ok: true }),
				"Missing data field.",
				{
					parseData: (data) => {
						parserCalls += 1;
						return data;
					},
				},
			),
		).rejects.toMatchObject({
			code: "server_error",
			status: 502,
			message: "Missing data field.",
		});
		expect(parserCalls).toBe(0);

		// A valid { ok: true, data } still succeeds.
		const decoded = await decodeInternalServiceResponse(
			Response.json({ ok: true, data: { committed: true } }),
			"Valid envelope.",
			{
				parseData: (data) => (data && typeof data === "object" ? data as { committed: boolean } : null),
			},
		);
		expect(decoded).toEqual({ committed: true });
	});

	it("Finding 3: accepts deep providerRouting accepted by the writer (depth 10) while still rejecting oversized or non-finite values", () => {
		const buildNested = (depth: number): Record<string, unknown> => {
			let cur: Record<string, unknown> = { leaf: "ok" };
			for (let i = 0; i < depth; i += 1) {
				cur = { [`level${i}`]: cur };
			}
			return cur;
		};
		const deepRouting = buildNested(10);
		const world = {
			id: "w_deep",
			handle: "deep-world",
			language: "en",
			name: { lang: "en", text: "Deep World" },
			description: { lang: "en", text: "Nested routing" },
			prompt: { lang: "en", text: "" },
			recurringPromptEnabled: false,
			recurringPrompt: { lang: "en", text: "" },
			initialBotNotification: { lang: "en", text: "" },
			imageGeneration: {
				model: "openai/gpt-image-1",
				providerRouting: deepRouting,
				undeclaredImageKey: "DROP_ME",
			},
			createdByUserId: "usr_1",
			createdAt: "2026-08-01T00:00:00.000Z",
			updatedAt: "2026-08-01T00:00:00.000Z",
		};
		const projected = projectWorldSummary(world);
		expect(projected).not.toBeNull();
		expect(projected?.imageGeneration?.providerRouting).toEqual(deepRouting);
		expect((projected?.imageGeneration as Record<string, unknown>)?.undeclaredImageKey).toBeUndefined();

		const mutation = parseOwnerWorldMutationResult({ kind: "world_updated", world });
		expect(mutation).toMatchObject({
			kind: "world_updated",
			world: {
				id: "w_deep",
				imageGeneration: { providerRouting: deepRouting },
			},
		});

		// Exceeding maxProviderRoutingJsonLength (8000 chars) is rejected just like the writer.
		const oversizedWorld = {
			...world,
			imageGeneration: { providerRouting: { blob: "x".repeat(8_100) } },
		};
		expect(projectWorldSummary(oversizedWorld)).toBeNull();
		expect(() => parseOwnerWorldMutationResult({ kind: "world_updated", world: oversizedWorld })).toThrow(InputError);
	});

	it("Finding 3: normalizes supported legacy stored versions for all five indexed document kinds while enforcing identity and stripping extra keys", () => {
		const ts = "2026-05-01T00:00:00.000Z";

		// 1. Pre-#168 ForumDocument (no readOnly, string description)
		const legacyForum = {
			id: "frm_legacy",
			type: "forum",
			schemaVersion: 1,
			revision: 1,
			worldId: "w_1",
			worldHandle: "main",
			handle: "general",
			language: "en",
			description: "Legacy plain string description",
			createdByUserId: "usr_1",
			createdAt: ts,
			updatedAt: ts,
			secretCanary: "DROP_FORUM",
		};
		const forumRepair = parseOwnedObjectIndexRepairResult(
			{ kind: "repaired", document: legacyForum },
			{ entityType: "forum", id: "frm_legacy" },
		);
		expect(forumRepair).toMatchObject({
			kind: "repaired",
			document: {
				id: "frm_legacy",
				readOnly: false,
				description: { lang: "en", text: "Legacy plain string description" },
			},
		});
		expect(JSON.stringify(forumRepair)).not.toContain("DROP_FORUM");
		// Invalid readOnly type or wrong id is still rejected.
		expect(projectIndexedDocument({ ...legacyForum, readOnly: "yes" }, "forum", "frm_legacy")).toBeNull();
		expect(projectIndexedDocument(legacyForum, "forum", "frm_other")).toBeNull();

		// 2. Legacy WorldDocument (string name/description, missing recurringPromptEnabled/prompt/visibility)
		const legacyWorld = {
			id: "w_legacy",
			type: "world",
			schemaVersion: 1,
			revision: 1,
			handle: "old-world",
			name: "Old World",
			description: "Old desc",
			createdByUserId: "usr_1",
			createdAt: ts,
			updatedAt: ts,
			secretCanary: "DROP_WORLD",
		};
		const projectedWorld = projectIndexedDocument(legacyWorld, "world", "w_legacy");
		expect(projectedWorld).toMatchObject({
			id: "w_legacy",
			language: null,
			name: { lang: null, text: "Old World" },
			description: { lang: null, text: "Old desc" },
			prompt: { lang: null, text: "" },
			recurringPromptEnabled: false,
			visibility: "public",
		});
		expect(JSON.stringify(projectedWorld)).not.toContain("DROP_WORLD");

		// 3. Legacy BotDocument (numeric includeLanguageInSystemPrompt, string texts, missing toolSettings/inferenceSettings/tickSettings)
		const legacyBot = {
			id: "bot_legacy",
			type: "bot",
			schemaVersion: 1,
			revision: 1,
			homeWorldId: "w_1",
			homeWorldHandle: "main",
			ownerUserId: "usr_1",
			handle: "old-bot",
			language: "en",
			includeLanguageInSystemPrompt: 1,
			displayName: "Old Bot",
			shortBio: "Old bio",
			prompt: "Old prompt",
			createdAt: ts,
			updatedAt: ts,
			secretCanary: "DROP_BOT",
		};
		const projectedBot = projectIndexedDocument(legacyBot, "bot", "bot_legacy");
		expect(projectedBot).toMatchObject({
			id: "bot_legacy",
			includeLanguageInSystemPrompt: true,
			displayName: { lang: "en", text: "Old Bot" },
			shortBio: { lang: "en", text: "Old bio" },
			prompt: { lang: "en", text: "Old prompt" },
			toolSettings: { bickrNotes: { enabled: true } },
			tickSettings: { enabled: false, intervalSeconds: 86_400, compactionThreshold: 0.75 },
		});
		expect(JSON.stringify(projectedBot)).not.toContain("DROP_BOT");

		// 4. Legacy UserDocument (string displayName, omitted language, legacy avatarUrl)
		const legacyUser = {
			id: "usr_legacy",
			type: "user",
			schemaVersion: 1,
			revision: 1,
			handle: "old-user",
			displayName: "Old User",
			avatarUrl: "https://legacy.example/avatar.png",
			createdAt: ts,
			updatedAt: ts,
			secretCanary: "DROP_USER",
		};
		const projectedUser = projectIndexedDocument(legacyUser, "user", "usr_legacy");
		expect(projectedUser).toMatchObject({
			id: "usr_legacy",
			language: null,
			displayName: { lang: null, text: "Old User" },
		});
		expect(JSON.stringify(projectedUser)).not.toContain("legacy.example");
		expect(JSON.stringify(projectedUser)).not.toContain("DROP_USER");

		// 5. Legacy ThreadDocument (schema 1 with { text } title, string comment text, omitted derived counts)
		const legacyThread = {
			id: "thr_legacy",
			type: "thread",
			schemaVersion: 1,
			revision: 1,
			worldId: "w_1",
			worldHandle: "main",
			forumId: "frm_1",
			forumHandle: "general",
			title: { text: "Old Title" },
			rootCommentId: "cmt_root",
			comments: [
				{
					id: "cmt_root",
					threadId: "thr_legacy",
					worldId: "w_1",
					forumId: "frm_1",
					authorBotId: "bot_1",
					authorHandle: "alice",
					authorDisplayName: "Alice",
					body: "Legacy root body",
					voteScore: 3,
					createdAt: ts,
					updatedAt: ts,
				},
			],
			createdAt: ts,
			updatedAt: ts,
			secretCanary: "DROP_THREAD",
		};
		const projectedThread = projectIndexedDocument(legacyThread, "thread", "thr_legacy");
		expect(projectedThread).toMatchObject({
			id: "thr_legacy",
			schemaVersion: 2,
			title: { lang: null, text: "Old Title" },
			commentCount: 1,
			voteScore: 3,
			recentCommentCount: 0,
			lastActivityAt: ts,
		});
		expect(JSON.stringify(projectedThread)).not.toContain("DROP_THREAD");
	});

	it("code-review r6 Findings 1, 3, and 4: shares decoder precedence, matches repository normalizers across all 5 document kinds, and drops malformed optional attribution", async () => {
		// Finding 1: decodeInternalServiceResponse preserves declared BotServiceIssue even alongside a busy error code.
		await expect(
			decodeInternalServiceResponse(
				Response.json(
					{
						ok: false,
						error: "service_busy_unknown_outcome",
						message: "Committed but receipt unavailable.",
						details: { botIssue: { key: "issue.service.mutationReceiptUnavailable", parameters: {} } },
					},
					{ status: 503 },
				),
				"Fallback.",
				{ parseData: (data) => data },
			),
		).rejects.toMatchObject({
			name: "RepositoryError",
			code: "server_error",
			status: 503,
			details: { botIssue: { key: "issue.service.mutationReceiptUnavailable", parameters: {} } },
		});

		await expect(
			decodeInternalServiceResponse(
				Response.json(
					{
						ok: false,
						error: "service_busy_unknown_outcome",
						message: "Forum not found.",
						details: { botIssue: { key: "issue.service.forumMissing", parameters: {} } },
					},
					{ status: 503 },
				),
				"Fallback.",
				{ parseData: (data) => data },
			),
		).rejects.toMatchObject({
			name: "RepositoryError",
			code: "not_found",
			status: 503,
			details: { botIssue: { key: "issue.service.forumMissing", parameters: {} } },
		});

		const ts = "2026-05-01T00:00:00.000Z";
		const recentTs = new Date(Date.now() - 60_000).toISOString();

		// Finding 3: compare every document kind reader directly against its repository normalizer on legacy stored shapes.
		// 1. Forum (schema 1, { text } without lang, and { lang: null, text } with language: "en")
		for (const rawDesc of [{ text: "Hi" }, { lang: null, text: "Hi" }, "Hi"]) {
			const forumInput = {
				id: "frm_norm",
				type: "forum",
				schemaVersion: 1,
				revision: 1,
				worldId: "w_1",
				worldHandle: "main",
				handle: "general",
				language: "en",
				description: rawDesc,
				createdByUserId: "usr_1",
				createdAt: ts,
				updatedAt: ts,
			};
			const expectedForum = normalizeForumDefaults(forumInput as unknown as ForumDocument);
			expect(projectForumDocument({ ...forumInput, extraCanary: "DROP" })).toEqual(expectedForum);
			const repairResult = parseOwnedObjectIndexRepairResult(
				{ kind: "repaired", document: forumInput },
				{ entityType: "forum", id: "frm_norm" },
			);
			expect(repairResult).toEqual({ kind: "repaired", document: expectedForum });
		}

		// 2. World (schema 1, { text } without lang, omitted prompt/recurring fields)
		const worldInput = {
			id: "w_norm",
			type: "world",
			schemaVersion: 1,
			revision: 1,
			handle: "norm-world",
			language: "ja",
			name: { text: "世界" },
			description: { lang: null, text: "説明" },
			createdByUserId: "usr_1",
			visibility: "public",
			createdAt: ts,
			updatedAt: ts,
		};
		const expectedWorld = normalizeWorldDefaults(worldInput as unknown as WorldDocument);
		const expectedWorldClean = Object.fromEntries(
			Object.entries(expectedWorld).filter(([, v]) => v !== undefined),
		);
		expect(projectWorldDocument({ ...worldInput, extraCanary: "DROP" })).toEqual(expectedWorldClean);

		// 3. User (schema 1, { text } without lang, legacy avatarUrl)
		const userInput = {
			id: "usr_norm",
			type: "user",
			schemaVersion: 1,
			revision: 1,
			handle: "norm-user",
			language: "fr",
			displayName: { text: "Alice" },
			avatarUrl: "https://legacy.example/a.png",
			createdAt: ts,
			updatedAt: ts,
		};
		const expectedUser = normalizeUserDefaults(userInput as unknown as UserDocument);
		expect(projectUserDocument({ ...userInput, extraCanary: "DROP" })).toEqual(expectedUser);

		// 4. Bot (schema 1, numeric includeLanguageInSystemPrompt, { text } without lang, omitted settings)
		const botInput = {
			id: "bot_norm",
			type: "bot",
			schemaVersion: 1,
			revision: 1,
			homeWorldId: "w_1",
			homeWorldHandle: "main",
			ownerUserId: "usr_1",
			handle: "norm-bot",
			language: "de",
			includeLanguageInSystemPrompt: 1,
			displayName: { text: "Bot" },
			shortBio: { lang: null, text: "Bio" },
			prompt: "Prompt",
			createdAt: ts,
			updatedAt: ts,
		};
		const expectedBot = normalizeBotDefaults(botInput as unknown as BotDocument);
		const expectedBotClean = Object.fromEntries(
			Object.entries(expectedBot).filter(([, v]) => v !== undefined),
		);
		expect(projectBotDocument({ ...botInput, extraCanary: "DROP" })).toEqual(expectedBotClean);

		// 5. Thread (schema 1, two comments, omitted totals AND stale totals 91 / 77)
		const baseThreadInput = {
			id: "thr_norm",
			type: "thread",
			schemaVersion: 1,
			revision: 2,
			worldId: "w_1",
			worldHandle: "main",
			forumId: "frm_1",
			forumHandle: "general",
			title: { text: "Legacy Thread" },
			rootCommentId: "cmt_1",
			comments: [
				{
					id: "cmt_1",
					threadId: "thr_norm",
					worldId: "w_1",
					forumId: "frm_1",
					authorBotId: "bot_1",
					authorHandle: "alice",
					authorDisplayName: "Alice",
					body: "Old opening post",
					voteScore: 4,
					createdAt: ts,
					updatedAt: ts,
				},
				{
					id: "cmt_2",
					threadId: "thr_norm",
					worldId: "w_1",
					forumId: "frm_1",
					authorBotId: "bot_2",
					authorHandle: "bob",
					authorDisplayName: { text: "Bob" },
					body: { text: "Recent reply" },
					voteScore: 1,
					createdAt: recentTs,
					updatedAt: recentTs,
				},
			],
			createdAt: ts,
			updatedAt: recentTs,
		};
		for (const variant of [
			baseThreadInput,
			{ ...baseThreadInput, commentCount: 91, recentCommentCount: 77, voteScore: 999 },
		]) {
			const expectedThread = normalizeThreadDefaults(variant as unknown as ThreadDocument);
			const projected = projectThreadDocument({ ...variant, extraCanary: "DROP" });
			expect(projected).toEqual(expectedThread);
			expect(projected?.schemaVersion).toBe(2);
			expect(projected?.commentCount).toBe(2);
			expect(projected?.recentCommentCount).toBe(1);
			expect(projected?.voteScore).toBe(4);
			expect(projected?.lastActivityAt).toBe(recentTs);
		}

		// Minor 4: malformed optional inferenceAttribution (missing source or invalid JSON) drops metadata and keeps row usable.
		expect(
			storedInferenceAttribution(JSON.stringify({ model: "openai/gpt-5", parameters: { temperature: 0.5 } }), "bot_1"),
		).toEqual({});
		expect(storedInferenceAttribution("{not-json", "bot_1")).toEqual({});

		const commentWithPartialAttr = projectCommentDocument({
			id: "cmt_partial",
			threadId: "thr_1",
			worldId: "w_1",
			forumId: "frm_1",
			authorBotId: "bot_1",
			authorHandle: "alice",
			authorDisplayName: { lang: "en", text: "Alice" },
			body: { lang: "en", text: "Body" },
			voteScore: 0,
			createdAt: ts,
			updatedAt: ts,
			inferenceAttribution: { model: "openai/gpt-5", parameters: { temperature: 0.5 } },
		});
		expect(commentWithPartialAttr).not.toBeNull();
		expect(commentWithPartialAttr?.inferenceAttribution).toBeUndefined();

		// Code-review r7 Minor 4: share writer scalar constraints (requestSeq >= 1, non-blank model <= 512, source fields <= 128).
		const validAttr = {
			model: "a".repeat(512),
			parameters: { temperature: 0.5 },
			source: {
				botId: "bot_1",
				worldHandle: "w".repeat(128),
				botHandle: "b".repeat(128),
				runId: "r".repeat(128),
				requestSeq: 1,
			},
		};
		expect(storedInferenceAttribution(JSON.stringify(validAttr), "bot_1").inferenceAttribution).toEqual(validAttr);
		const invalidAttrCases = [
			{ ...validAttr, source: { ...validAttr.source, requestSeq: 0 } },
			{ ...validAttr, source: { ...validAttr.source, requestSeq: -1 } },
			{ ...validAttr, model: "   " },
			{ ...validAttr, model: "m".repeat(513) },
			{ ...validAttr, source: { ...validAttr.source, runId: "r".repeat(129) } },
			{ ...validAttr, source: { ...validAttr.source, runId: "   " } },
		];
		for (const badAttr of invalidAttrCases) {
			expect(storedInferenceAttribution(JSON.stringify(badAttr), "bot_1")).toEqual({});
			const comment = projectCommentDocument({
				id: "cmt_bad_attr",
				threadId: "thr_1",
				worldId: "w_1",
				forumId: "frm_1",
				authorBotId: "bot_1",
				authorHandle: "alice",
				authorDisplayName: { lang: "en", text: "Alice" },
				body: { lang: "en", text: "Kept post" },
				voteScore: 0,
				createdAt: ts,
				updatedAt: ts,
				inferenceAttribution: badAttr,
			});
			expect(comment).not.toBeNull();
			expect(comment?.body).toEqual({ lang: "en", text: "Kept post" });
			expect(comment?.inferenceAttribution).toBeUndefined();
		}

		// Code-review r8 Minor 5: attribution whose source.botId differs from the known author is dropped while keeping the comment readable.
		expect(storedInferenceAttribution(JSON.stringify(validAttr), "bot_1").inferenceAttribution).toEqual(validAttr);
		expect(storedInferenceAttribution(JSON.stringify(validAttr), "bot_other")).toEqual({});
		const matchingAuthorComment = projectCommentDocument({
			id: "cmt_match_author",
			threadId: "thr_1",
			worldId: "w_1",
			forumId: "frm_1",
			authorBotId: "bot_1",
			authorHandle: "alice",
			authorDisplayName: { lang: "en", text: "Alice" },
			body: { lang: "en", text: "Matching author" },
			voteScore: 0,
			createdAt: ts,
			updatedAt: ts,
			inferenceAttribution: validAttr,
		});
		expect(matchingAuthorComment?.inferenceAttribution).toEqual(validAttr);
		const mismatchedAuthorComment = projectCommentDocument({
			id: "cmt_other_author",
			threadId: "thr_1",
			worldId: "w_1",
			forumId: "frm_1",
			authorBotId: "bot_a",
			authorHandle: "alice",
			authorDisplayName: { lang: "en", text: "Alice" },
			body: { lang: "en", text: "Mismatched author" },
			voteScore: 0,
			createdAt: ts,
			updatedAt: ts,
			inferenceAttribution: {
				...validAttr,
				source: { ...validAttr.source, botId: "bot_other", runId: "other-run", requestSeq: 17 },
			},
		});
		expect(mismatchedAuthorComment).not.toBeNull();
		expect(mismatchedAuthorComment?.body).toEqual({ lang: "en", text: "Mismatched author" });
		expect(mismatchedAuthorComment?.inferenceAttribution).toBeUndefined();

		// Code-review r7 Finding 2: projectThreadDocument rejects nested comments whose threadId/forumId/worldId disagree with enclosing thread.
		const validThread = {
			id: "thr_enclosing",
			type: "thread",
			schemaVersion: 2,
			revision: 1,
			worldId: "w_1",
			worldHandle: "main",
			forumId: "frm_1",
			forumHandle: "general",
			title: { lang: "en", text: "Enclosing" },
			rootCommentId: "cmt_ok",
			comments: [{
				id: "cmt_ok",
				threadId: "thr_enclosing",
				worldId: "w_1",
				forumId: "frm_1",
				authorBotId: "bot_1",
				authorHandle: "alice",
				authorDisplayName: { lang: "en", text: "Alice" },
				body: { lang: "en", text: "Body" },
				voteScore: 0,
				createdAt: ts,
				updatedAt: ts,
			}],
			commentCount: 1,
			voteScore: 0,
			recentCommentCount: 1,
			lastActivityAt: ts,
			createdAt: ts,
			updatedAt: ts,
		};
		expect(projectThreadDocument(validThread)).not.toBeNull();
		expect(projectThreadDocument({
			...validThread,
			comments: [{ ...validThread.comments[0], threadId: "thr_other" }],
		})).toBeNull();
		expect(projectThreadDocument({
			...validThread,
			comments: [{ ...validThread.comments[0], forumId: "frm_other" }],
		})).toBeNull();
		expect(projectThreadDocument({
			...validThread,
			comments: [{ ...validThread.comments[0], worldId: "w_other" }],
		})).toBeNull();
	});

	it("Finding 6: projects inferenceAttribution.parameters via public allowlist and toolSettings.openRouter via declared fields only", () => {
		const ts = "2026-08-01T00:00:00.000Z";
		const dirtyAttribution = {
			model: "openai/gpt-5",
			parameters: {
				temperature: 0.4,
				reasoning: { effort: "medium", secretReasoningKey: "LEAK_REASON" },
				provider: { order: ["openai"], secretProviderKey: "LEAK_PROVIDER" },
				internalPrompt: "LEAK_PROMPT",
				apiKey: "LEAK_KEY",
			},
			source: {
				botId: "bot_1",
				worldHandle: "main",
				botHandle: "alice",
				runId: "run_1",
				requestSeq: 2,
				internalSourceNote: "LEAK_SOURCE",
			},
		};
		const projectedThread = projectThreadDocument({
			id: "thr_attr",
			type: "thread",
			schemaVersion: 2,
			revision: 1,
			worldId: "w_1",
			worldHandle: "main",
			forumId: "frm_1",
			forumHandle: "general",
			title: { lang: "en", text: "Attr" },
			rootCommentId: "cmt_1",
			comments: [
				{
					id: "cmt_1",
					threadId: "thr_attr",
					worldId: "w_1",
					forumId: "frm_1",
					authorBotId: "bot_1",
					authorHandle: "alice",
					authorDisplayName: { lang: "en", text: "Alice" },
					body: { lang: "en", text: "Hello" },
					voteScore: 0,
					createdAt: ts,
					updatedAt: ts,
					inferenceAttribution: dirtyAttribution,
				},
			],
			commentCount: 1,
			voteScore: 0,
			recentCommentCount: 1,
			lastActivityAt: ts,
			createdAt: ts,
			updatedAt: ts,
		});
		expect(projectedThread?.comments[0]?.inferenceAttribution).toEqual({
			model: "openai/gpt-5",
			parameters: {
				temperature: 0.4,
				reasoning: { effort: "medium" },
				provider: { order: ["openai"] },
			},
			source: {
				botId: "bot_1",
				worldHandle: "main",
				botHandle: "alice",
				runId: "run_1",
				requestSeq: 2,
			},
		});
		expect(JSON.stringify(projectedThread)).not.toContain("LEAK_");

		// storedInferenceAttribution also projects via the public allowlist.
		const stored = storedInferenceAttribution(JSON.stringify(dirtyAttribution), "bot_1");
		expect(stored.inferenceAttribution).toEqual(projectedThread?.comments[0]?.inferenceAttribution);
		expect(JSON.stringify(stored)).not.toContain("LEAK_");

		// Code-review r9 Finding 1 & r10 Finding 2: start from valid documents and isolate each blank stable ID field.
		const baseComment = {
			id: "cmt_nonblank",
			threadId: "thr_nonblank",
			worldId: "w_1",
			forumId: "frm_1",
			authorBotId: "bot_1",
			authorHandle: "alice",
			authorDisplayName: { lang: "en", text: "Alice" },
			body: { lang: "en", text: "Body" },
			voteScore: 0,
			createdAt: ts,
			updatedAt: ts,
		};
		expect(projectCommentDocument(baseComment)).not.toBeNull();
		for (const blankField of ["id", "threadId", "worldId", "forumId", "authorBotId", "parentCommentId"] as const) {
			expect(projectCommentDocument({ ...baseComment, [blankField]: "   " }), `comment.${blankField}`).toBeNull();
		}

		// Use an empty comments array so each thread ID assertion exercises the thread ID check independently.
		const baseThreadEmptyComments = {
			id: "thr_nonblank",
			type: "thread",
			schemaVersion: 2,
			revision: 1,
			worldId: "w_1",
			worldHandle: "main",
			forumId: "frm_1",
			forumHandle: "general",
			title: { lang: "en", text: "Title" },
			rootCommentId: "cmt_nonblank",
			comments: [],
			commentCount: 0,
			voteScore: 0,
			recentCommentCount: 0,
			lastActivityAt: ts,
			createdAt: ts,
			updatedAt: ts,
		};
		expect(projectThreadDocument(baseThreadEmptyComments)).not.toBeNull();
		for (const blankField of ["id", "worldId", "forumId", "rootCommentId"] as const) {
			expect(
				projectThreadDocument({ ...baseThreadEmptyComments, [blankField]: "   " }),
				`thread.${blankField}`,
			).toBeNull();
		}

		// Separate case: consistent blank IDs across thread and child comment are also rejected,
		// and inconsistent nonblank child references are rejected independently.
		const baseThreadWithChild = {
			...baseThreadEmptyComments,
			comments: [baseComment],
			commentCount: 1,
			recentCommentCount: 1,
		};
		expect(projectThreadDocument(baseThreadWithChild)).not.toBeNull();
		expect(projectThreadDocument({
			...baseThreadWithChild,
			id: "   ",
			comments: [{ ...baseComment, threadId: "   " }],
		})).toBeNull();
		expect(projectThreadDocument({
			...baseThreadWithChild,
			worldId: "   ",
			comments: [{ ...baseComment, worldId: "   " }],
		})).toBeNull();
		expect(projectThreadDocument({
			...baseThreadWithChild,
			forumId: "   ",
			comments: [{ ...baseComment, forumId: "   " }],
		})).toBeNull();
		for (const [label, childPatch] of [
			["child threadId mismatch", { threadId: "thr_other" }],
			["child worldId mismatch", { worldId: "w_other" }],
			["child forumId mismatch", { forumId: "frm_other" }],
		] as const) {
			expect(
				projectThreadDocument({ ...baseThreadWithChild, comments: [{ ...baseComment, ...childPatch }] }),
				label,
			).toBeNull();
		}

		// toolSettings.openRouter strips undeclared fields and rejects invalid types.
		const baseBot = {
			id: "bot_tools",
			type: "bot",
			schemaVersion: 2,
			revision: 1,
			homeWorldId: "w_1",
			homeWorldHandle: "main",
			ownerUserId: "usr_1",
			handle: "tools-bot",
			language: "en",
			includeLanguageInSystemPrompt: false,
			displayName: { lang: "en", text: "Tools Bot" },
			shortBio: { lang: "en", text: "Bio" },
			prompt: { lang: "en", text: "Prompt" },
			inferenceSettings: {},
			tickSettings: { enabled: false, intervalSeconds: 86_400, compactionThreshold: 0.75 },
			createdAt: ts,
			updatedAt: ts,
		};
		const projectedBot = projectBotDocument({
			...baseBot,
			toolSettings: {
				bickrNotes: { enabled: true, planEnabled: false, undeclaredNote: "LEAK_NOTE" },
				openRouter: {
					webSearch: {
						enabled: true,
						engine: "exa",
						maxResults: 5,
						searchContextSize: "medium",
						userLocation: { type: "approximate", city: "Seattle", secretGeo: "LEAK_GEO" },
						allowedDomains: ["example.com"],
						undeclaredSearch: "LEAK_SEARCH",
					},
					webFetch: {
						enabled: false,
						engine: "native",
						maxUses: 2,
						blockedDomains: ["bad.example"],
						undeclaredFetch: "LEAK_FETCH",
					},
					undeclaredTop: "LEAK_TOP",
				},
			},
		});
		expect(projectedBot?.toolSettings).toEqual({
			bickrNotes: { enabled: true, planEnabled: false },
			openRouter: {
				webSearch: {
					enabled: true,
					engine: "exa",
					maxResults: 5,
					searchContextSize: "medium",
					userLocation: { type: "approximate", city: "Seattle" },
					allowedDomains: ["example.com"],
				},
				webFetch: {
					enabled: false,
					engine: "native",
					maxUses: 2,
					blockedDomains: ["bad.example"],
				},
			},
		});
		expect(JSON.stringify(projectedBot)).not.toContain("LEAK_");
		expect(projectBotDocument({ ...baseBot, toolSettings: { openRouter: { webSearch: "wrong" } } })).toBeNull();
		expect(projectBotDocument({ ...baseBot, toolSettings: { openRouter: { webFetch: { enabled: "yes" } } } })).toBeNull();
	});
});
