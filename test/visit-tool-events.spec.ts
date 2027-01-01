import { expect, it } from 'vitest';
import type { ThreadDocument } from '@bickr/shared/model';
import { kvKeys, testEnv } from './helpers/index-harness';
import { recordVisit, visitFixture } from './helpers/visit-recorder';

it('records ten votes on a large thread in one small inline event', async () => {
	const fixture = await visitFixture('audit', 10);
	const key = kvKeys.thread(fixture.thread.id);
	const thread = (await testEnv.BICKR_KV.get<ThreadDocument>(key, 'json'))!;
	// The ten real targets are indexed. Pad only the unrelated part of the
	// thread so that two copies per vote would exceed a SQLite row.
	const sample = thread.comments[1]!;
	while (thread.comments.length < 551) {
		thread.comments.push({
			...sample, id: 'cmt_' + crypto.randomUUID(),
			body: { ...sample.body, text: 'Unrelated comment. '.repeat(30) },
		});
	}
	thread.commentCount = thread.comments.length;
	await testEnv.BICKR_KV.put(key, JSON.stringify(thread));

	const votes = fixture.comments.map(({ id }) => ({ commentId: id, value: 1 }));
	const sizes: number[] = [];
	const { outcome } = await recordVisit(fixture.participant.id, [
		[{ id: 'ten', name: 'vote', args: { votes, reason: 'Good point.' } }],
	], {
		forumResponse: async (request, response) => {
			if (new URL(request.url).pathname.endsWith('/votes')) sizes.push((await response.clone().arrayBuffer()).byteLength);
			return response;
		},
	});

	expect(sizes).toHaveLength(10);
	expect(Math.min(...sizes)).toBeGreaterThan(420_000);
	expect(outcome.run.status).toBe('completed');
	const results = outcome.events.filter(event => event.type === 'tool_result');
	expect(results.map(event => event.payload.name)).toEqual(['vote', 'log_off']);
	expect(results[0]!.payload).toEqual({
		name: 'vote', result: { kind: 'votes', votes }, displayContext: { worldHandle: expect.any(String) },
	});
}, 30_000);
