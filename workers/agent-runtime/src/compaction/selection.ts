import type { StoredResultViewColumns } from '../runtime/result-messages';
import type { BotInferenceSubmissionMessage, BotLoopMessageOrigin } from '@bickr/shared/model';
import { compactionRowTokenFraction } from './limits';

type ChatMessage = BotInferenceSubmissionMessage;

export type CompactionMessageRow = StoredResultViewColumns & {
	message_json: string;
	origin: BotLoopMessageOrigin;
};

export type CompactionCandidateEstimate<Row extends CompactionMessageRow = CompactionMessageRow> = {
	row: Row;
	tokens: number;
};

/** Rows that compaction retires together. */
export type CompactionGroup<Row extends CompactionMessageRow = CompactionMessageRow> = {
	rows: Row[];
	tokens: number;
	/** The only message in the group summarizes older history. */
	isSummary: boolean;
};

export type CompactionRowSelection<Row extends CompactionMessageRow = CompactionMessageRow> = {
	rows: Row[];
	/** The rows do not fit the budget, and no smaller selection makes progress. */
	overBudgetFallback: boolean;
};

export type CompactionSelectionOptions<Row extends CompactionMessageRow = CompactionMessageRow> = {
	canIncludeRows?: (rows: readonly Row[]) => boolean;
	requireMinimumSelectedTokens?: boolean;
};

const compactionOverBudgetFallbackMinSelectedTokens = 1_000;

/**
 * A request that holds only summaries rewrites them. It retires no history, and
 * each rewrite can lose detail.
 */
export function holdsOnlySummaries(groups: readonly CompactionGroup[]): boolean {
	return groups.every(group => group.isSummary);
}

export function compactionRowSelectionForEstimatedBudget<Row extends CompactionMessageRow>(
	rows: readonly CompactionCandidateEstimate<Row>[],
	limitTokens: number,
	options: CompactionSelectionOptions<Row> = {},
): CompactionRowSelection<Row> {
	const groups = loopMessageCompactionGroups(rows);
	const promptLimitTokens = Math.max(1, Math.floor(limitTokens));
	const targetTokens = Math.max(1, Math.ceil(promptLimitTokens * compactionRowTokenFraction));
	const selected: CompactionGroup<Row>[] = [];
	let selectedTokens = 0;
	const rowsOf = (chosen: readonly CompactionGroup<Row>[]) => chosen.flatMap(group => group.rows);
	for (const group of groups) {
		const nextTokens = selectedTokens + group.tokens;
		const next = [...selected, group];
		const fits = nextTokens <= promptLimitTokens && options.canIncludeRows?.(rowsOf(next)) !== false;
		if (!fits || nextTokens >= targetTokens) {
			const needsGroup = selectedTokens < compactionOverBudgetFallbackMinSelectedTokens || holdsOnlySummaries(selected);
			return {
				rows: rowsOf(needsGroup ? next : selected),
				overBudgetFallback: needsGroup && !fits,
			};
		}
		selected.push(group);
		selectedTokens = nextTokens;
	}
	return {
		rows: options.requireMinimumSelectedTokens && selectedTokens < compactionOverBudgetFallbackMinSelectedTokens ? [] : rowsOf(selected),
		overBudgetFallback: false,
	};
}

export function oldestRowsForTokenFraction<T>(rows: readonly { row: T; tokens: number }[], fraction: number): T[] {
	const totalTokens = rows.reduce((total, item) => total + Math.max(0, item.tokens), 0);
	if (totalTokens <= 0 || fraction <= 0) {
		return [];
	}
	const targetTokens = Math.ceil(totalTokens * Math.min(1, fraction));
	const selected: T[] = [];
	let selectedTokens = 0;
	for (const item of rows) {
		selected.push(item.row);
		selectedTokens += Math.max(0, item.tokens);
		if (selectedTokens >= targetTokens) {
			break;
		}
	}
	return selected;
}

export function reducedCompactionRowsAfterOutputLimit<Row extends CompactionMessageRow>(
	estimates: readonly CompactionCandidateEstimate<Row>[],
): Row[] {
	const groups = loopMessageCompactionGroups(estimates);
	if (groups.length <= 1) {
		return estimates.map(({ row }) => row);
	}
	const totalTokens = groups.reduce((total, group) => total + Math.max(0, group.tokens), 0);
	const targetTokens = Math.max(1, Math.floor(totalTokens / 2));
	let selectedGroups: CompactionGroup<Row>[] = [];
	let selectedTokens = 0;
	for (const group of groups) {
		if (
			!holdsOnlySummaries(selectedGroups) &&
			selectedTokens >= compactionOverBudgetFallbackMinSelectedTokens &&
			selectedTokens + group.tokens > targetTokens
		) {
			break;
		}
		selectedGroups.push(group);
		selectedTokens += group.tokens;
		if (selectedTokens >= targetTokens && !holdsOnlySummaries(selectedGroups)) {
			break;
		}
	}
	if (selectedGroups.length === 0 || selectedGroups.length >= groups.length) {
		selectedGroups = groups.slice(0, -1);
	}
	const reducedTokens = selectedGroups.reduce((total, group) => total + Math.max(0, group.tokens), 0);
	if (reducedTokens < compactionOverBudgetFallbackMinSelectedTokens || holdsOnlySummaries(selectedGroups)) {
		return estimates.map(({ row }) => row);
	}
	return selectedGroups.flatMap((group) => group.rows);
}

export function loopMessageCompactionGroups<Row extends CompactionMessageRow>(
	rows: readonly CompactionCandidateEstimate<Row>[],
): CompactionGroup<Row>[] {
	const groups: CompactionGroup<Row>[] = [];
	const pending: Row[] = [];
	for (let index = 0; index < rows.length; index += 1) {
		const current = rows[index]!;
		const message = loopMessageStructureFromRow(current.row);
		let groupRows = [current.row];
		let tokens = current.tokens;
		if (message.role === 'assistant' && message.tool_calls?.length) {
			const expectedToolCallIds = new Set(message.tool_calls.map((toolCall) => toolCall.id));
			let scan = index + 1;
			while (scan < rows.length) {
				const next = rows[scan]!;
				const nextMessage = loopMessageStructureFromRow(next.row);
				if (nextMessage.role !== 'tool' || !nextMessage.tool_call_id || !expectedToolCallIds.has(nextMessage.tool_call_id)) {
					break;
				}
				groupRows.push(next.row);
				tokens += next.tokens;
				expectedToolCallIds.delete(nextMessage.tool_call_id);
				scan += 1;
				if (expectedToolCallIds.size === 0) {
					break;
				}
			}
			index = scan - 1;
		}
		if (tokens <= 0) {
			if (groups.length > 0) groups.at(-1)!.rows.push(...groupRows);
			else pending.push(...groupRows);
			continue;
		}
		if (pending.length > 0) {
			groupRows = [...pending, ...groupRows];
			pending.length = 0;
		}
		groups.push({ rows: groupRows, tokens, isSummary: current.row.origin === 'compaction' || current.row.origin === 'legacy_migration' });
	}
	return groups;
}

/** Protocol readers use stored roles and call IDs. They do not read rendered content. */
export function loopMessageStructureFromRow(row: CompactionMessageRow): ChatMessage {
	return JSON.parse(row.message_json) as ChatMessage;
}
