import type { ChatMessage } from '../types';
import { boundStoredReadView, renderToolResultView, toolResultViewSchemaVersion, type ToolResultView, type ResultRenderContext } from './tool-result-views';
import { legacyResultContent } from './legacy-result-facets';

const resultView = Symbol('toolResultView');
type MessageWithView = ChatMessage & { [resultView]?: ToolResultView };
export type StoredResultViewColumns = { tool_result_view_json?: string | null; tool_result_view_version?: number | null };

/** The symbol stays on this message. It never enters provider JSON. */
export function attachToolResultView(message: ChatMessage, view: ToolResultView): ChatMessage {
	if (message.role !== 'tool' || !message.tool_call_id) throw new Error('A result view needs a tool message and its call ID.');
	Object.defineProperty(message, resultView, { value: view });
	return message;
}
export function toolResultViewForMessage(message: ChatMessage): ToolResultView | undefined { return (message as MessageWithView)[resultView]; }

export function toolResultViewFromRow(row: StoredResultViewColumns): ToolResultView | null {
	if (!row.tool_result_view_json) return null;
	if (row.tool_result_view_version !== toolResultViewSchemaVersion) throw new Error('The tool result view schema version is not supported.');
	return boundStoredReadView(JSON.parse(row.tool_result_view_json) as ToolResultView);
}
export function renderStoredLoopMessage(row: { message_json: string; display_tool_name?: string | null } & StoredResultViewColumns, context: ResultRenderContext, legacyTool?: string): ChatMessage {
	const message = JSON.parse(row.message_json) as ChatMessage;
	const view = toolResultViewFromRow(row);
	if (view) return { role: 'tool', tool_call_id: message.tool_call_id, content: renderToolResultView(view, context) };
	if (message.role === 'tool' && typeof message.content === 'string') {
		let original: unknown;
		try { original = JSON.parse(message.content); } catch { /* Old tool results can also be plain text. */ }
		if (original && typeof original === 'object') {
			const bounded = legacyResultContent(original, legacyTool ?? row.display_tool_name ?? undefined, context.text.format('result.comment.upthread.incomplete'));
			if (bounded !== original) return { ...message, content: JSON.stringify(bounded) };
		}
	}
	return message;
}
