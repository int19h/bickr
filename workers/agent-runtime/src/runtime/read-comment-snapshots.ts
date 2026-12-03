import { maxCommentReadTargets } from '../constants';
import { indexCommentLinks } from '@bickr/shared/comment-path';
import type { CommentDocument, ThreadDocument } from '@bickr/shared/model';
import { RepositoryError } from '@bickr/shared/repository';
import { readThread } from '@bickr/shared/social';
import type { Env } from '../types';

type LocatedComment = {
	thread: ThreadDocument;
	comment: CommentDocument;
	links: ReturnType<typeof indexCommentLinks<CommentDocument>>;
};

/** Each requested comment and its relatives come from the same thread version. */
export async function readCommentSnapshots(
	env: Pick<Env, 'BICKR_D1' | 'BICKR_KV'>,
	worldId: string,
	ids: readonly string[],
): Promise<Map<string, LocatedComment>> {
	const found = new Map<string, LocatedComment>();
	if (!ids.length) return found;
	const rows: { commentId: string; threadId: string }[] = [];
	for (let offset = 0; offset < ids.length; offset += maxCommentReadTargets) {
		const batch = ids.slice(offset, offset + maxCommentReadTargets);
		const { results } = await env.BICKR_D1.prepare(
			`SELECT comment_id AS commentId, thread_id AS threadId
			 FROM comments_index
			 WHERE comment_id IN (${batch.map(() => '?').join(', ')})
			   AND world_id = ? AND deleted_at IS NULL`,
		).bind(...batch, worldId).all<{ commentId: string; threadId: string }>();
		rows.push(...results);
	}
	const byThread = Map.groupBy(rows, row => row.threadId);
	for (const [threadId, rows] of byThread) {
		let thread: ThreadDocument;
		try {
			thread = await readThread(env.BICKR_KV, threadId);
		} catch (error) {
			if (error instanceof RepositoryError && error.code === 'not_found') continue;
			throw error;
		}
		if (thread.worldId !== worldId) continue;
		const links = indexCommentLinks(thread.comments);
		for (const { commentId } of rows) {
			const comment = links.byId.get(commentId);
			if (comment) found.set(commentId, { thread, comment, links });
		}
	}
	return found;
}
