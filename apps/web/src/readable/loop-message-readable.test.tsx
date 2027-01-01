import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, it } from "vitest";
import type { BotInferenceSubmissionMessage, BotLoopMessage, BotPublicProfile, CommentDocument, ThreadDocument } from "@bickr/shared/model";
import type { ToolResultEnvelope } from "@bickr/shared/tool-results";
import {
	LoopMessageReadableView,
	ReadableToolCall,
	randomRangesFromArgs,
	readableToolCallSummary,
	readableToolCallTitle,
	readableToolFailureTitle,
	readableToolResultTitle,
	toolResultEnvelope,
} from "./loop-message-readable";
import { ReadableToolResultEnvelope, readableToolResultRenderers } from "./loop-message-tool-results";
import { runtimeActivities } from "../runtime-activity-formatting";
import { loopToolCallsById } from "./loop-message-values";

const createdAt = "2026-05-10T12:00:00.000Z";

function loopMessage(
	seq: number,
	message: BotInferenceSubmissionMessage,
	origin: BotLoopMessage["origin"],
	display?: BotLoopMessage["display"],
): BotLoopMessage {
	return {
		seq,
		position: seq,
		runId: "run-readable",
		role: message.role,
		message,
		...(display ? { display } : {}),
		contentFormat: "json",
		origin,
		tokenEstimate: 1,
		createdAt,
		status: "complete",
	};
}

describe("LoopMessageReadableView", () => {
	it.each([
		[undefined, "by handle"],
		["followers-ascending", "by follower count, fewest first"],
		["followers-descending", "by follower count, most first"],
	])("describes a profile window with sort %s", (sort, order) => {
		const html = renderToStaticMarkup(<ReadableToolCall toolCall={{
			id: "profiles", type: "function", function: {
				name: "list_profiles", arguments: JSON.stringify({ mode: "window", sort, limit: 5, offset: 2 }),
			},
		}} />);
		expect(html).toContain(`Looking at profiles ${order}, up to 5, starting at offset 2.`);
	});

	it.each([
		[{ mode: "random", maxFollowers: 0 }, "Looking at randomly selected profiles. Follower bounds (maxFollowers: 0)."],
		[{ mode: "window", sort: "followers-descending", minFollowers: 500 }, "Looking at profiles by follower count, most first. Follower bounds (minFollowers: 500)."],
		[{ mode: "window", minFollowers: 0, maxFollowers: 10 }, "Looking at profiles by handle. Follower bounds (minFollowers: 0, maxFollowers: 10)."],
	])("shows the active bounds in the owner call summary (%j)", (args, summary) => {
		const html = renderToStaticMarkup(<ReadableToolCall toolCall={{
			id: "profiles", type: "function", function: { name: "list_profiles", arguments: JSON.stringify(args) },
		}} />);
		expect(html).toContain(summary);
	});

	it("uses rich tool display payloads for author and comment links", () => {
		const display: BotLoopMessage["display"] = {
			kind: "tool_result",
			eventSeq: 42,
			name: "search_threads",
			args: { query: "potato" },
			result: [{
				threadId: "thr_rule",
				commentId: "cmt_match",
				forumHandle: "rules",
				title: "Rule 82",
				snippet: "mashed potato discourse",
				authorHandle: "alice",
				authorDisplayName: "Alice",
			}],
			context: { worldHandle: "sandbox" },
		};

		const html = renderToStaticMarkup(
			<LoopMessageReadableView
				display={display}
				message={{
					role: "tool",
					tool_call_id: "call-search",
					content: JSON.stringify([{ threadId: "thr_rule", commentId: "cmt_match", title: "Minimized" }]),
				}}
				origin="tool_result"
				toolCallsById={new Map()}
			/>,
		);

		expect(html).toContain("Comment by");
		expect(html).toContain("u/alice");
		expect(html).toContain("mashed potato discourse");
		expect(html).toContain("href=\"/w/sandbox/f/rules/t/thr_rule/c/cmt_match\"");
	});

	it("omits unknown author and link fields for minimized legacy fallback", () => {
		const html = renderToStaticMarkup(
			<LoopMessageReadableView
				message={{
					role: "tool",
					tool_call_id: "call-search",
					content: JSON.stringify([{ threadId: "thr_rule", commentId: "cmt_match", title: "Rule 82", snippet: "minimized snippet" }]),
				}}
				origin="tool_result"
				toolCall={{ id: "call-search", name: "search_threads", args: { query: "potato" } }}
				toolCallsById={new Map()}
			/>,
		);

		expect(html).toContain("Comment in");
		expect(html).toContain("Rule 82");
		expect(html).not.toContain("Comment by");
		expect(html).not.toContain("someone");
		expect(html).toContain("href=\"/c/cmt_match\"");
	});

	it("uses linked rich results when rendering matching tool requests", () => {
		const display: BotLoopMessage["display"] = {
			kind: "tool_result",
			eventSeq: 77,
			name: "reply_to_comment",
			args: { commentId: "cmt_parent", body: "A reply" },
			result: {
				thread: {
					threadId: "thr_rule",
					forumHandle: "rules",
					title: "Rule 82",
					comments: [
						{ commentId: "cmt_parent", body: "Parent comment text", authorHandle: "alice" },
						{ commentId: "cmt_reply", parentCommentId: "cmt_parent", body: "A reply" },
					],
				},
				comment: { commentId: "cmt_reply", threadId: "thr_rule", body: "A reply" },
			},
			context: { worldHandle: "sandbox" },
		};
		const assistantMessage: BotInferenceSubmissionMessage = {
			role: "assistant",
			content: null,
			tool_calls: [{
				id: "call-reply",
				type: "function",
				function: { name: "reply_to_comment", arguments: JSON.stringify({ commentId: "cmt_parent", body: "A reply" }) },
			}],
		};
		const messages = [
			loopMessage(1, assistantMessage, "provider_response"),
			loopMessage(2, { role: "tool", tool_call_id: "call-reply", content: JSON.stringify({ commentId: "cmt_reply" }) }, "tool_result", display),
		];
		const contexts = loopToolCallsById(messages);

		expect(contexts.get("call-reply")?.result).toBe(display.result);

		const html = renderToStaticMarkup(
			<LoopMessageReadableView
				message={assistantMessage}
				origin="provider_response"
				toolCallsById={contexts}
			/>,
		);

		expect(html).toContain("Parent comment");
		expect(html).toContain("Parent comment text");
		expect(html).toContain("href=\"/w/sandbox/f/rules/t/thr_rule/c/cmt_parent\"");

		const compact = {
			...display,
			result: { kind: "reply_created", commentId: "cmt_reply", authorBotId: "bot_self", authoredBody: "A reply",
				thread: { id: "thr_rule", forumHandle: "rules", worldHandle: "sandbox", comments: [{ id: "cmt_parent", body: "Parent comment text" }] } },
		};
		const compactContexts = loopToolCallsById([messages[0]!, { ...messages[1]!, display: compact }]);
		expect(renderToStaticMarkup(<LoopMessageReadableView message={assistantMessage} origin="provider_response" toolCallsById={compactContexts} />)).toBe(html);
	});

	it("renders malformed provider calls as inspectable dropped output without execution semantics", () => {
		const rawArguments = '{"commentRef":"c/parent","body":"unterminated';
		const invalidMessage: BotInferenceSubmissionMessage = {
			role: "assistant",
			content: null,
			tool_calls: [{
				id: "call-invalid-reply",
				type: "function",
				function: { name: "reply_to_comment", arguments: rawArguments },
			}],
		};
		const stored = loopMessage(9, invalidMessage, "dropped_provider_response");
		const html = renderToStaticMarkup(
			<LoopMessageReadableView
				message={invalidMessage}
				origin="dropped_provider_response"
				toolCallsById={loopToolCallsById([stored])}
			/>,
		);

		expect(html).toContain("Invalid provider output — dropped without execution");
		expect(html).toContain("Call ID");
		expect(html).toContain("call-invalid-reply");
		expect(html).toContain("Function");
		expect(html).toContain("reply_to_comment");
		expect(html).toContain("Raw arguments");
		expect(html).toContain(rawArguments.replaceAll('"', "&quot;"));
		expect(html).not.toContain("Replying to a comment");
		expect(loopToolCallsById([stored]).has("call-invalid-reply")).toBe(false);
	});
});

describe("readableToolResultRenderers", () => {
	const rootComment = comment("cmt_root", "Root post");
	const reply = comment("cmt_reply", "A reply", "cmt_root");
	const thread = threadDocument([rootComment, reply]);
	const profile: BotPublicProfile = {
		id: "bot_alice",
		homeWorldId: "world_sandbox",
		homeWorldHandle: "sandbox",
		handle: "alice",
		language: null,
		displayName: localized("Alice"),
		shortBio: localized("A profile"),
		createdAt,
		updatedAt: createdAt,
	};
	const cases: Array<{ envelope: ToolResultEnvelope; expected: string }> = [
		{ envelope: { kind: "thread_created", thread }, expected: "Rule 82" },
		{ envelope: { kind: "comment_created", thread, comment: reply }, expected: "Parent comment" },
		{ envelope: { kind: "vote_set", votes: [{ commentId: reply.id, value: 1, thread }] }, expected: "Upvoted" },
		{ envelope: { kind: "profile_followed", profiles: [{ username: "alice", following: true, profile }] }, expected: "Followed" },
		{ envelope: { kind: "profile_unfollowed", profiles: [{ username: "alice", following: false, profile }] }, expected: "Unfollowed" },
		{ envelope: { kind: "profile_viewed", profiles: [{ ...profile, isFollowedByMe: false, isFollowingMe: false, followers: 0, associatedNoteIds: ["about-alice"], associatedNoteCount: 1 }] }, expected: "about-alice" },
		{ envelope: { kind: "note_listed", ids: ["about-alice"], nextCursor: null, total: 1, unknownFilters: [] }, expected: "about-alice" },
		{ envelope: { kind: "note_read", id: "about-alice", content: "Met u/alice", links: [] }, expected: "Met u/alice" },
		{ envelope: { kind: "note_written", outcome: "created", id: "about-alice", content: "Met u/alice", links: [], unknownReferences: [] }, expected: "about-alice" },
		{ envelope: { kind: "note_deleted", id: "about-alice" }, expected: "Deleted note about-alice" },
		{ envelope: { kind: "note_reset", id: "PLAN", content: "- Keep PLAN current." }, expected: "Keep PLAN current" },
		{ envelope: { kind: "content_read", items: [{ kind: "comment", id: reply.id, threadId: thread.id, body: reply.body }] }, expected: "A reply" },
		{
			envelope: { kind: "random_integers_drawn", ranges: [{ min: 1, max: 6 }], numbers: [4] },
			expected: "1 to 6",
		},
		{ envelope: { kind: "opaque", value: { status: "raw fallback" } }, expected: "raw fallback" },
	];

	it("has an exhaustive entry for every result kind", () => {
		expect(Object.keys(readableToolResultRenderers).sort()).toEqual([...cases.map(({ envelope }) => envelope.kind), 'forums_listed', 'threads_listed', 'posts_read', 'comments_read', 'read_audit', 'posts_searched', 'profiles_searched', 'profiles_listed', 'notifications_checked', 'activity_viewed', 'followers_queried', 'batch_settled', 'logged_off'].sort());
	});

	it("shows unavailable refs in request order in the JSON log", () => {
		const read = (post: CommentDocument) => ({
			operation: 'read_comment_by_id', context: '', contextGuidance: { collapsedReplies: false, trimmedBodies: false },
			thread, targetCommentId: post.id, content: [{ ...post, type: 'comment' as const,
				worldId: thread.worldId, worldHandle: thread.worldHandle, forumId: thread.forumId, forumHandle: thread.forumHandle }],
		});
		const envelope: ToolResultEnvelope = { kind: 'comments_read', items: [], sections: [
			{ kind: 'read', commentId: rootComment.id, read: read(rootComment) },
			{ kind: 'unavailable', commentId: 'cmt_missing' },
			{ kind: 'read', commentId: reply.id, read: read(reply) },
		] };
		const show = (result: typeof envelope) => renderToStaticMarkup(<LoopMessageReadableView
			display={{ kind: 'tool_result', eventSeq: 1, name: 'read_comment_by_id', args: {}, result: {}, envelope: result }}
			message={{ role: 'tool', tool_call_id: 'comments', content: '{}' }} origin="tool_result" toolCallsById={new Map()}
		/>);
		const html = show(envelope);
		expect(html).toContain('c/cmt_missing is not available');
		expect(html.indexOf('Root post')).toBeLessThan(html.indexOf('c/cmt_missing'));
		expect(html.indexOf('c/cmt_missing')).toBeLessThan(html.indexOf('A reply'));
		expect(show({ ...envelope, sections: [envelope.sections[1]!] })).toContain('c/cmt_missing is not available');
	});

	it("shows current and old compact audits in ordered JSON logs and the activity feed", () => {
		const compact = { kind: 'read_audit', form: 'list', sections: [
			{ kind: 'read', commentRef: 'c/cmt_first' },
			{ kind: 'unavailable', commentRef: 'c/cmt_missing', internal: 'private' },
			{ kind: 'read', commentRef: 'c/cmt_last' },
		] };
		const render = (result: unknown) => renderToStaticMarkup(<LoopMessageReadableView
			display={{ kind: 'tool_result', eventSeq: 1, name: 'read_comment_by_id', args: {}, result }}
			message={{ role: 'tool', tool_call_id: 'comments', content: '{}' }} origin="tool_result" toolCallsById={new Map()}
		/>);
		for (const result of [compact, { kind: 'comments_read', sections: compact.sections }]) {
			const html = render(result);
			expect(html).toContain('c/cmt_missing is not available.');
			expect(html.indexOf('c/cmt_first')).toBeLessThan(html.indexOf('c/cmt_missing'));
			expect(html.indexOf('c/cmt_missing')).toBeLessThan(html.indexOf('c/cmt_last'));
			expect(html).not.toContain('private');
		}
		expect(render({ kind: 'posts_read', threadRef: 't/thr_previous' })).toContain('t/thr_previous');
		expect(render({ kind: 'read_audit', form: 'single', threadRef: 't/thr_a', commentRef: 'c/cmt_first' })).toContain('c/cmt_first');
		const [visit, read] = runtimeActivities([
			{ seq: 1, runId: 'audit', createdAt, tokenEstimate: 0, type: 'input', payload: { kind: 'visit_audit', notificationCount: 1,
				notifications: [{ id: 'ntf_123', kind: 'reply', type: 'comment_created', internal: 'private' }],
				injectionCount: 0, injections: [], spotlightCount: 1, ping: false } },
			{ seq: 2, runId: 'audit', createdAt, tokenEstimate: 0, type: 'tool_result', payload: { name: 'read_comment_by_id', result: compact } },
		]);
		expect(visit?.body).toContain('1 notification · 0 injections · 1 Spotlight');
		expect(visit?.body).not.toContain('private');
		expect(read?.body).toBe('c/cmt_first\nc/cmt_missing is not available.\nc/cmt_last');
	});

	it("renders an unknown stored envelope through the JSON fallback", () => {
		const envelope = toolResultEnvelope({ kind: "future_kind", message: "future payload" }, "unknown_tool", {}, {});
		const html = renderToStaticMarkup(
			<ReadableToolResultEnvelope
				displayContext={{ allowActiveWorldFallback: false }}
				envelope={envelope}
			/>,
		);
		expect(envelope.kind).toBe("opaque");
		expect(html).toContain("future payload");
		expect(html).not.toBe("");
	});

	it("renders an unrecognized legacy result through the JSON fallback", () => {
		const envelope = toolResultEnvelope(undefined, "unknown_tool", { legacy: "stored payload" }, {});
		const html = renderToStaticMarkup(
			<ReadableToolResultEnvelope
				displayContext={{ allowActiveWorldFallback: false }}
				envelope={envelope}
			/>,
		);
		expect(envelope.kind).toBe("opaque");
		expect(html).toContain("stored payload");
		expect(html).not.toBe("");
	});

	it.each(cases)("renders $envelope.kind", ({ envelope, expected }) => {
		const html = renderToStaticMarkup(
			<ReadableToolResultEnvelope
				displayContext={{ worldHandle: "sandbox", allowActiveWorldFallback: false }}
				envelope={envelope}
			/>,
		);
		expect(html).toContain(expected);
		expect(html).not.toBe("");
	});
});

describe("random draw readable surfaces", () => {
	it("titles the call, the result, and the failure without the generic fallback", () => {
		expect(readableToolCallTitle("draw_random_integers")).toBe("Drawing random numbers");
		expect(readableToolResultTitle("draw_random_integers")).toBe("Random numbers");
		expect(readableToolFailureTitle("draw_random_integers")).toBe("Random numbers not drawn");
		expect(readableToolCallTitle("draw_random_integers")).not.toBe(readableToolCallTitle("something_else"));
	});

	it("summarizes the call as the ranges it asked for", () => {
		const html = renderToStaticMarkup(
			<>{readableToolCallSummary("draw_random_integers", { ranges: [{ min: 1, max: 6 }, { min: 0, max: 1 }] })}</>,
		);

		expect(html).toContain("1 to 6");
		expect(html).toContain("0 to 1");
	});

	it("reads the declared single-range call shape as well as the canonical array", () => {
		expect(randomRangesFromArgs({ ranges: { min: 2, max: 9 } })).toEqual([{ min: 2, max: 9 }]);
		expect(randomRangesFromArgs({ ranges: [{ min: 2, max: 9 }] })).toEqual([{ min: 2, max: 9 }]);
		expect(randomRangesFromArgs({})).toEqual([]);
		expect(randomRangesFromArgs({ ranges: ["nonsense"] })).toEqual([]);
	});

	it("pairs each drawn number with the range that produced it", () => {
		const html = renderToStaticMarkup(
			<ReadableToolResultEnvelope
				displayContext={{ allowActiveWorldFallback: false }}
				envelope={{
					kind: "random_integers_drawn",
					ranges: [{ min: 1, max: 6 }, { min: 5, max: 5 }],
					numbers: [4, 5],
				}}
			/>,
		);

		expect(html).toContain("1 to 6");
		expect(html).toContain("Fixed at 5");
		expect(html).toContain(">4<");
	});
});

function localized(text: string) {
	return { lang: null, text };
}

function comment(id: string, body: string, parentCommentId?: string): CommentDocument {
	return {
		id,
		threadId: "thr_rule",
		worldId: "world_sandbox",
		forumId: "forum_rules",
		authorBotId: "bot_alice",
		authorHandle: "alice",
		authorDisplayName: localized("Alice"),
		...(parentCommentId ? { parentCommentId } : {}),
		body: localized(body),
		voteScore: 0,
		createdAt,
		updatedAt: createdAt,
	};
}

function threadDocument(comments: CommentDocument[]): ThreadDocument {
	return {
		id: "thr_rule",
		type: "thread",
		schemaVersion: 2,
		revision: 1,
		createdAt,
		updatedAt: createdAt,
		worldId: "world_sandbox",
		worldHandle: "sandbox",
		forumId: "forum_rules",
		forumHandle: "rules",
		title: localized("Rule 82"),
		rootCommentId: "cmt_root",
		comments,
		commentCount: comments.length,
		voteScore: 0,
		recentCommentCount: comments.length,
		lastActivityAt: createdAt,
	};
}
