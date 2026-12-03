import { parseCommentRef } from '@bickr/shared/ids';
import type { ChatMessage, LoopMessageRow, ToolCall } from '../types';
import { toolResultViewFromRow } from './result-messages';
import { canonicalToolName, localizedArgumentText } from './tool-args';

const writeTools = new Set(['create_thread', 'reply_to_comment', 'make_additional_reply_to_the_same_comment']);

function record(value: unknown): Record<string, unknown> {
	return value && typeof value === 'object' && !Array.isArray(value) ? value as Record<string, unknown> : {};
}

function parse(value: string | null | undefined): Record<string, unknown> {
	try { return record(JSON.parse(value ?? '')); } catch { return {}; }
}

/** A submitted body only supplies evidence when its retained result confirms the created ID. */
export function retainedPostWrites(rows: readonly LoopMessageRow[]): Map<string, Set<string>> {
	const calls = new Map<string, ToolCall>();
	const bodies = new Map<string, Set<string>>();
	for (const row of rows) {
		const message = JSON.parse(row.message_json) as ChatMessage;
		if (message.role === 'assistant') {
			for (const call of message.tool_calls ?? []) {
				if (writeTools.has(canonicalToolName(call.function.name))) calls.set(JSON.stringify([row.run_id, call.id]), call);
			}
		}
		if (message.role !== 'tool' || !message.tool_call_id) continue;
		const call = calls.get(JSON.stringify([row.run_id, message.tool_call_id]));
		if (!call) continue;
		const body = localizedArgumentText(parse(call.function.arguments).body)?.trim();
		if (!body) continue;
		const thread = canonicalToolName(call.function.name) === 'create_thread';
		const view = toolResultViewFromRow(row);
		let id: string | undefined;
		if (view) {
			id = thread && view.kind === 'create_thread' ? view.thread.rootCommentId
				: !thread && view.kind === 'reply_to_comment' ? view.commentId : undefined;
		} else {
			const receipt = parse(message.content);
			const ref = thread ? record(receipt.thread).rootCommentRef : record(receipt.comment).commentRef;
			if (receipt.ok === true && typeof ref === 'string') id = parseCommentRef(ref);
		}
		if (!id) continue;
		const values = bodies.get(id) ?? new Set<string>();
		values.add(body);
		bodies.set(id, values);
	}
	return bodies;
}
