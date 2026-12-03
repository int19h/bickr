import { parseCommentRef } from '@bickr/shared/ids';
import { canonicalToolName } from './tool-args';
import { projectReadTree } from './read-tree';

export type LegacyRecord = Record<string, unknown>;
export function legacyRecord(value: unknown): LegacyRecord {
	return value && typeof value === 'object' && !Array.isArray(value) ? value as LegacyRecord : {};
}
export function legacyText(value: unknown): string | undefined {
	return typeof value === 'string' && value.trim() ? value : undefined;
}
export function legacyReadTool(name: unknown): boolean {
	const tool = typeof name === 'string' ? canonicalToolName(name) : '';
	return tool === 'read_comment_by_id' || tool === 'read_thread' || tool === 'read_thread_by_id';
}
export function legacyCommentId(record: LegacyRecord): string | undefined {
	return parseCommentRef(legacyText(record.commentRef)) ?? legacyText(record.commentId) ??
		(record.type === 'comment' ? legacyText(record.id) : undefined);
}
export function legacyReadFocus(record: LegacyRecord): boolean {
	return record.focused === true || record.target === true || record['My focus is on this comment'] === true;
}

export function projectLegacyRead(record: LegacyRecord) {
	const thread = legacyRecord(record.thread);
	const roots = Array.isArray(record.content) ? record.content.map(legacyRecord) : [];
	const unknownRoots = roots.filter(item => !legacyCommentId(item));
	const projection = projectReadTree(roots, source => {
		const id = legacyCommentId(source);
		if (!id) return undefined;
		return { id, source, parentCommentId: legacyText(source.parentCommentId), focused: legacyReadFocus(source),
			replies: Array.isArray(source.replies) ? source.replies.map(legacyRecord) : typeof source.replies === 'number' ? source.replies : undefined };
	}, (source, replies, role) => ({ ...source, replies, ...(role === 'focus' ? { focused: true, ancestorOnly: false } : role === 'ancestor' ? { ancestorOnly: true } : {}) }),
	parseCommentRef(legacyText(record.targetCommentRef)) ?? legacyText(record.targetCommentId),
	parseCommentRef(legacyText(thread.rootCommentRef)) ?? legacyText(thread.rootCommentId));
	return { ...projection, content: [...unknownRoots, ...projection.content] };
}

/** Old JSON reads retain their saved representation, with the same clipping at each consumer. */
export function boundLegacyRead(record: LegacyRecord, incomplete?: string): LegacyRecord {
	const projection = projectLegacyRead(record);
	if (!projection.clipped) return record;
	const postFields = ['commentRef', 'commentId', 'id', 'type', 'parentCommentId', 'threadRef', 'threadId', 'title',
		'author', 'body', 'text', 'focused', 'focusDescription', 'ancestorOnly', 'compact', 'shortened', 'trimmed', 'bodyNotice', 'when'] as const;
	const content: LegacyRecord[] = [];
	const pending = projection.content.map(source => ({ source, destination: content })).reverse();
	while (pending.length) {
		const { source, destination } = pending.pop()!;
		const item = scalarFields(source, postFields);
		destination.push(item);
		if (typeof source.replies === 'number') item.replies = source.replies;
		else if (legacyCommentId(source) && Array.isArray(source.replies)) {
			const replies: LegacyRecord[] = [];
			item.replies = replies;
			for (let index = source.replies.length - 1; index >= 0; index -= 1) pending.push({ source: legacyRecord(source.replies[index]), destination: replies });
		}
	}
	return {
		...scalarFields(record, ['operation', 'context', 'targetCommentRef', 'targetCommentId', 'upthread']),
		...(record.thread ? { thread: scalarFields(legacyRecord(record.thread), ['threadRef', 'rootCommentRef', 'id', 'rootCommentId', 'title',
			'author', 'forum', 'commentCount', 'locked', 'commentLimit', 'voteScore', 'lastActivity']) } : {}),
		...(record.rootPost ? { rootPost: scalarFields(legacyRecord(record.rootPost), postFields) } : {}),
		content,
		...(projection.incompleteAncestry && incomplete ? { upthread: incomplete } : {}),
	};
}

function scalarFields(source: LegacyRecord, fields: readonly string[]): LegacyRecord {
	const output: LegacyRecord = {};
	for (const field of fields) {
		const value = source[field];
		if (typeof value === 'string' || typeof value === 'number' || typeof value === 'boolean' || value === null) output[field] = value;
	}
	return output;
}
