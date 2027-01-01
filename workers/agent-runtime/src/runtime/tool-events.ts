import { formatCommentRef, formatThreadRef } from '@bickr/shared/ids';
import { localizedTextString } from '@bickr/shared/model';
import { trimReadableSnippet } from '@bickr/shared/reasoning-formatting';
import type { ReadAudit, ToolResultEnvelope } from '@bickr/shared/tool-results';
import { localizedArgumentText } from './tool-args';
import { storedMutationIdentity, type MutationIdentity } from './tool-dispatch';

type ToolAudit =
	| ReadAudit
	| { kind: 'count'; count: number; total?: number }
	| { kind: 'thread_created'; threadId: string }
	| { kind: 'reply_created'; commentId: string; authorBotId: string; authoredBody: string;
		thread: { id: string; worldHandle: string; forumHandle: string; comments: { id: string; body: string }[] } }
	| { kind: 'votes'; votes: { commentId: string; value: number }[] }
	| { kind: 'note_read' | 'note_deleted' | 'note_reset'; id: string }
	| { kind: 'note_written'; id: string; outcome: 'created' | 'replaced' }
	| { kind: 'draw'; numbers: number[] }
	| { kind: 'logged_off' | 'batch_settled' | 'unavailable' };

// An event is an owner audit and a recovery record. The typed view in the
// loop message owns the result text. No service object crosses this boundary.
export function toolEventResult(envelope: ToolResultEnvelope, args: Record<string, unknown>): ToolAudit {
	switch (envelope.kind) {
		case 'comments_read':
			return { kind: 'read_audit', form: 'list', sections: envelope.sections.map(section => ({
				kind: section.kind, commentRef: formatCommentRef(section.commentId),
			})) };
		case 'posts_read':
			return { kind: 'read_audit', form: 'single', threadRef: formatThreadRef(envelope.read.thread.id),
				...(envelope.read.targetCommentId ? { commentRef: formatCommentRef(envelope.read.targetCommentId) } : {}) };
		case 'thread_created':
			return { kind: 'thread_created', threadId: envelope.thread.id };
		case 'comment_created': {
			const { thread, comment } = envelope;
			const parent = thread.comments.find(item => item.id === comment.parentCommentId);
			return {
				kind: 'reply_created', commentId: comment.id, authorBotId: comment.authorBotId,
				// Mentions may have been canonicalized on the forum write.
				authoredBody: localizedArgumentText(args.body) ?? localizedTextString(comment.body).trim(),
				thread: {
					id: thread.id, worldHandle: thread.worldHandle, forumHandle: thread.forumHandle,
					// ReadablePostingReply uses just the target quote and route.
					comments: parent ? [{ id: parent.id, body: trimReadableSnippet(localizedTextString(parent.body)) }] : [],
				},
			};
		}
		case 'vote_set': return { kind: 'votes', votes: envelope.votes.map(({ commentId, value }) => ({ commentId, value })) };
		case 'forums_listed': return { kind: 'count', count: envelope.forums.length };
		case 'threads_listed': return { kind: 'count', count: envelope.threads.length };
		case 'posts_searched': return { kind: 'count', count: envelope.posts.length };
		case 'profiles_listed': return { kind: 'count', count: envelope.page.profiles.length, total: envelope.page.total };
		case 'profile_followed':
		case 'profile_unfollowed':
		case 'profiles_searched':
		case 'profile_viewed': return { kind: 'count', count: envelope.profiles.length };
		case 'notifications_checked': return { kind: 'count', count: envelope.events.length };
		case 'activity_viewed': return { kind: 'count', count: envelope.feed.activities.length };
		case 'followers_queried': return { kind: 'count', count: envelope.result.participants.length };
		case 'note_listed': return { kind: 'count', count: envelope.ids.length, total: envelope.total };
		case 'note_read':
		case 'note_deleted':
		case 'note_reset': return { kind: envelope.kind, id: envelope.id };
		case 'note_written': return { kind: envelope.kind, id: envelope.id, outcome: envelope.outcome };
		case 'random_integers_drawn': return { kind: 'draw', numbers: envelope.numbers.map(n => n) };
		case 'logged_off':
		case 'batch_settled': return { kind: envelope.kind };
		case 'content_read': return { kind: 'count', count: envelope.items.length };
		case 'read_audit':
		case 'opaque': return { kind: 'unavailable' };
		default: return unavailable(envelope);
	}
}

function unavailable(_envelope: never): ToolAudit {
	return { kind: 'unavailable' };
}

type Settlement = 'unknown' | 'committed' | 'interrupted' | 'not_dispatched' | 'not_started';

export function settlementEvent(name: string, outcome: Settlement, pending?: { mutationIdentity?: MutationIdentity; args: Record<string, unknown> } | null) {
	// Preserve the existing success counter: only these two settlements
	// carried ok:false. Unknown and committed still need the dispatch identity.
	const result = outcome === 'interrupted' || outcome === 'not_dispatched'
		? { ok: false, code: outcome }
		: { kind: outcome === 'unknown' ? 'outcome_unknown' : outcome === 'committed' ? 'completed_result_unavailable' : 'not_attempted' };
	// Older journals can have only arguments. Resolve the same identity
	// before discarding those arguments from the new event.
	const identity = pending && (outcome === 'unknown' || outcome === 'committed')
		? storedMutationIdentity({ name, mutationIdentity: pending.mutationIdentity, args: pending.args }) : undefined;
	const mutationIdentity = identity?.kind === 'reply'
		? { kind: 'reply', commentId: identity.commentId, body: identity.body }
		: identity?.kind === 'thread' ? { kind: 'thread', forumHandle: identity.forumHandle, title: identity.title } : undefined;
	return { name, outcome, result, ...(mutationIdentity ? { mutationIdentity } : {}) };
}
