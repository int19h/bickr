import { maxCommentReadDepth } from './thread-policy';

type LinkedComment = { id: string; parentCommentId?: string | null };

export function indexCommentLinks<T extends LinkedComment>(comments: readonly T[]) {
	const byId = new Map<string, T>();
	const children = new Map<string, T[]>();
	for (const comment of comments) {
		if (byId.has(comment.id)) continue;
		byId.set(comment.id, comment);
		if (!comment.parentCommentId) continue;
		const siblings = children.get(comment.parentCommentId);
		if (siblings) siblings.push(comment);
		else children.set(comment.parentCommentId, [comment]);
	}
	return { byId, children };
}

/** The first entry is the focus. The root, when reached, is the last entry. */
export function commentParentPath<T extends LinkedComment>(
	focus: T, byId: ReadonlyMap<string, T>, rootCommentId?: string,
): { path: T[]; end: 'root' | 'missing' | 'cycle' | 'depth' } {
	const path = [focus];
	const seen = new Set([focus.id]);
	let current = focus;
	while (current.id !== rootCommentId) {
		const parent = current.parentCommentId ? byId.get(current.parentCommentId) : undefined;
		if (!parent) return { path, end: 'missing' };
		if (seen.has(parent.id)) return { path, end: 'cycle' };
		if (path.length > maxCommentReadDepth) return { path, end: 'depth' };
		seen.add(parent.id);
		path.push(parent);
		current = parent;
	}
	return { path, end: 'root' };
}

/** Walk the flat forest without promoting descendants beyond the depth bound to roots. */
export function commentForest<T extends LinkedComment>(
	comments: readonly T[], rootCommentId?: string,
): { comment: T; hiddenDirectReplies: number }[] {
	const { byId, children } = indexCommentLinks(comments);
	const seen = new Set<string>();
	const roots = [...byId.values()].filter(comment => comment.id === rootCommentId ||
		!comment.parentCommentId || comment.parentCommentId === comment.id || !byId.has(comment.parentCommentId));
	const pending = roots.map(comment => ({ comment, depth: 0 })).reverse();
	const carried: { comment: T; hiddenDirectReplies: number }[] = [];
	while (pending.length) {
		const { comment, depth } = pending.pop()!;
		if (seen.has(comment.id)) continue;
		seen.add(comment.id);
		const replies = (children.get(comment.id) ?? []).filter(child => !seen.has(child.id) && child.id !== rootCommentId);
		carried.push({ comment, hiddenDirectReplies: depth === maxCommentReadDepth ? replies.length : 0 });
		if (depth < maxCommentReadDepth) {
			for (let index = replies.length - 1; index >= 0; index -= 1) {
				pending.push({ comment: replies[index]!, depth: depth + 1 });
			}
		}
	}
	return carried;
}
