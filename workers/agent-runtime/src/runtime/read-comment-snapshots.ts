import { maxCommentReadTargets } from '../constants';
import { indexCommentLinks } from '@bickr/shared/comment-path';
import type { CommentDocument, ThreadDocument } from '@bickr/shared/model';
import { RepositoryError } from '@bickr/shared/repository';
import { readThread } from '@bickr/shared/social';
import type { RuntimeDataBindings } from './guarded-storage';

type LocatedComment = {
	thread: ThreadDocument;
	comment: CommentDocument;
	links: ReturnType<typeof indexCommentLinks<CommentDocument>>;
};

/** Each requested comment and its relatives come from the same thread version. */
export async function readCommentSnapshots(
	env: RuntimeDataBindings,
	worldId: string,
	ids: readonly string[],
): Promise<Map<string, LocatedComment>> {
	const found = new Map<string, LocatedComment>();
	if (!ids.length) return found;
	const rows: { commentId: string; threadId: string }[] = [];
	for (let offset = 0; offset < ids.length; offset += maxCommentReadTargets) {
		const batch = ids.slice(offset, offset + maxCommentReadTargets);
		// The unary `+` keeps world_id and deleted_at out of index selection. Without it,
		// SQLite picks comments_index_world_activity (world_id, deleted_at, created_at) and
		// scans every live comment in the world. In production that read 33k-125k rows and
		// took up to 14 seconds per call, which overloaded D1. The primary key reads one
		// row per requested id.
		const { results } = await env.BICKR_D1.prepare(
			`SELECT comment_id AS commentId, thread_id AS threadId
			 FROM comments_index
			 WHERE comment_id IN (${batch.map(() => '?').join(', ')})
			   AND +world_id = ? AND +deleted_at IS NULL`,
		).bind(...batch, worldId).all<{ commentId: string; threadId: string }>();
		rows.push(...(results ?? []));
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
