import { describe, expect, it } from 'vitest';
import type { LoopMessageRow } from '../types';
import { planCompactionRestoration, prepareCompactionResults } from './compaction-restoration';

function read(seq: number, content: { commentRef: string; body?: string }[], context = ''): LoopMessageRow {
	return {
		seq, position: seq, run_id: 'read', role: 'tool', origin: 'tool_result', status: 'complete',
		display_tool_name: 'read_comment_by_id', token_estimate: 0, stream_seq: null, compacted_by: null, deleted_at: null,
		created_at: '2026-10-02T00:00:00Z',
		message_json: JSON.stringify({ role: 'tool', tool_call_id: String(seq), content: JSON.stringify({ content, context }) }),
	};
}

describe('compaction restoration planning', () => {
	it('rechecks dependencies of each retained source and rolls tentative restorations back', async () => {
		const large = 'x' + '\u0001'.repeat(7999);
		const tight = 'y'.repeat(355_000);
		const first = read(1, [{ commentRef: 'c/cmt_first', body: large }]);
		const second = read(2, [{ commentRef: 'c/cmt_first' }, { commentRef: 'c/cmt_second', body: large }], 'y'.repeat(300_000));
		const third = read(3, [{ commentRef: 'c/cmt_second' }], tight);
		const smallSource = read(4, [{ commentRef: 'c/cmt_small', body: 'Reusable text.' }]);
		const smallRef = read(5, [{ commentRef: 'c/cmt_small' }]);
		const prepared = await prepareCompactionResults([first, second, third, smallSource, smallRef], 'Incomplete');
		const plan = planCompactionRestoration([[first], [second], [smallSource]], prepared);
		expect(plan.rows.map(row => row.seq)).toEqual([smallSource.seq]);
		expect(plan.retainedSourceSeqs).toEqual([second.seq, first.seq]);
		expect(plan.repairs.map(repair => repair.row.seq)).toEqual([1, 2, 3, 5]);
		const changed = plan.repairs.flatMap(repair => {
			if (repair.kind !== 'legacy') throw new Error('Expected legacy JSON.');
			const content = repair.projection.updatedContent();
			return content === undefined ? [] : [JSON.parse(content)];
		});
		expect(changed).toEqual([{ content: [{ commentRef: 'c/cmt_small', body: 'Reusable text.' }], context: '' }]);
	});
});
