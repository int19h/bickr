import { parseThreadRef } from '@bickr/shared/ids';
import type { ChatMessage, LoopMessageRow } from '../types';
import { facetFingerprint, type ResultFacetSlot, type ResultFacetValue } from './result-context-scope';
import { boundLegacyRead, legacyCommentId, legacyReadTool, legacyRecord, legacyText, type LegacyRecord } from './legacy-read';
import { canonicalToolName } from './tool-args';
import { notificationBodyPart } from './notification-body';

function json(value: unknown): unknown {
	if (typeof value !== 'string') return value;
	try { return JSON.parse(value); } catch { return undefined; }
}

function toolName(name: unknown): string | undefined {
	return typeof name === 'string' && name ? canonicalToolName(name) : undefined;
}

function key(runId: string, callId: string): string { return JSON.stringify([runId, callId]); }

/** The matching assistant call also identifies synthetic results without a display event. */
export function legacyResultTools(rows: readonly LoopMessageRow[]): Map<number, string> {
	const calls = new Map<string, string>();
	const origins = new Map<number, string>();
	for (const row of rows) {
		if (row.role !== 'assistant' && (row.role !== 'tool' || row.tool_result_view_json)) continue;
		const message = json(row.message_json) as ChatMessage | undefined;
		if (row.role === 'assistant') {
			for (const call of message?.tool_calls ?? []) {
				const name = toolName(call.function.name);
				if (name) calls.set(key(row.run_id, call.id), name);
			}
			continue;
		}
		const name = toolName(row.display_tool_name) ?? toolName(legacyRecord(json(row.display_event_payload_json)).name) ??
			(message?.tool_call_id ? calls.get(key(row.run_id, message.tool_call_id)) : undefined);
		if (name) origins.set(row.seq, name);
	}
	return origins;
}

function isRead(record: LegacyRecord, name?: string): boolean {
	if (name) return legacyReadTool(name);
	if (legacyReadTool(record.operation)) return true;
	return Array.isArray(record.content) && Boolean(record.thread || record.targetCommentRef || record.targetCommentId ||
		record.content.some(value => {
			const item = legacyRecord(value);
			return item.type === 'thread' && item.id || item.type === 'comment' && legacyCommentId(item);
		}));
}

export function legacyResultContent(value: unknown, origin?: string, incomplete?: string): unknown {
	const parsed = json(value);
	const record = legacyRecord(parsed);
	if (origin === 'read_comment_by_id' && Array.isArray(record.sections)) {
		let changed = false;
		const sections = record.sections.map(value => {
			const section = legacyRecord(value);
			if (section.kind !== 'read') return section;
			const read = legacyRecord(section.read);
			const bounded = boundLegacyRead(read, incomplete);
			if (bounded === read) return section;
			changed = true;
			return { kind: 'read', commentRef: section.commentRef, read: bounded };
		});
		if (changed) return { sections };
	}
	return isRead(record, origin) ? boundLegacyRead(record, incomplete) : parsed;
}

type BodyRecord = { record: LegacyRecord; excerpt: boolean; fallbackField?: 'text'; threadId?: string };

/** The originating tool declares the only legacy slots that can hold post bodies. */
function bodyRecords(value: unknown, origin?: string): BodyRecord[] {
	const record = legacyRecord(value);
	const search = origin === 'search_threads' || origin === 'search_threads_semantic';
	if (search || !origin && (Array.isArray(value) || Array.isArray(record.posts))) {
		const hits = Array.isArray(value) ? value : Array.isArray(record.posts) ? record.posts : [];
		return hits.map(item => ({ record: legacyRecord(item), excerpt: true }));
	}
	if (origin === 'check_notifications' || (!origin && Array.isArray(record.events))) {
		const slots: BodyRecord[] = [];
		for (const value of Array.isArray(record.events) ? record.events : []) {
			const event = legacyRecord(value);
			const comment = legacyRecord(event.comment);
			const thread = legacyRecord(event.thread);
			const reasons = Array.isArray(event.deliveryReasons) ? event.deliveryReasons : [];
			// Without a kind, the post's author, its words or a delivery reason
			// distinguishes a rendered slot from a notice or heading.
			const part = typeof event.kind === 'string' ? notificationBodyPart(event.kind, Boolean(event.comment))
				: event.comment && (comment.author || comment.body || comment.text || reasons.includes('direct_reply') || reasons.includes('mention')) ? 'comment'
				: event.thread && (thread.author || thread.body || thread.text || reasons.includes('personal_forum_post')) ? 'thread'
				: undefined;
			if (part) slots.push({ record: part === 'comment' ? comment : thread, excerpt: false, fallbackField: 'text' });
		}
		return slots;
	}

	const reads = origin === 'read_comment_by_id' && Array.isArray(record.sections)
		? record.sections.flatMap(section => legacyRecord(section).kind === 'read' ? [legacyRecord(legacyRecord(section).read)] : [])
		: isRead(record, origin) ? [record] : [];
	const slots: BodyRecord[] = [];
	for (const read of reads) {
		const thread = legacyRecord(read.thread);
		const threadId = parseThreadRef(legacyText(thread.threadRef)) ?? legacyText(thread.id);
		if (legacyCommentId(read)) slots.push({ record: read, excerpt: false });
		if (read.rootPost && threadId) slots.push({ record: legacyRecord(read.rootPost), excerpt: false, threadId });
		const pending = (Array.isArray(read.content) ? read.content : []).slice().reverse();
		const visited = new Set<object>();
		while (pending.length) {
			const raw = pending.pop();
			if (!raw || typeof raw !== 'object' || visited.has(raw)) continue;
			visited.add(raw);
			const item = legacyRecord(raw);
			slots.push({ record: item, excerpt: false });
			if (!Array.isArray(item.replies)) continue;
			for (let index = item.replies.length - 1; index >= 0; index -= 1) pending.push(item.replies[index]);
		}
	}
	return slots;
}

/**
 * Adapt the old saved JSON without treating header refs or search hits as full
 * reads. Remove after the active-row census, WI-F compaction, and version change.
 */
export async function legacyResultProjection(content: unknown, origin?: string, incomplete?: string, fits?: (content: unknown) => boolean) {
	const parsed = json(content);
	const bounded = legacyResultContent(parsed, origin, incomplete);
	const facets: ResultFacetValue[] = [];
	const locations: { record: LegacyRecord; field: 'body' | 'text' | 'snippet'; before: ResultFacetValue }[] = [];
	const slots: ResultFacetSlot[] = [];
	for (const { record, excerpt, threadId, fallbackField } of bodyRecords(bounded, origin)) {
		const commentId = legacyCommentId(record);
		const entityId = commentId ?? threadId ?? parseThreadRef(legacyText(record.threadRef)) ??
			(record.type === 'thread' ? legacyText(record.id) : undefined);
		if (!entityId) continue;
		const field = 'body' in record || record.type === 'comment' ? 'body' : 'text' in record ? 'text'
			: 'snippet' in record || excerpt ? 'snippet' : fallbackField ?? 'body';
		const text = legacyText(record[field])?.trim();
		// A compact post points back to the forum. It does not claim a body in context.
		if (record.compact === true || !text && typeof record.bodyNotice === 'string') continue;
		const storedExcerpt = excerpt ? legacyText(record.originalSnippet)?.trim() : undefined;
		// A legacy search ref without its original words cannot acquire a body.
		if (excerpt && !text && !storedExcerpt) continue;
		const facet = commentId ? 'comment_body' : 'thread_body';
		const flag = record.shortened === true || record.trimmed === true ? { shortened: true as const } : {};
		const rules = excerpt ? { excerpt: true as const } : flag;
		const before: ResultFacetValue = text
			? { state: 'shown', entityId, facet, fingerprint: await facetFingerprint(text), value: text, ...rules }
			: { state: 'known', entityId, facet, fingerprint: storedExcerpt ? await facetFingerprint(storedExcerpt) : '',
				...(storedExcerpt ? { value: storedExcerpt } : {}), ...rules };
		const index = facets.push(before) - 1;
		locations.push({ record, field, before });
		slots.push({ facets, index, ...(before.fingerprint ? {} : { unversioned: true }),
			...(before.state === 'known' && fits ? { tryRestore(value) {
				const previous = record[field];
				record[field] = value.value;
				// Reserve space in the retained row before consuming the source.
				// An earlier slot can still take the body if this one does not fit.
				const rollback = () => {
					if (previous === undefined) delete record[field];
					else record[field] = previous;
				};
				if (fits(bounded)) return rollback;
				rollback();
				return false;
			} } : {}) });
	}
	return {
		facets, slots,
		// Return the original bytes unless clipping or hydration changed the JSON.
		updatedContent(): string | undefined {
			let changed = bounded !== parsed;
			for (const [index, location] of locations.entries()) {
				const value = facets[index]!;
				if (value === location.before || value.state !== 'shown') continue;
				location.record[location.field] = value.value;
				changed = true;
			}
			return changed && (!fits || fits(bounded)) ? JSON.stringify(bounded) : undefined;
		},
	};
}

export async function legacyResultFacets(content: unknown, origin?: string): Promise<ResultFacetValue[]> {
	return (await legacyResultProjection(content, origin)).facets;
}
