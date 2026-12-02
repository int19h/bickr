import type { BotRuntimeEventType } from '@bickr/shared/model';
import type { ToolResultEnvelope } from '@bickr/shared/tool-results';
import { jsonSize, runtimeStoredValueByteLimit } from './json-size';

function fits(value: unknown): boolean {
	return jsonSize(value, runtimeStoredValueByteLimit) !== Infinity;
}

/** The history view and chunked inference log carry the rendered result. */
export function boundedToolEventPayload(type: BotRuntimeEventType, payload: unknown): unknown {
	if (type !== 'tool_call' && type !== 'tool_result' || fits(payload)) return payload;

	const record = payload && typeof payload === 'object' ? payload as Record<string, unknown> : {};
	const name = typeof record.name === 'string' ? record.name.slice(0, 128) : 'unknown_tool';
	const fallback = { name, auditOmitted: true };
	const args = fits({ ...fallback, args: record.args }) ? record.args : undefined;
	if (type === 'tool_call') return { ...fallback, args };
	const status = {
		...fallback,
		outcome: typeof record.outcome === 'string' ? record.outcome.slice(0, 40) : undefined,
		error: record.error === true ? true : undefined,
	};
	const envelope = record.envelope as ToolResultEnvelope | undefined;
	let details = envelope ? { result: null, envelope } : { result: record.result };
	if (!fits({ ...status, args, ...details }) && envelope?.kind === 'comment_created') {
		// The duplicate-reply guard needs the produced post and the thread's
		// identity. Keep those even when the complete coordinator document is large.
		const { comment, thread } = envelope;
		const ids = new Set([comment.id, comment.parentCommentId, thread.rootCommentId]);
		details = { result: null, envelope: { kind: envelope.kind, comment,
			thread: { ...thread, comments: thread.comments.filter(post => ids.has(post.id)) } } };
	}
	const withArgs = { ...status, args, ...details };
	if (fits(withArgs)) return withArgs;
	const withoutArgs = { ...status, ...details };
	if (fits(withoutArgs)) return withoutArgs;
	const argsOnly = { ...status, args, result: null };
	return fits(argsOnly) ? argsOnly : { ...status, result: null };
}
