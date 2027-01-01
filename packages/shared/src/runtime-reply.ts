import type { CommentDocument, RequiredLocalizedText, ThreadDocument } from "./model";
import type { D1DatabaseLike } from "./storage";

export const runtimeReplyRoute = /^\/threads\/([^/]+)\/runtime-replies$/;
export const legacyReplyRoute = /^\/comments\/([^/]+)\/replies$/;

export type RuntimeReplyCommand = {
	version: 1;
	intent: "ordinary" | "additional";
	parentCommentId: string;
	body: RequiredLocalizedText;
	spotlightId?: string;
};

export type PriorRuntimeReply = {
	kind: "prior_reply";
	reply: { commentId: string; body: string; urlPath: string; createdAt: string };
};

export type RuntimeReplyResult = PriorRuntimeReply
	| { kind: "comment_created"; thread: ThreadDocument; comment: CommentDocument };

export async function liveReplyParent(db: D1DatabaseLike, commentId: string): Promise<{ threadId: string } | null> {
	return db.prepare(`SELECT thread_id AS threadId
		FROM comments_index WHERE comment_id = ? AND deleted_at IS NULL LIMIT 1`)
		.bind(commentId).first<{ threadId: string }>();
}
