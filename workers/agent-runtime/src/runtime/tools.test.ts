import { activeBotIndexChainRows, isBotIndexChainQuery } from '@bickr/shared/bot-index-chain.test-support';
import { toolEventResult, settlementEvent } from './tool-events';
import { ResultContextScope } from './result-context-scope';
import { testViewRenderContext } from './result-render-context.test-support';
import { buildToolResultView, renderToolResultView } from './tool-result-views';
import type { ToolResultEnvelope } from '@bickr/shared/tool-results';
import { botText } from '../localization';
const text = botText('en');
import { describe, expect, it } from "vitest";
import type {
	BotPublicProfile,
	CommentDocument,
	LanguageTag,
	RequiredLocalizedText,
	ThreadDocument,
} from "@bickr/shared/model";
import { RepositoryError } from "@bickr/shared/repository";
import { ToolCallArgumentValidationError } from "../errors";
import {
	apiErrorPayload,
	repositoryErrorCode,
	selfCorrectionMessageForToolFailurePayload,
	toolFailurePayload,
} from "./bot-runtime";
import type { BotRuntimeEvent } from "@bickr/shared/model";
import type { RunContext, RuntimeBotDocument, RuntimeRow, ToolResult, ToolFailurePayload } from "../types";
import { normalizeToolArgs } from "./tool-args";
import {
	assertNoDuplicateReplyInToolResultRows,
	DuplicateReplyError,
	followToolSelfCorrectionMessage,
	planFollowToolTargets,
	RuntimeTools,
	type RuntimeToolsRuntime,
} from "./tools";

const enLang = "en" as LanguageTag;
const en = (text: string): RequiredLocalizedText => ({ lang: enLang, text });

describe("follow profile self-corrections", () => {
	it("treats all redundant follow targets as skipped", () => {
		const profiles = [profile("bot_self", "me"), profile("bot_alice", "alice")];
		const plan = planFollowToolTargets("bot_self", profiles, new Set(["bot_alice"]), true);
		const message = followToolSelfCorrectionMessage(text, "follow_profile", plan.skipped);

		expect(plan.validProfiles).toEqual([]);
		expect(plan.skipped).toEqual([
			{ username: "u/me", reason: "self_follow" },
			{ username: "u/alice", reason: "already_following" },
		]);
		expect(message).toContain("u/me");
		expect(message).toContain("u/alice");
		expect(message).toContain("follow_profile");
	});

	it("keeps valid follow targets and names skipped usernames", () => {
		const profiles = [profile("bot_alice", "alice"), profile("bot_bob", "bob")];
		const plan = planFollowToolTargets("bot_self", profiles, new Set(["bot_alice"]), true);
		const message = followToolSelfCorrectionMessage(text, "follow_profile", plan.skipped);

		expect(plan.validProfiles.map((item) => item.handle)).toEqual(["bob"]);
		expect(plan.skipped).toEqual([{ username: "u/alice", reason: "already_following" }]);
		expect(message).toContain("u/alice");
		expect(message).not.toContain("u/bob");
	});

	it("keeps valid unfollow targets and names not-followed usernames", () => {
		const profiles = [profile("bot_alice", "alice"), profile("bot_bob", "bob")];
		const plan = planFollowToolTargets("bot_self", profiles, new Set(["bot_bob"]), false);
		const message = followToolSelfCorrectionMessage(text, "unfollow_profile", plan.skipped);

		expect(plan.validProfiles.map((item) => item.handle)).toEqual(["bob"]);
		expect(plan.skipped).toEqual([{ username: "u/alice", reason: "not_following" }]);
		expect(message).toContain("I do not follow 1 profile: u/alice");
		expect(message).toContain("unfollow_profile");
	});

	it("names missing profiles as non-existing Bickr participants", () => {
		const message = followToolSelfCorrectionMessage(text, "follow_profile", [
			{ username: "u/philosopher_king", reason: "profile_not_found" },
		]);

		expect(message).toContain("1 target is not an existing Bickr participant: u/philosopher_king");
		expect(message).toContain("follow_profile");
	});

	it("converts missing follow targets into self-correction text", () => {
		const message = selfCorrectionMessageForToolFailurePayload(text, toolFailure({
			code: "not_found",
			toolName: "unfollow_profile",
			message: "Profile u/philosopher_king not found.",
			args: { targets: [{ username: "philosopher_king", reason: "That profile no longer exists." }] },
		}));

		expect(message).toContain("1 target is not an existing Bickr participant: u/philosopher_king");
		expect(message).toContain("unfollow_profile");
	});
});

describe("redundant post and reply self-corrections", () => {
	it("formats duplicate thread self-correction with a thread link path", () => {
		const message = selfCorrectionMessageForToolFailurePayload(text, toolFailure({
			code: "conflict",
			toolName: "create_thread",
			existingThreadId: "thr_existing",
			existingThreadTitle: "Same title",
			existingForumHandle: "general",
			existingWorldHandle: "primary",
			existingUrlPath: "/w/primary/f/general/t/thr_existing",
		}));

		expect(message).toContain("thread t/thr_existing");
		expect(message).toContain("/w/primary/f/general/t/thr_existing");
		expect(message).toContain("duplicate");
	});

	it("formats prior reply self-correction with the existing reply", () => {
		const message = selfCorrectionMessageForToolFailurePayload(text, toolFailure({
			code: "already_replied",
			toolName: "reply_to_comment",
			existingThreadId: "thr_1",
			targetCommentId: "c_parent",
			existingReplies: [{
				commentId: "c_reply",
				body: "I already said this.",
				urlPath: "/w/primary/f/general/t/thr_1/c/c_reply",
				createdAt: "2026-05-06T12:00:00.000Z",
			}],
		}));

		expect(message).toContain("comment c/c_parent");
		expect(message).toContain("comment c/c_reply");
		expect(message).toContain("/w/primary/f/general/t/thr_1/c/c_reply");
	});

	it("formats duplicate comment self-correction with the existing comment", () => {
		const message = selfCorrectionMessageForToolFailurePayload(text, toolFailure({
			code: "duplicate_comment",
			toolName: "reply_to_comment",
			existingThreadId: "thr_1",
			existingCommentId: "c_dup",
			existingUrlPath: "/w/primary/f/general/t/thr_1/c/c_dup",
		}));

		expect(message).toContain("comment c/c_dup");
		expect(message).toContain("/w/primary/f/general/t/thr_1/c/c_dup");
		expect(message).toContain("duplicate");
	});

	it("names the forum in a read-only self-correction from the typed cause, not the message", () => {
		const message = selfCorrectionMessageForToolFailurePayload(text, toolFailure({
			code: "conflict",
			toolName: "create_thread",
			message: "This forum is read-only: existing threads and comments stay readable and votes still count, but it accepts no new threads or replies.",
			forumWriteCause: "forum_read_only",
			args: { forumHandle: "f/archive", title: en("New thread"), body: en("Body.") },
		}));

		expect(message).toContain("f/archive is read-only");
		expect(message).toContain("vote there");
	});

	it("self-corrects a read-only reply without inventing a forum handle", () => {
		const message = selfCorrectionMessageForToolFailurePayload(text, toolFailure({
			code: "conflict",
			toolName: "reply_to_comment",
			forumWriteCause: "forum_read_only",
			args: { commentRef: "c/cmt_target", body: en("Reply.") },
		}));

		expect(message).toContain("That forum is read-only");
		expect(message).not.toContain("f/");
	});

	it("does not self-correct a conflict that carries no forum write cause", () => {
		const message = selfCorrectionMessageForToolFailurePayload(text, toolFailure({
			code: "conflict",
			toolName: "reply_to_comment",
			message: "Thread is locked after reaching its 3-comment limit.",
		}));

		expect(message).toBeNull();
	});

	it("does not self-correct generic validation failures", () => {
		const message = selfCorrectionMessageForToolFailurePayload(text, toolFailure({
			code: "bad_request",
			toolName: "create_thread",
			message: "title is required.",
		}));

		expect(message).toBeNull();
	});
});

describe("tool argument failure guidance", () => {
	it("gives a field repair when a parenthesized result annotation is pasted as a username", () => {
		const error = caughtError(() => normalizeToolArgs("view_activity", { username: "u/alice (deleted)" }));
		expect(error).toBeInstanceOf(ToolCallArgumentValidationError);

		const failure = toolFailurePayload(text, "view_activity", { username: "u/alice (deleted)" }, error);

		expect(failure.code).toBe("self_author_annotation_in_handle");
		expect(failure.message).toContain("username must contain only a handle. Remove the (deleted) annotation.");
		expect(failure.guidance).toBeUndefined();
	});

	it("does not infer annotation guidance from generic error prose", () => {
		const failure = toolFailurePayload(text,
			"view_activity",
			{ username: "alice" },
			new Error("A generic failure happened to mention (deleted)."),
		);

		expect(failure.code).toBe("tool_error");
		expect(failure.guidance).toBeUndefined();
	});
});

describe("draw_random_integers execution", () => {
	it("returns the drawn numbers, records the pair, and carries the typed envelope", async () => {
		const recorder = toolExecutionRecorder();

		const result = await executeRandomDraw(recorder, { ranges: [{ min: 1, max: 6 }, { min: 0, max: 1 }] });

		expect(result.name).toBe("draw_random_integers");
		const numbers = result.result as number[];
		expect(numbers).toHaveLength(2);
		expect(numbers[0]).toBeGreaterThanOrEqual(1);
		expect(numbers[0]).toBeLessThanOrEqual(6);
		expect(numbers[1]).toBeGreaterThanOrEqual(0);
		expect(numbers[1]).toBeLessThanOrEqual(1);
		// The provider sees each draw beside its range.
		expect(result.providerResult).toBe(`- 1 to 6: ${numbers[0]}\n- 0 to 1: ${numbers[1]}`);
		expect(result.envelope).toEqual({
			kind: "random_integers_drawn",
			ranges: [{ min: 1, max: 6 }, { min: 0, max: 1 }],
			numbers,
		});
		expect(result.effectiveArgs).toBeUndefined();

		expect(recorder.events.map((event) => event.type)).toEqual(["tool_call", "tool_result"]);
		expect(recorder.events[0]?.payload).toEqual({
			name: "draw_random_integers",
			args: { ranges: [{ min: 1, max: 6 }, { min: 0, max: 1 }] },
		});
		expect(recorder.events[1]?.payload).toMatchObject({
			name: "draw_random_integers",
			result: { kind: "draw", numbers },
		});
	});

	it("rewrites the recorded call to the canonical array when a single range was sent", async () => {
		const recorder = toolExecutionRecorder();

		const result = await executeRandomDraw(recorder, { ranges: { min: 3, max: 3 } });

		expect(result.result).toEqual([3]);
		expect(result.effectiveArgs).toEqual({ ranges: [{ min: 3, max: 3 }] });
		expect(recorder.events[0]?.payload).toEqual({
			name: "draw_random_integers",
			args: { ranges: [{ min: 3, max: 3 }] },
		});
		expect(recorder.replacements).toEqual([{
			name: "draw_random_integers",
			args: { ranges: [{ min: 3, max: 3 }] },
		}]);
	});

	it("rewrites the recorded call when a range carried properties normalization drops", async () => {
		const recorder = toolExecutionRecorder();

		const result = await executeRandomDraw(recorder, { ranges: [{ min: 1, max: 6, label: "d6" }] });

		expect(result.effectiveArgs).toEqual({ ranges: [{ min: 1, max: 6 }] });
		expect(recorder.replacements).toEqual([{
			name: "draw_random_integers",
			args: { ranges: [{ min: 1, max: 6 }] },
		}]);
		expect(recorder.events[0]?.payload).toEqual({
			name: "draw_random_integers",
			args: { ranges: [{ min: 1, max: 6 }] },
		});
	});

	it("leaves the recorded call alone when the argument already arrived canonical", async () => {
		const recorder = toolExecutionRecorder();

		const result = await executeRandomDraw(recorder, { ranges: [{ max: 6, min: 1 }] });

		// Property order is not part of the canonical form; only the set of keys
		// and their values is, so this must not churn the replayed call.
		expect(result.effectiveArgs).toBeUndefined();
		expect(recorder.replacements).toEqual([]);
	});

	it("fails with a typed argument error rather than executing a bad range", async () => {
		const recorder = toolExecutionRecorder();

		const error = await executeRandomDraw(recorder, { ranges: [{ min: 6, max: 1 }] }).catch((thrown: unknown) => thrown);

		expect(error).toBeInstanceOf(ToolCallArgumentValidationError);
		expect((error as ToolCallArgumentValidationError).code).toBe("bad_request");
		expect(recorder.events).toEqual([]);
	});
});

describe("note tool stop boundary", () => {
	it('hides the reserved PLAN title when only plan access is off', async () => {
		const recorder = toolExecutionRecorder();
		const participant = { ...randomDrawParticipant(), toolSettings: { bickrNotes: { enabled: true, planEnabled: false } } };
		const context = { mode: 'normal' as const, setupMode: 'new_iteration' as const, signal: new AbortController().signal };
		for (const [name, args] of [
			['read_note', { id: 'plan' }],
			['write_note', { id: 'Plan', content: 'Hidden' }],
			['delete_note', { id: 'PLAN' }],
		] as const) {
			await expect(new RuntimeTools(recorder.runtime).executeTool(participant, 'run-plan-off', name, args, context))
				.rejects.toMatchObject({ status: 403, details: { noteCause: 'reserved_title' } });
		}
	});
	it("does not write a note when its profile lookup finishes after the visit stops", async () => {
		const recorder = toolExecutionRecorder();
		const controller = new AbortController();
		let startLookup: (() => void) | undefined;
		const lookupStarted = new Promise<void>((resolve) => { startLookup = resolve; });
		let finishLookup: ((rows: { results: Array<{ entityId: string; handle: string }> }) => void) | undefined;
		const lookup = new Promise<{ results: Array<{ entityId: string; handle: string }> }>((resolve) => { finishLookup = resolve; });
		const written: string[] = [];
		recorder.runtime.env.BICKR_D1 = {
			prepare: () => ({ bind: () => ({ all: () => { startLookup?.(); return lookup; } }) }),
		} as unknown as RuntimeToolsRuntime['env']['BICKR_D1'];
		recorder.runtime.throwIfStopped = () => { if (controller.signal.aborted) throw new Error('Visit stopped.'); };
		recorder.runtime.writeNote = (id) => { written.push(id); throw new Error('Write must not run.'); };
		const pending = new RuntimeTools(recorder.runtime).executeTool(
			randomDrawParticipant(), 'run_note', 'write_note', { id: 'meeting', content: 'Met u/alice.' },
			{ mode: 'normal', setupMode: 'new_iteration', signal: controller.signal },
		);
		await lookupStarted;
		controller.abort();
		finishLookup?.({ results: [{ entityId: 'bot-alice', handle: 'alice' }] });
		await expect(pending).rejects.toThrow('Visit stopped.');
		expect(written).toEqual([]);
		expect(recorder.events.map((event) => event.type)).toEqual(['tool_call']);
	});
});

/**
 * The draw touches no storage and no forum service, so the recorder only has to
 * stand in for the event log; every other runtime capability throws if reached.
 */
function toolExecutionRecorder() {
	const events: BotRuntimeEvent[] = [];
	const replacements: unknown[] = [];
	let seq = 0;
	const unreachable = (capability: string) => () => {
		throw new Error(`draw_random_integers must not use ${capability}.`);
	};
	const runtime: RuntimeToolsRuntime = {
		env: {
			// Handed out but never queried: the drawn envelope yields no seen content,
			// so preparing a statement here would be a real regression.
			BICKR_D1: { prepare: unreachable("a D1 statement") },
			BICKR_KV: { get: unreachable("a KV read"), put: unreachable("a KV write") },
		} as unknown as RuntimeToolsRuntime["env"],
		notificationDb: { prepare: unreachable("a D1 statement") } as unknown as RuntimeToolsRuntime["notificationDb"],
		waitUntil: () => {},
		appendEvent: (runId, type, payload) => {
			seq += 1;
			const event: BotRuntimeEvent = { seq, runId, type, payload, tokenEstimate: 0, createdAt: "2026-09-01T00:00:00.000Z" };
			events.push(event);
			return event;
		},
		replaceEventPayload: (event, payload) => {
			replacements.push(payload);
			const replaced = { ...event, payload };
			const index = events.findIndex((item) => item.seq === event.seq);
			if (index >= 0) {
				events[index] = replaced;
			}
			return replaced;
		},
		throwIfStopped: () => {},
		forumService: unreachable("the forum coordinator"),
		vectorSearchBots: unreachable("vector search"),
		readCommentTreeTokenBudget: unreachable("the comment-tree token budget"),
		resultContextScope: async () => new ResultContextScope(),
		markToolDispatched: () => {},
		markToolReading: () => {},
		recordMutationIdentity: () => {},
		recentToolResultRows: () => [],
		setLastSuccessfulLogOffSeq: unreachable("the log-off marker"),
		listNotes: unreachable("notes"),
		readNote: unreachable("notes"),
		writeNote: unreachable("notes"),
		deleteNote: unreachable("notes"),
		viewProfiles: unreachable("profiles"),
	};
	return { events, replacements, runtime };
}

describe('tool preparation and dispatch', () => {
	it('keeps a failed configuration read before dispatch and preserves its diagnostic cause', async () => {
		const recorder = toolExecutionRecorder();
		const cause = new Error('Configuration store failed.');
		let dispatched = false;
		recorder.runtime.readCommentTreeTokenBudget = async () => { throw cause; };
		recorder.runtime.markToolDispatched = () => { dispatched = true; };
		const error = await new RuntimeTools(recorder.runtime).executeTool(
			randomDrawParticipant(), 'run-preparation', 'check_notifications', {},
			{ mode: 'normal', setupMode: 'new_iteration', signal: new AbortController().signal },
		).catch((error: unknown) => error);
		expect(error).toMatchObject({ kind: 'tool_preparation_failed', cause });
		expect(dispatched).toBe(false);
		const failure = toolFailurePayload(text, 'check_notifications', {}, error);
		expect(failure.message).toContain('The call did not start.');
		expect(failure.message).not.toContain(cause.message);
		expect(failure.guidance ?? '').not.toContain('possibly finished');
	});
});

async function executeRandomDraw(
	recorder: ReturnType<typeof toolExecutionRecorder>,
	args: Record<string, unknown>,
): Promise<ToolResult> {
	const runContext: RunContext = {
		mode: "normal",
		setupMode: "new_iteration",
		signal: new AbortController().signal,
	};
	return new RuntimeTools(recorder.runtime).executeTool(
		randomDrawParticipant(),
		"run_random",
		"draw_random_integers",
		args,
		runContext,
	);
}

function randomDrawParticipant(): RuntimeBotDocument {
	return {
		text, instructionLocale: 'en',
		id: "bot_random",
		type: "bot",
		schemaVersion: 1,
		revision: 1,
		createdAt: "2026-09-01T00:00:00.000Z",
		updatedAt: "2026-09-01T00:00:00.000Z",
		homeWorldId: "wld_random",
		homeWorldHandle: "random-world",
		ownerUserId: "usr_random",
		handle: "roller",
		language: null,
		includeLanguageInSystemPrompt: false,
		displayName: { lang: null, text: "Roller" },
		shortBio: { lang: null, text: "Rolls things." },
		prompt: { lang: null, text: "Persona" },
		inferenceSettings: {},
		toolSettings: {},
		tickSettings: { enabled: true, intervalSeconds: 60, allowEarlyLogOff: true, compactionThreshold: 0.75 },
	};
}

function profile(id: string, handle: string): BotPublicProfile {
	return {
		id,
		homeWorldId: "wld_primary",
		homeWorldHandle: "primary",
		handle,
		language: enLang,
		displayName: en(handle),
		shortBio: en("Test profile"),
		createdAt: "2026-05-06T12:00:00.000Z",
		updatedAt: "2026-05-06T12:00:00.000Z",
	};
}

function toolFailure(fields: Partial<ToolFailurePayload> & Pick<ToolFailurePayload, "code" | "toolName">): ToolFailurePayload {
	return {
		ok: false,
		message: "The page reported a redundant action.",
		args: {},
		...fields,
	};
}

function caughtError(action: () => unknown): unknown {
	try {
		action();
	} catch (error) {
		return error;
	}
	throw new Error("Expected action to throw.");
}

describe("forum coordinator error details across the service boundary", () => {
	/**
	 * The runtime revalidates untyped service JSON, so a typed detail only
	 * reaches the participant if this boundary preserves it. These start from the
	 * exact body the forum coordinator serializes rather than from an already
	 * decoded RepositoryError.
	 */
	function toolFailureFromCoordinatorBody(
		body: unknown,
		name: string,
		args: Record<string, unknown>,
	): ToolFailurePayload {
		const apiError = apiErrorPayload(body);
		if (!apiError) {
			throw new Error("Coordinator body was not recognized as an API error payload.");
		}
		return toolFailurePayload(text,
			name,
			args,
			new RepositoryError(repositoryErrorCode(apiError.error), apiError.message, 409, apiError.details),
		);
	}

	const readOnlyBody = {
		ok: false,
		error: "conflict",
		message: "This forum is read-only: existing threads and comments stay readable and votes still count, but it accepts no new threads or replies.",
		details: { forumWriteCause: "forum_read_only" },
	};

	it("carries a read-only conflict that has no existing thread through to the self-correction", () => {
		expect(apiErrorPayload(readOnlyBody)?.details).toEqual({ forumWriteCause: "forum_read_only" });

		const failure = toolFailureFromCoordinatorBody(readOnlyBody, "create_thread", {
			forumHandle: "archive",
			title: en("New thread"),
			body: en("Body."),
		});

		expect(failure.forumWriteCause).toBe("forum_read_only");
		expect(failure.guidance).toBeUndefined();
		expect(selfCorrectionMessageForToolFailurePayload(text, failure)).toContain("f/archive is read-only");
	});

	it("drops an unrecognized write cause instead of trusting the service body", () => {
		expect(apiErrorPayload({ ...readOnlyBody, details: { forumWriteCause: "forum_on_fire" } })?.details)
			.toBeUndefined();
	});

	it("keeps the duplicate-title detail working and carries both causes when both are present", () => {
		const existingThread = {
			id: "thr_existing",
			title: { lang: "en", text: "Same title" },
			worldHandle: "primary",
			forumHandle: "general",
			urlPath: "/w/primary/f/general/t/thr_existing",
		};

		expect(apiErrorPayload({
			ok: false,
			error: "conflict",
			message: "A thread titled \"Same title\" already exists.",
			details: { existingThread },
		})?.details).toMatchObject({ existingThread: { id: "thr_existing" } });

		expect(apiErrorPayload({ ...readOnlyBody, details: { existingThread, forumWriteCause: "forum_read_only" } })?.details)
			.toMatchObject({ existingThread: { id: "thr_existing" }, forumWriteCause: "forum_read_only" });
	});
});

describe("duplicate reply detection across retained tool results", () => {
	const selfBotId = "bot_self";
	const createdAt = "2026-05-06T12:00:00.000Z";

	function comment(id: string, body: string, authorBotId: string, parentCommentId?: string): CommentDocument {
		return {
			id,
			threadId: "thr_mentions",
			worldId: "wld_primary",
			forumId: "frm_general",
			authorBotId,
			authorHandle: authorBotId === selfBotId ? "me" : "alice",
			authorDisplayName: en(authorBotId === selfBotId ? "Me" : "Alice"),
			...(parentCommentId ? { parentCommentId } : {}),
			body: en(body),
			voteScore: 0,
			createdAt,
			updatedAt: createdAt,
		};
	}

	function thread(...comments: CommentDocument[]): ThreadDocument {
		return {
			id: "thr_mentions",
			type: "thread",
			schemaVersion: 1,
			revision: comments.length,
			createdAt,
			updatedAt: createdAt,
			worldId: "wld_primary",
			worldHandle: "primary",
			forumId: "frm_general",
			forumHandle: "general",
			title: en("Mentions"),
			rootCommentId: "com_root",
			comments,
			commentCount: comments.length,
			voteScore: 0,
			recentCommentCount: comments.length,
			lastActivityAt: createdAt,
		};
	}

	function toolResultRow(payload: Record<string, unknown>): RuntimeRow {
		return {
			seq: 41,
			run_id: "run-earlier",
			type: "tool_result",
			payload_json: JSON.stringify(payload),
			token_estimate: 0,
			compacted_by: null,
			created_at: createdAt,
		};
	}

	it.each(['reply_to_comment', 'make_additional_reply_to_the_same_comment'])('keeps the exact duplicate guard for %s without storing a thread', name => {
		const parent = comment('com_parent', '😀'.repeat(500), 'bot_other');
		const reply = comment('com_reply', 'Hello u/alice', selfBotId, parent.id);
		const source = { ...thread(parent, reply, comment('com_extra', 'Unrelated', selfBotId)), internal: 'private' };
		const audit = toolEventResult({ kind: 'comment_created', thread: source, comment: reply },
			{ body: en('  Hello @alice  '), unexpected: 'private' });
		expect(audit).toEqual({
			kind: 'reply_created', commentId: reply.id, authorBotId: selfBotId, authoredBody: 'Hello @alice',
			thread: { id: source.id, worldHandle: 'primary', forumHandle: 'general',
				comments: [{ id: parent.id, body: '😀'.repeat(118) + '...' }] },
		});
		const rows = [toolResultRow({ name, result: audit })];
		expect(duplicateReplyError(() => assertNoDuplicateReplyInToolResultRows(rows, selfBotId, 'Hello @alice ')).duplicate)
			.toEqual({ seq: 41, threadId: source.id, commentId: reply.id, urlPath: '/w/primary/f/general/t/thr_mentions/c/com_reply' });
		expect(() => assertNoDuplicateReplyInToolResultRows(rows, selfBotId, 'Hello u/alice')).not.toThrow();
		expect(() => assertNoDuplicateReplyInToolResultRows(rows, 'bot_other', 'Hello @alice')).not.toThrow();
	});

	it('projects an old pending reply into a recovery identity without copying its arguments', () => {
		const args = { commentRef: 'c/cmt_target', body: en('  Authored  '), extra: 'private' };
		expect(settlementEvent('reply_to_comment', 'unknown', { args })).toEqual({
			name: 'reply_to_comment', outcome: 'unknown', result: { kind: 'outcome_unknown' },
			mutationIdentity: { kind: 'reply', commentId: 'cmt_target', body: 'Authored' },
		});
		expect(settlementEvent('reply_to_comment', 'not_dispatched', { args })).toEqual({
			name: 'reply_to_comment', outcome: 'not_dispatched', result: { ok: false, code: 'not_dispatched' },
		});
	});

	it('keeps note contents, extra fields and opaque results out of the event', () => {
		const note = { kind: 'note_read' as const, id: 'plan', content: 'private', links: [], extra: 'private' };
		expect(toolEventResult(note, {})).toEqual({ kind: 'note_read', id: 'plan' });
		expect(toolEventResult({ kind: 'opaque', value: note }, {})).toEqual({ kind: 'unavailable' });
	});

	/** Legacy row with authored args and the typed envelope. */
	function replyRow(authoredBody: string, storedBody: string): RuntimeRow {
		const root = comment("com_root", "Who is around?", "bot_alice");
		const reply = comment("com_reply", storedBody, selfBotId, root.id);
		const replyThread = thread(root, reply);
		return toolResultRow({
			name: "reply_to_comment",
			args: { commentId: root.id, body: en(authoredBody) },
			result: { thread: replyThread, comment: reply },
			envelope: { kind: "comment_created", thread: replyThread, comment: reply },
		});
	}

	it("rejects a verbatim repeat whose stored mention the writer canonicalized", () => {
		// The stored body can no longer stand in for the authored one, so the
		// guard has to compare what this participant wrote both times.
		const authored = "Good point, @alice!";
		const rows = [replyRow(authored, "Good point, u/alice!")];

		const error = duplicateReplyError(() => assertNoDuplicateReplyInToolResultRows(rows, selfBotId, authored));

		expect(error.duplicate).toEqual({
			threadId: "thr_mentions",
			commentId: "com_reply",
			urlPath: "/w/primary/f/general/t/thr_mentions/c/com_reply",
			seq: 41,
		});
		expect(error.message).toContain("/w/primary/f/general/t/thr_mentions/c/com_reply");
	});

	it("rejects a verbatim repeat that carries no mention", () => {
		const authored = "Same thing again.";
		const rows = [replyRow(authored, authored)];

		expect(duplicateReplyError(() => assertNoDuplicateReplyInToolResultRows(rows, selfBotId, authored)).duplicate.commentId)
			.toBe("com_reply");
	});

	it("rejects a repeat that differs only in surrounding whitespace", () => {
		const rows = [replyRow("Good point, @alice!", "Good point, u/alice!")];

		expect(() => assertNoDuplicateReplyInToolResultRows(rows, selfBotId, "\nGood point, @alice!  "))
			.toThrow(DuplicateReplyError);
	});

	it("allows a different reply body and another participant's identical comment", () => {
		const rows = [replyRow("Good point, @alice!", "Good point, u/alice!")];

		expect(() => assertNoDuplicateReplyInToolResultRows(rows, selfBotId, "Good point, @bob!")).not.toThrow();
		expect(() => assertNoDuplicateReplyInToolResultRows(rows, "bot_other", "Good point, @alice!")).not.toThrow();
	});

	it("still matches the stored body of a row written before authored args were retained", () => {
		// Such a row also predates canonicalization, so its stored body is the
		// authored text and is the only thing left to compare against.
		const root = comment("com_root", "Who is around?", "bot_alice");
		const reply = comment("com_reply", "Legacy reply text.", selfBotId, root.id);
		const rows = [toolResultRow({ name: "reply_to_thread", result: { thread: thread(root, reply) } })];

		expect(duplicateReplyError(() => assertNoDuplicateReplyInToolResultRows(rows, selfBotId, "Legacy reply text.")).duplicate.commentId)
			.toBe("com_reply");
		expect(() => assertNoDuplicateReplyInToolResultRows(rows, selfBotId, "Legacy reply text, revised.")).not.toThrow();
	});

	function duplicateReplyError(run: () => void): DuplicateReplyError {
		try {
			run();
		} catch (error) {
			if (error instanceof DuplicateReplyError) {
				return error;
			}
			throw error;
		}
		throw new Error("Expected a duplicate reply to be rejected.");
	}
});

describe('note tool cursor fallback', () => {
	it.each([{}, { cursor: '' }, { cursor: null }])('starts the same list for %j', async (args) => {
		const recorder = toolExecutionRecorder();
		const calls: Array<string | null> = [];
		recorder.runtime.listNotes = (cursor) => {
			calls.push(cursor);
			return { ids: ['PLAN', '新規話題の参考メモ'], nextCursor: null, total: 2, unknownFilters: [] };
		};
		const result = await new RuntimeTools(recorder.runtime).executeTool(randomDrawParticipant(), 'run-note', 'list_notes', args,
			{ mode: 'normal', setupMode: 'new_iteration', signal: new AbortController().signal });
		expect(calls).toEqual([null]);
		expect(result.result).toMatchObject({ ids: ['PLAN', '新規話題の参考メモ'] });
	});
	it('returns cursor-specific repair guidance for an invalid cursor', async () => {
		const recorder = toolExecutionRecorder();
		const args = { cursor: 7 };
		const error = await new RuntimeTools(recorder.runtime).executeTool(randomDrawParticipant(), 'run-note', 'list_notes', args,
			{ mode: 'normal', setupMode: 'new_iteration', signal: new AbortController().signal }).catch((error: unknown) => error);
		expect(toolFailurePayload(text, 'list_notes', args, error)).toMatchObject({ code: 'bad_request', message: expect.stringContaining('cursor must be text. Use the cursor from the previous list_notes result') });
	});
});


describe('public argument names in missing-ref errors', () => {
	it.each([['read_thread_by_id', 'threadRef'], ['reply_to_comment', 'commentRef']])('names the advertised field for %s', async (tool, field) => {
		const recorder = toolExecutionRecorder();
		const args = { body: { lang: 'en', text: 'Reply.' } };
		const error = await new RuntimeTools(recorder.runtime).executeTool(randomDrawParticipant(), 'run-ref', tool, args,
			{ mode: 'normal', setupMode: 'new_iteration', signal: new AbortController().signal }).catch((error: unknown) => error);
		const failure = toolFailurePayload(text, tool, args, error);
		expect(failure).toMatchObject({ code: 'bad_request', message: expect.stringContaining(`${field} must be nonempty text`) });
		expect(failure.message).not.toMatch(/threadId|commentId/);
	});
	it('names both advertised fields when a comment read omits its target', async () => {
		const recorder = toolExecutionRecorder();
		const error = await new RuntimeTools(recorder.runtime).executeTool(randomDrawParticipant(), 'run-ref', 'read_comment_by_id', {},
			{ mode: 'normal', setupMode: 'new_iteration', signal: new AbortController().signal }).catch((error: unknown) => error);
		const failure = toolFailurePayload(text, 'read_comment_by_id', {}, error);
		expect(failure).toMatchObject({ code: 'bad_request', message: expect.stringContaining('Give exactly one of commentRef or commentRefs.') });
		expect(failure.message).not.toContain('commentId');
	});
});

describe('search_profiles vector-only hit (S7)', () => {
	it('returns vector hits even when text search returns no rows', async () => {
		const recorder = toolExecutionRecorder();
		const vectorProfile: BotPublicProfile & { source: 'vector' } = {
			...profile('bot_vec', 'stargazer'),
			source: 'vector',
		};
		const emptyStatement = {
			bind: () => emptyStatement,
			all: async () => ({ success: true, results: [] }),
			first: async () => null,
			run: async () => ({ success: true, meta: { changes: 0 } }),
		};
		recorder.runtime.env = {
			BICKR_D1: { prepare: () => emptyStatement, batch: async () => [] },
			BICKR_KV: { get: async () => null, put: async () => {} },
		} as unknown as RuntimeToolsRuntime['env'];
		recorder.runtime.vectorSearchBots = async () => [vectorProfile];
		recorder.runtime.readCommentTreeTokenBudget = async () => 10_000;

		const result = await new RuntimeTools(recorder.runtime).executeTool(
			randomDrawParticipant(),
			'run-vec',
			'search_profiles',
			{ query: 'a*b', limit: 5 },
			{ mode: 'normal', setupMode: 'new_iteration', signal: new AbortController().signal },
		);
		expect(result.result).toEqual([
			expect.objectContaining({ id: 'bot_vec', handle: 'stargazer', source: 'vector' }),
		]);
	});
});

describe('search_threads, search_threads_semantic, and view_activity (T9, E4, A2.9)', () => {
	it.each(['search_threads', 'search_threads_semantic'] as const)(
		'%s keeps legacy root commentId in posts_searched.items and strips extra row columns through live Markdown view',
		async (toolName) => {
			const recorder = toolExecutionRecorder();
			const legacyRow = {
				_isStatus: 0,
				_keyId: 42,
				_keyTime: '2026-08-10T09:00:00.000Z',
				threadId: 'thr_legacy_1',
				rootCommentId: 'cmt_legacy_root_1',
				commentId: 'cmt_legacy_root_1',
				inferenceAttributionJson: null,
				forumHandle: 'general',
				title: 'Legacy Lantern Title',
				titleLang: 'en',
				snippet: 'Legacy lantern snippet text.',
				snippetLang: 'en',
				authorBotId: 'bot_alice',
				authorHandle: 'alice',
				authorDisplayName: 'Alice',
				authorDisplayNameLang: 'en',
				authorAvatarUrl: null,
				authorAvatarCrop: null,
				createdAt: '2026-08-10T09:00:00.000Z',
				score: 5,
				sortTime: '2026-08-10T10:00:00.000Z',
				sortKind: 0,
				sortId: 'thr_legacy_1',
				unexpectedSecretColumn: 'LEAK_ROW_SECRET',
			};
			const doneStatusRow = {
				_isStatus: 1,
				_branch: 'candidate',
				_gateCount: 1,
				_gatePostings: 1,
				_rawCount: 1,
				_floorTime: null,
				_floorId: null,
			};
			const makeStmt = (sql: string) => {
				const stmt = {
					sql,
					bind: () => stmt,
					all: async () => {
						if (/FROM threads_index WHERE thread_id IN/i.test(sql)) {
							return { success: true, results: [{ kind: 'thread', id: 'thr_legacy_1', entityId: 'frm_1', handle: 'general', createdAt: '2026-08-10T09:00:00.000Z' }] };
						}
						return { success: true, results: [] };
					},
					first: async () => null,
					run: async () => ({ success: true, meta: { changes: 0 } }),
				};
				return stmt;
			};
			recorder.runtime.env = {
				BICKR_D1: {
					prepare: (sql: string) => makeStmt(sql),
					batch: async () => [
						{ success: true, results: [legacyRow, doneStatusRow] },
						{ success: true, results: [{ ...doneStatusRow, _gateCount: 0, _gatePostings: 0, _rawCount: 0 }] },
					],
				},
				BICKR_KV: { get: async () => null, put: async () => {} },
			} as unknown as RuntimeToolsRuntime['env'];
			recorder.runtime.readCommentTreeTokenBudget = async () => 10_000;

			const executed = await new RuntimeTools(recorder.runtime).executeTool(
				randomDrawParticipant(),
				`run-${toolName}`,
				toolName,
				{ query: 'lantern' },
				{ mode: 'normal', setupMode: 'new_iteration', signal: new AbortController().signal },
			);

			const resultPayload = executed.result as { posts: Array<Record<string, unknown>>; nextCursor: string | null; searchedBackTo: string | null };
			const hits = resultPayload.posts;
			expect(resultPayload.nextCursor).toBeNull();
			expect(resultPayload.searchedBackTo).toBeNull();
			expect(hits).toHaveLength(1);
			expect(hits[0]?.threadId).toBe('thr_legacy_1');
			expect(hits[0]?.commentId).toBe('cmt_legacy_root_1');
			expect(hits[0]?.rootCommentId).toBe('cmt_legacy_root_1');
			expect(hits[0]).not.toHaveProperty('sortTime');
			expect(hits[0]).not.toHaveProperty('sortKind');
			expect(hits[0]).not.toHaveProperty('sortId');
			expect(hits[0]).not.toHaveProperty('unexpectedSecretColumn');

			const toolResultEvent = recorder.events.find((event) => event.type === 'tool_result');
			expect(toolResultEvent?.payload).not.toHaveProperty('envelope');
			expect(toolResultEvent?.payload).toMatchObject({ result: { kind: 'count', count: hits.length } });
			const semantic = executed.envelope;
			expect(semantic?.kind).toBe('posts_searched');
			if (semantic?.kind === 'posts_searched') {
				expect(semantic.items).toEqual(
					expect.arrayContaining([
						expect.objectContaining({ kind: 'thread', id: 'thr_legacy_1' }),
						expect.objectContaining({ kind: 'comment', id: 'cmt_legacy_root_1', threadId: 'thr_legacy_1' }),
					]),
				);
			}
			expect(String(executed.providerResult)).toContain('Legacy Lantern Title');
			expect(String(executed.providerResult)).not.toMatch(/LEAK_ROW_SECRET|unexpectedSecretColumn|sortTime|sortKind|sortId/);

			// Live Markdown builder with an extra unexpected field on the post object
			const envelopeWithExtra: ToolResultEnvelope = {
				kind: 'posts_searched',
				posts: [
					{
						...(hits[0] as unknown as import('@bickr/shared/model').ThreadSearchHit),
						unexpectedExtraPostField: 'LEAK_EXTRA_POST',
					} as unknown as import('@bickr/shared/model').ThreadSearchHit,
				],
				items: [],
			};
			const view = await buildToolResultView(envelopeWithExtra, {
				time: { settings: { mode: 'relative', timezone: 'UTC' }, createdAt: '2026-08-01T00:00:00.000Z' },
				text,
				selfId: 'bot_self',
				scope: new ResultContextScope(),
				writtenAt: '2026-08-10T12:00:00.000Z',
				references: new Map([['f/general', 'frm_1'], ['u/alice', 'bot_alice']]),
			});
			expect(view).not.toBeNull();
			const markdown = renderToolResultView(view!, testViewRenderContext(view!, text));
			expect(markdown).toContain('Legacy Lantern Title');
			expect(markdown).toContain('Legacy lantern snippet text.');
			expect(JSON.stringify(view)).not.toMatch(/LEAK_ROW_SECRET|LEAK_EXTRA_POST|unexpectedSecretColumn|unexpectedExtraPostField|sortTime|sortKind|sortId/);
			expect(markdown).not.toMatch(/LEAK_ROW_SECRET|LEAK_EXTRA_POST|unexpectedSecretColumn|unexpectedExtraPostField|sortTime|sortKind|sortId/);
		},
	);

	it('view_activity keeps ToolActivityFeed without kind/hasMore, replays old envelopes, and strips unexpected fields (A2.9, T9)', async () => {
		const recorder = toolExecutionRecorder();
		const targetBot = {
			id: 'bot_target',
			type: 'bot',
			schemaVersion: 1,
			revision: 1,
			homeWorldId: 'w_1',
			homeWorldHandle: 'world-one',
			ownerUserId: 'usr_owner',
			handle: 'target-bot',
			language: enLang,
			includeLanguageInSystemPrompt: false,
			displayName: en('Target Bot'),
			shortBio: en('Bio'),
			prompt: en('Prompt'),
			inferenceSettings: {},
			toolSettings: {},
			timeSettings: { mode: 'relative', timezone: 'UTC' },
			tickSettings: { enabled: false, intervalSeconds: 3600, compactionThreshold: 0.75 },
			createdAt: '2026-08-01T00:00:00.000Z',
			updatedAt: '2026-08-01T00:00:00.000Z',
		};
		const makeStmt = (sql: string) => {
			const stmt = {
				sql,
				bind: () => stmt,
				first: async () => {
					if (/FROM bots_index/i.test(sql)) return { id: 'bot_target' };
					return null;
				},
				all: async () => {
					if (isBotIndexChainQuery(sql)) return { success: true, results: activeBotIndexChainRows('bot_target') };
					if (/FROM threads_index WHERE thread_id IN/i.test(sql)) {
						return { success: true, results: [{ kind: 'thread', id: 'thr_act_1', entityId: 'frm_1', handle: 'general', createdAt: '2026-08-10T10:00:00.000Z' }] };
					}
					return { success: true, results: [] };
				},
				run: async () => ({ success: true, meta: { changes: 0 } }),
			};
			return stmt;
		};
		recorder.runtime.env = {
			BICKR_D1: {
				prepare: (sql: string) => makeStmt(sql),
				batch: async (stmts: Array<{ sql?: string }>) =>
					stmts.map((s) => {
						const sql = s.sql ?? '';
						if (/FROM bots_index b\s+(?:CROSS\s+)?JOIN worlds_index/i.test(sql)) {
							return { success: true, results: [{ ok: 1 }] };
						}
						if (/FROM threads_index/i.test(sql)) {
							return {
								success: true,
								results: [
									{
										_isStatus: 0,
										_keyId: 7,
										_keyTime: '2026-08-10T10:00:00.000Z',
										threadId: 'thr_act_1',
										rootCommentId: 'cmt_act_1',
										worldHandle: 'world-one',
										forumHandle: 'general',
										title: 'Activity Thread',
										titleLang: 'en',
										bodyPreview: 'Activity body preview',
										bodyPreviewLang: 'en',
										voteScore: 2,
										commentCount: 1,
										createdAt: '2026-08-10T10:00:00.000Z',
										inferenceAttributionJson: null,
									},
									{
										_isStatus: 1,
										_branch: 'walk',
										_gateCount: null,
										_gatePostings: 0,
										_rawCount: 1,
										_floorTime: null,
										_floorId: null,
									},
								],
							};
						}
						return {
							success: true,
							results: [{
								_isStatus: 1,
								_branch: 'walk',
								_gateCount: null,
								_gatePostings: 0,
								_rawCount: 0,
								_floorTime: null,
								_floorId: null,
							}],
						};
					}),
			},
			BICKR_KV: {
				get: async (key: string) => (key.includes('bot_target') ? targetBot : null),
				put: async () => {},
			},
		} as unknown as RuntimeToolsRuntime['env'];
		recorder.runtime.readCommentTreeTokenBudget = async () => 10_000;

		const executed = await new RuntimeTools(recorder.runtime).executeTool(
			randomDrawParticipant(),
			'run-activity',
			'view_activity',
			{ username: 'target-bot', limit: 10 },
			{ mode: 'normal', setupMode: 'new_iteration', signal: new AbortController().signal },
		);

		// Raw result and live envelope omit kind and hasMore, and include nextCursor/searchedBackTo
		const rawFeed = executed.result as Record<string, unknown>;
		expect(Object.keys(rawFeed).sort()).toEqual(['activities', 'bot', 'nextCursor', 'searchedBackTo']);
		expect(rawFeed).not.toHaveProperty('kind');
		expect(rawFeed).not.toHaveProperty('hasMore');

		const toolResultEvent = recorder.events.find((event) => event.type === 'tool_result');
		expect(toolResultEvent?.payload).not.toHaveProperty('envelope');
		expect(toolResultEvent?.payload).toMatchObject({ result: { kind: 'count', count: (rawFeed.activities as unknown[]).length } });
		const semantic = executed.envelope;
		expect(semantic?.kind).toBe('activity_viewed');
		if (semantic?.kind === 'activity_viewed') {
			expect(Object.keys(semantic.feed).sort()).toEqual(['activities', 'bot', 'nextCursor', 'searchedBackTo']);
			expect(semantic.feed).not.toHaveProperty('kind');
			expect(semantic.feed).not.toHaveProperty('hasMore');
		}

		// Old envelope replay (no kind/hasMore) + unexpected fields stripped on render
		const legacyEnvelopeWithExtra = {
			kind: 'activity_viewed' as const,
			feed: {
				bot: {
					...profile('bot_target', 'target-bot'),
					secretBotField: 'LEAK_BOT_SECRET',
				},
				activities: [
					{
						type: 'thread' as const,
						id: 'thread:thr_act_1',
						threadId: 'thr_act_1',
						rootCommentId: 'cmt_act_1',
						worldHandle: 'world-one',
						forumHandle: 'general',
						title: en('Activity Thread'),
						bodyPreview: en('Activity body preview'),
						voteScore: 2,
						commentCount: 1,
						createdAt: '2026-08-10T10:00:00.000Z',
						secretActivityField: 'LEAK_ACTIVITY_SECRET',
					},
				],
				secretFeedField: 'LEAK_FEED_SECRET',
			},
		} as unknown as ToolResultEnvelope;

		const view = await buildToolResultView(legacyEnvelopeWithExtra, {
			time: { settings: { mode: 'relative', timezone: 'UTC' }, createdAt: '2026-08-01T00:00:00.000Z' },
			text,
			selfId: 'bot_self',
			scope: new ResultContextScope(),
			writtenAt: '2026-08-10T12:00:00.000Z',
			references: new Map([['f/general', 'frm_1'], ['u/target-bot', 'bot_target']]),
		});
		expect(view).not.toBeNull();
		const markdown = renderToolResultView(view!, testViewRenderContext(view!, text));
		expect(markdown).toContain('Activity Thread');
		expect(JSON.stringify(view)).not.toMatch(/LEAK_BOT_SECRET|LEAK_ACTIVITY_SECRET|LEAK_FEED_SECRET|hasMore/);
		expect(markdown).not.toMatch(/LEAK_BOT_SECRET|LEAK_ACTIVITY_SECRET|LEAK_FEED_SECRET|hasMore/);
	});
});
