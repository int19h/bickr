import { commentForest, commentParentPath, indexCommentLinks } from '@bickr/shared/comment-path';
import { maxCommentReadDepth } from '../constants';

type ReadLink<T> = {
	id: string;
	parentCommentId?: string;
	source: T;
	focused?: boolean;
	replies?: readonly T[] | number;
};

export type ReadTreeProjection<T> = {
	content: T[];
	clipped: boolean;
	incompleteAncestry: boolean;
};

export function walkReadTree<T extends { replies?: T[] | number }>(roots: readonly T[], visit: (node: T, depth: number) => void): void {
	const pending = roots.map(node => ({ node, depth: 0 })).reverse();
	const visited = new Set<T>();
	while (pending.length) {
		const { node, depth } = pending.pop()!;
		if (visited.has(node)) continue;
		visited.add(node);
		visit(node, depth);
		if (!Array.isArray(node.replies)) continue;
		for (let index = node.replies.length - 1; index >= 0; index -= 1) pending.push({ node: node.replies[index]!, depth: depth + 1 });
	}
}

export function copyReadPost<T extends { replies?: T[] | number }>(source: T, replies: T[] | number, role?: 'focus' | 'ancestor'): T {
	return { ...source, replies, ...(role === 'focus' ? { focused: true, ancestorOnly: false } : role === 'ancestor' ? { ancestorOnly: true } : {}) };
}

/** Select the focus and its ancestors before walking descendants. Each saved section has its own path. */
export function projectReadTree<T>(
	roots: readonly T[],
	link: (source: T) => ReadLink<T> | undefined,
	copy: (source: T, replies: T[] | number, role?: 'focus' | 'ancestor') => T,
	targetId?: string,
	rootId?: string,
): ReadTreeProjection<T> {
	const links: ReadLink<T>[] = [];
	const visited = new Set<T>();
	const pending = roots.map(source => ({ source, parent: undefined as string | undefined })).reverse();
	let clipped = false;
	while (pending.length) {
		const { source, parent } = pending.pop()!;
		if (visited.has(source)) { clipped = true; continue; }
		visited.add(source);
		const node = link(source);
		if (!node) continue;
		links.push({ ...node, parentCommentId: parent ?? node.parentCommentId });
		if (Array.isArray(node.replies)) {
			for (let i = node.replies.length - 1; i >= 0; i -= 1) pending.push({ source: node.replies[i]!, parent: node.id });
		}
	}

	const indexed = indexCommentLinks(links);
	const focuses = links.filter(node => node.focused);
	const focus = (targetId ? indexed.byId.get(targetId) : undefined) ?? (focuses.length === 1 ? focuses[0] : undefined);
	const output = new Map<string, T[]>();
	const content: T[] = [];
	const append = ({ source, id, replies }: ReadLink<T>, destination: T[], hidden: number, role?: 'focus' | 'ancestor'): T[] => {
		const children: T[] = [];
		const omitted = role === 'ancestor' ? 0 : Math.max(hidden, typeof replies === 'number' ? replies : 0);
		destination.push(copy(source, omitted || children, role));
		output.set(id, children);
		return children;
	};

	if (focus) {
		const { path, end } = commentParentPath(focus, indexed.byId, rootId);
		const incompleteAncestry = end === 'depth' || end === 'cycle';
		clipped ||= incompleteAncestry || !focus.focused;
		const seen = new Set(path.map(node => node.id));
		let destination = content;
		for (let index = path.length - 1; index > 0; index -= 1) destination = append(path[index]!, destination, 0, 'ancestor');
		const stack = [{ node: focus, depth: path.length - 1, destination }];
		while (stack.length) {
			const next = stack.pop()!;
			const children = (indexed.children.get(next.node.id) ?? []).filter(child => !seen.has(child.id));
			for (const child of children) seen.add(child.id);
			const hidden = next.depth === maxCommentReadDepth ? children.length : 0;
			const replies = append(next.node, next.destination, hidden, next.node === focus ? 'focus' : undefined);
			if (hidden || typeof next.node.replies === 'number') {
				clipped ||= hidden > 0;
				continue;
			}
			for (let index = children.length - 1; index >= 0; index -= 1) {
				stack.push({ node: children[index]!, depth: next.depth + 1, destination: replies });
			}
		}
		return { content, clipped: clipped || output.size !== links.length, incompleteAncestry };
	}

	for (const { comment, hiddenDirectReplies } of commentForest(links, rootId)) {
		const parent = comment.id === rootId || !comment.parentCommentId ? undefined : output.get(comment.parentCommentId);
		append(comment, parent ?? content, hiddenDirectReplies);
	}
	return { content, clipped: clipped || output.size !== links.length, incompleteAncestry: false };
}
