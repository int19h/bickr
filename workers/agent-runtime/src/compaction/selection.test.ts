import { describe, expect, it } from 'vitest';
import type { BotLoopMessageOrigin } from '@bickr/shared/model';
import { compactionRowSelectionForEstimatedBudget, extendedCompactionRows, reducedCompactionRowsAfterOutputLimit, type CompactionMessageRow } from './selection';

type Row = CompactionMessageRow & { name: string };

function estimate(name: string, tokens: number, origin: BotLoopMessageOrigin = 'provider_response') {
	const row: Row = {
		name, origin, message_json: JSON.stringify({ role: 'assistant', content: name }),
	};
	return { row, contextTokens: tokens };
}
const summary = (tokens: number, name = 'summary') => estimate(name, tokens, 'compaction');
const names = (rows: Row[]) => rows.map(row => row.name);

describe('compaction selection after an existing summary', () => {
	it('takes an oversized group with the summary', () => {
		const selection = compactionRowSelectionForEstimatedBudget([summary(1_400), estimate('page', 50_000), estimate('later', 100)], 20_000);
		expect(names(selection.rows)).toEqual(['summary', 'page']);
		expect(selection.overBudgetFallback).toBe(true);
	});

	it('takes a group that crosses only the target share with the summary', () => {
		const selection = compactionRowSelectionForEstimatedBudget([summary(1_400), estimate('page', 15_000), estimate('later', 100)], 20_000);
		expect(names(selection.rows)).toEqual(['summary', 'page']);
		expect(selection.overBudgetFallback).toBe(false);
	});

	it('takes the next group when the output budget rejects it', () => {
		const selection = compactionRowSelectionForEstimatedBudget([summary(1_400), estimate('page', 2_000)], 20_000, { canIncludeRows: rows => rows.length < 2 });
		expect(names(selection.rows)).toEqual(['summary', 'page']);
		expect(selection.overBudgetFallback).toBe(true);
	});

	it('takes history after several summaries', () => {
		const selection = compactionRowSelectionForEstimatedBudget([summary(1_400, 'first'), summary(1_400, 'second'), estimate('page', 50_000)], 20_000);
		expect(names(selection.rows)).toEqual(['first', 'second', 'page']);
	});

	it('stops before an oversized group when smaller history can go first', () => {
		const selection = compactionRowSelectionForEstimatedBudget([summary(1_400), estimate('reply', 100), estimate('page', 50_000)], 20_000);
		expect(names(selection.rows)).toEqual(['summary', 'reply']);
		expect(selection.overBudgetFallback).toBe(false);
	});

	it.each([
		['reaches 70% of the budget', 14_000], ['exceeds 70% of the budget', 16_000], ['exceeds the budget', 30_000],
	])('takes later history when the summary itself %s', (_case, tokens) => {
		const selection = compactionRowSelectionForEstimatedBudget([summary(tokens), estimate('reply', 100), estimate('page', 50_000)], 20_000);
		expect(names(selection.rows)).toEqual(['summary', 'reply']);
		expect(selection.overBudgetFallback).toBe(tokens > 20_000);
	});

	it('takes later history when a run of summaries exceeds 70% of the budget', () => {
		const selection = compactionRowSelectionForEstimatedBudget([summary(8_000, 'first'), summary(8_000, 'second'), summary(1_000, 'third'), estimate('reply', 100), estimate('page', 50_000)], 20_000);
		expect(names(selection.rows)).toEqual(['first', 'second', 'third', 'reply']);
		expect(selection.overBudgetFallback).toBe(false);
	});

	it('fills half of the room that the summary leaves', () => {
		const replies = Array.from({ length: 10 }, (_, index) => estimate(`reply ${index}`, 1_000));
		const selection = compactionRowSelectionForEstimatedBudget([summary(15_000), ...replies], 20_000);
		expect(names(selection.rows)).toEqual(['summary', 'reply 0', 'reply 1']);
		expect(selection.overBudgetFallback).toBe(false);
	});

	it('does not reach further into recent rows after a short summary', () => {
		const selection = compactionRowSelectionForEstimatedBudget([summary(1_400), estimate('old', 10_000), estimate('last visit', 2_700), estimate('new visit', 100)], 20_000);
		expect(names(selection.rows)).toEqual(['summary', 'old']);
	});

	it('merges only the summaries that fit when nothing follows them', () => {
		const selection = compactionRowSelectionForEstimatedBudget([summary(8_000, 'first'), summary(8_000, 'second'), summary(8_000, 'third')], 20_000);
		expect(names(selection.rows)).toEqual(['first', 'second']);
	});

	it('still selects a summary that has no later history', () => {
		expect(names(compactionRowSelectionForEstimatedBudget([summary(1_400)], 20_000).rows)).toEqual(['summary']);
	});
});

describe('extension of an over-budget compaction', () => {
	const rows = [summary(1_400), estimate('page', 50_000), estimate('small', 4_000), estimate('second page', 50_000), estimate('visit', 100)];
	const selected = rows.slice(0, 2).map(({ row }) => row);
	const extend = (excess: number, fits = (_rows: readonly Row[]) => true) => names(extendedCompactionRows(rows, selected, excess, fits));

	it('adds nothing when the selection retires enough', () => {
		expect(extend(0)).toEqual(['summary', 'page']);
		expect(extend(51_400)).toEqual(['summary', 'page']);
	});

	it('stops at the group that retires enough', () => {
		expect(extend(51_401)).toEqual(['summary', 'page', 'small']);
		expect(extend(100_000)).toEqual(['summary', 'page', 'small', 'second page']);
	});

	it('stops before the request does not fit and never drops the selection', () => {
		expect(extend(100_000, next => next.length <= 3)).toEqual(['summary', 'page', 'small']);
		expect(extend(100_000, () => false)).toEqual(['summary', 'page']);
	});
});

describe('compaction reduction after an output limit', () => {
	it('does not reduce the request to the summary', () => {
		const rows = [summary(4_000), estimate('page', 10_000)];
		expect(names(reducedCompactionRowsAfterOutputLimit(rows))).toEqual(['summary', 'page']);
		const longer = [...rows, estimate('later', 6_000)];
		expect(names(reducedCompactionRowsAfterOutputLimit(longer))).toEqual(['summary', 'page']);
		const largeSummaries = [summary(9_000, 'first'), summary(9_000, 'second'), estimate('reply', 100), estimate('later', 100)];
		expect(names(reducedCompactionRowsAfterOutputLimit(largeSummaries))).toEqual(['first', 'second', 'reply']);
	});

	it('still halves history without a summary', () => {
		const rows = [estimate('one', 4_000), estimate('two', 4_000), estimate('three', 4_000), estimate('four', 4_000)];
		expect(names(reducedCompactionRowsAfterOutputLimit(rows))).toEqual(['one', 'two']);
	});
});
