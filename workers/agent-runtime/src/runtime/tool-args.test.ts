import { describe, expect, it } from 'vitest';
import type { BotInferenceSubmissionToolCall, LanguageTag } from '@bickr/shared/model';
import { ToolCallArgumentValidationError } from '../errors';
import { botText } from '../localization';
import { bickrFunctionToolArgumentExamples, toolDefinitions } from '../prompt-and-tools';
import {
	localizedToolTextArg,
	listProfilesToolArgs,
	normalizeToolArgs,
	providerToolArgs,
	parseToolArgs,
	randomRangesArgIsCanonical,
	resolveToolArgs,
	toolArgCodecFor,
	type ReferenceToolName,
} from './tool-args';

const enLang = 'en' as LanguageTag;

describe('list_profiles arguments', () => {
	it('defaults to handle order in window mode and applies no bounds in either mode', () => {
		expect(listProfilesToolArgs({ mode: 'window' })).toEqual({ mode: 'window', limit: 20, offset: 0, sort: 'handle' });
		expect(listProfilesToolArgs({ mode: 'random' })).toEqual({ mode: 'random', limit: 20 });
	});

	it.each(['minFollowers', 'maxFollowers'])('requires a safe non-negative integer for %s in both modes', argument => {
		for (const mode of ['window', 'random']) {
			for (const invalid of [-1, 1.5, '2', null, true, [], {}, Number.MAX_SAFE_INTEGER + 1, 1e300]) {
				const error = caughtError(() => listProfilesToolArgs({ mode, [argument]: invalid }));
				expect(error).toMatchObject({ code: 'bad_request', issue: { key: 'issue.args.followerBound', parameters: { argument, maximum: Number.MAX_SAFE_INTEGER } } });
			}
			expect(listProfilesToolArgs({ mode, [argument]: Number.MAX_SAFE_INTEGER })).toMatchObject({ [argument]: Number.MAX_SAFE_INTEGER });
		}
	});

	it.each(['handle', 'followers-ascending'])('rejects unsafe offsets for sort %s', sort => {
		for (const offset of [Number.MAX_SAFE_INTEGER + 1, 1e20, '9007199254740992']) {
			expect(caughtError(() => listProfilesToolArgs({ mode: 'window', sort, offset }))).toMatchObject({
				code: 'bad_request', issue: { key: 'issue.args.integerTooLarge', parameters: { argument: 'offset', maximum: Number.MAX_SAFE_INTEGER } },
			});
		}
		expect(listProfilesToolArgs({ mode: 'window', sort, offset: Number.MAX_SAFE_INTEGER })).toMatchObject({ offset: Number.MAX_SAFE_INTEGER });
		expect(caughtError(() => listProfilesToolArgs({ mode: 'window', sort, offset: -1 }))).toMatchObject({ issue: { key: 'issue.args.nonnegativeInteger' } });
	});

	it('accepts equal bounds in both modes and refuses an inverted range', () => {
		for (const mode of ['random', 'window']) {
			expect(listProfilesToolArgs({ mode, minFollowers: 0, maxFollowers: 0 })).toMatchObject({ minFollowers: 0, maxFollowers: 0 });
			expect(caughtError(() => listProfilesToolArgs({ mode, minFollowers: 3, maxFollowers: 2 })))
				.toMatchObject({ code: 'bad_request', issue: { key: 'issue.args.profilesFollowerRange' } });
		}
	});

	it.each(['handle', 'followers-ascending', 'followers-descending'])('accepts %s only in window mode', sort => {
		expect(listProfilesToolArgs({ mode: 'window', sort })).toMatchObject({ sort });
		expect(caughtError(() => listProfilesToolArgs({ mode: 'random', sort })))
			.toMatchObject({ code: 'bad_request', issue: { key: 'issue.args.profilesRandomSort' } });
	});

	it('refuses an unknown sort', () => {
		expect(caughtError(() => listProfilesToolArgs({ mode: 'window', sort: 'followed' })))
			.toMatchObject({ code: 'bad_request', issue: { key: 'issue.args.profilesSort' } });
	});

	it('keeps only public filter and paging arguments through normalization', () => {
		const args = { mode: 'window', sort: 'followers-ascending', minFollowers: 0, maxFollowers: 3, offset: 2, limit: 5 };
		expect(providerToolArgs('list_profiles', normalizeToolArgs('list_profiles', { ...args, internal: 'private' }))).toEqual(args);
	});
});

describe('tool argument validation', () => {
	it('reports malformed tool-call JSON with the parser message', () => {
		const malformed = rawToolCall('call_bad_json', 'vote', '{"reason":');

		expect(() => parseToolArgs(malformed)).toThrow(/The tool call is invalid. The arguments for vote are not valid JSON\./);
	});

	it('reports non-object tool-call JSON as a malformed tool call', () => {
		const malformed = rawToolCall('call_string_json', 'vote', '"not an object"');

		expect(() => parseToolArgs(malformed)).toThrow('The tool call is invalid. The arguments for vote must be a JSON object. You supplied a string. Put the arguments inside {}.');
	});

	it('quotes the JSON member that was sent and the member to send instead', () => {
		expect(() => localizedToolTextArg('foo', { key: 'reason' }, enLang)).toThrow(
			'The tool call is invalid. You sent `"reason":"foo"`. `reason` must be a JSON object, not a string. Send `"reason":{"lang":"en","text":"foo"}` instead.',
		);
	});

	it('names the nested path but quotes only the JSON member key', () => {
		const ja = 'ja' as LanguageTag;

		expect(() => localizedToolTextArg('将軍家', { key: 'reason', parent: 'targets[0]' }, ja)).toThrow(
			'The tool call is invalid. You sent `"reason":"将軍家"`. `targets[0].reason` must be a JSON object, not a string. Send `"reason":{"lang":"ja","text":"将軍家"}` instead.',
		);
	});

	it('suggests the unquoted object when the string encodes a localized text object', () => {
		const sent = JSON.stringify({ lang: 'ja', text: '地図の話を伺いました。' });

		expect(() => localizedToolTextArg(sent, { key: 'body' }, enLang)).toThrow(
			'The tool call is invalid. You sent `"body":"{\\"lang\\":\\"ja\\",\\"text\\":\\"地図の話を伺いました。\\"}"`. `body` must be a JSON object, not a string. Send `"body":{"lang":"ja","text":"地図の話を伺いました。"}` instead.',
		);
	});

	it('widens the code span fence when the sent text contains backticks', () => {
		expect(() => localizedToolTextArg('use `x`', { key: 'body' }, enLang)).toThrow(
			'You sent ``"body":"use `x`"``. `body` must be a JSON object, not a string. Send ``"body":{"lang":"en","text":"use `x`"}`` instead.',
		);
	});

	it('names the offending localized text property in shape errors', () => {
		expect(() => localizedToolTextArg({ text: 'foo' }, { key: 'reason' }, enLang)).toThrow(
			'reason must be an object with lang and text. Set reason to an object such as {"lang":"ja","text":"将軍家"} or {"lang":"en","text":"my text"}.',
		);
	});

	it.each(['(you)', '(deleted)', '（我）', '（已删除）'])('classifies the pasted %s annotation without widening participant handle grammar', (annotation) => {
		const error = caughtError(() => normalizeToolArgs('view_activity', { username: `u/alice ${annotation}` }));

		expect(error).toBeInstanceOf(ToolCallArgumentValidationError);
		expect(error).toMatchObject({ code: 'self_author_annotation_in_handle', message: expect.stringContaining(`username must contain only a handle. Remove the ${annotation} annotation.`) });
		expect(normalizeToolArgs('view_activity', { username: 'u/alice' })).toEqual({ username: 'alice' });
	});

	it('classifies a deleted-mark annotation on a forum handle', () => {
		const error = caughtError(() => normalizeToolArgs('list_recent_threads', { forumHandle: 'f/general (deleted)' }));

		expect(error).toBeInstanceOf(ToolCallArgumentValidationError);
		expect(error).toMatchObject({ code: 'self_author_annotation_in_handle', message: 'forumHandle must contain only a handle. Remove the (deleted) annotation.' });
		expect(normalizeToolArgs('list_recent_threads', { forumHandle: 'f/general' })).toEqual({ forumHandle: 'general' });
	});

	it.each(['isFollowing', 'isFollowedBy'] as const)('names the supplied query_followers field %s in an annotation error', (argument) => {
		const error = caughtError(() => normalizeToolArgs('query_followers', { [argument]: 'u/alice (you)' }));

		expect(error).toBeInstanceOf(ToolCallArgumentValidationError);
		expect(error).toMatchObject({ code: 'self_author_annotation_in_handle', message: `${argument} must contain only a handle. Remove the (you) annotation.` });
	});

	it.each([
		{ args: { username: 'u/alice (you)', reason: { lang: enLang, text: 'Useful.' } }, argument: 'username' },
		{ args: { targets: [{ handle: 'u/alice (you)', reason: { lang: enLang, text: 'Useful.' } }] }, argument: 'targets[0].handle' },
	])('names the supplied legacy follow field $argument in an annotation error', ({ args, argument }) => {
		const error = caughtError(() => normalizeToolArgs('follow_profile', args));

		expect(error).toBeInstanceOf(ToolCallArgumentValidationError);
		expect(error).toMatchObject({ code: 'self_author_annotation_in_handle', message: `${argument} must contain only a handle. Remove the (you) annotation.` });
	});

	it.each(['follow_profile', 'unfollow_profile'] as const)('requires username when a %s target has no handle alias', (tool) => {
		const error = caughtError(() => normalizeToolArgs(tool, { targets: [{ reason: { lang: enLang, text: 'Useful.' } }] }));

		expect(error).toBeInstanceOf(ToolCallArgumentValidationError);
		expect(error).toMatchObject({ message: 'targets[0].username must be nonempty text. Give targets[0].username as a JSON string.' });
	});

	it.each(['follow_profile', 'unfollow_profile'] as const)('uses handle when a %s target has a null username and a handle', (tool) => {
		const error = caughtError(() => normalizeToolArgs(tool, { targets: [{ username: null, handle: 'u/alice (you)', reason: { lang: enLang, text: 'Useful.' } }] }));

		expect(error).toBeInstanceOf(ToolCallArgumentValidationError);
		expect(error).toMatchObject({ code: 'self_author_annotation_in_handle', message: 'targets[0].handle must contain only a handle. Remove the (you) annotation.' });
	});
});

describe('tool argument reference codecs', () => {
	const cases: Array<{
		name: ReferenceToolName;
		internal: Record<string, unknown>;
		provider: Record<string, unknown>;
	}> = [
		{ name: 'read_thread', internal: { threadId: 'thr_read' }, provider: { threadRef: 't/thr_read' } },
		{ name: 'read_thread_by_id', internal: { threadId: 'thr_read_by_id' }, provider: { threadRef: 't/thr_read_by_id' } },
		{ name: 'read_comment_by_id', internal: { form: 'single', commentIds: ['cmt_read'] }, provider: { commentRef: 'c/cmt_read' } },
		{
			name: 'reply_to_comment',
			internal: { commentId: 'cmt_reply', body: { lang: 'en', text: 'Reply.' } },
			provider: { commentRef: 'c/cmt_reply', body: { lang: 'en', text: 'Reply.' } },
		},
		{
			name: 'make_additional_reply_to_the_same_comment',
			internal: { commentId: 'cmt_reply_more', body: { lang: 'en', text: 'Another reply.' } },
			provider: { commentRef: 'c/cmt_reply_more', body: { lang: 'en', text: 'Another reply.' } },
		},
		{
			name: 'vote',
			internal: { votes: [{ commentId: 'cmt_vote', value: 1 }], reason: { lang: 'en', text: 'Useful.' } },
			provider: { votes: [{ commentRef: 'c/cmt_vote', value: 1 }], reason: { lang: 'en', text: 'Useful.' } },
		},
	];

	it.each(cases)('$name round-trips internal ids and provider refs in both directions', ({ name, internal, provider }) => {
		const codec = toolArgCodecFor(name);

		expect(codec.decode(codec.encode(internal))).toEqual(internal);
		expect(codec.encode(codec.decode(provider))).toEqual(provider);
	});

	it('resolves the legacy reply thread target through the reply codec', async () => {
		await expect(resolveToolArgs('reply_to_comment', { threadId: 'thr_legacy', body: 'Legacy reply.' }, {
			rootCommentIdForThread: async (threadId) => `root_${threadId}`,
		})).resolves.toEqual({ commentId: 'root_thr_legacy', body: 'Legacy reply.' });
	});
});

describe('comment read arguments', () => {
	const name = 'read_comment_by_id';
	const ref = 'c/cmt_read';

	it.each([
		{ input: { commentRef: ref }, form: 'single', output: { commentRef: ref } },
		{ input: { commentRefs: [ref] }, form: 'list', output: { commentRefs: [ref] } },
		{ input: { commentRefs: [ref, ref], includeParentComments: 0 }, form: 'list', output: { commentRefs: [ref], includeParentComments: 0 } },
		{ input: { commentId: 'cmt_read', includeParentComments: 200 }, form: 'single', output: { commentRef: ref, includeParentComments: 200 } },
	])('preserves the submitted form and explicit parent count for $input', ({ input, form, output }) => {
		const args = normalizeToolArgs(name, input);
		expect(args).toEqual({
			form, commentIds: ['cmt_read'],
			...(input.includeParentComments === undefined ? {} : { includeParentComments: input.includeParentComments }),
		});
		expect(providerToolArgs(name, { ...args, futureInternalField: 'private' })).toEqual(output);
		expect(normalizeToolArgs(name, args)).toEqual(args);
	});

	it('keeps the first occurrence of each id', () => {
		expect(normalizeToolArgs(name, { commentRefs: [ref, 'c/cmt_second', ref, 'c/cmt_third', 'c/cmt_second'] }))
			.toEqual({ form: 'list', commentIds: ['cmt_read', 'cmt_second', 'cmt_third'] });
	});

	it.each([
		{}, { commentRef: ref, commentRefs: [ref] }, { commentRef: null }, { commentRef: 1 },
		{ commentRefs: [] }, { commentRefs: null }, { commentRefs: ref }, { commentRefs: [null] },
		{ commentRefs: [ref, 1] }, { commentRefs: Array(11).fill(ref) },
		...[-1, 201, 0.5, '1', null].map(includeParentComments => ({ commentRef: ref, includeParentComments })),
	])('rejects invalid arguments %#', (input) => {
		expect(() => normalizeToolArgs(name, input)).toThrow(ToolCallArgumentValidationError);
	});

	it('allows either ref field in the schema and bounds the array and depth', () => {
		const schema = toolDefinitions(botText('en')).find(tool => tool.function.name === name)?.function.parameters;
		expect(schema).toMatchObject({
			required: [],
			properties: {
				commentRef: { type: 'string' },
				commentRefs: { type: 'array', items: { type: 'string' }, minItems: 1, maxItems: 10 },
				includeParentComments: { type: 'integer', minimum: 0, maximum: 200 },
			},
		});
	});
});

describe('provider tool argument boundary', () => {
	const privateFields = { ownerUserId: 'secret-owner', futureInternalField: { credential: 'secret' } };
	it('preserves every declared tool example while excluding future internal fields', () => {
		for (const [name, example] of Object.entries(bickrFunctionToolArgumentExamples(botText('en')))) {
			expect(providerToolArgs(name, { ...example, ...privateFields }), name).toEqual(example);
		}
	});
	it('allows only declared top-level arguments and fails closed for unknown tools', () => {
		expect(providerToolArgs('read_thread', { threadId: 'thr_public', ...privateFields })).toEqual({ threadRef: 't/thr_public' });
		expect(providerToolArgs('write_note', { id: 'plan', content: 'Remember.', ...privateFields })).toEqual({ id: 'plan', content: 'Remember.' });
		expect(providerToolArgs('future_tool', { id: 'secret', ...privateFields })).toEqual({});
		expect(providerToolArgs('toString', privateFields)).toEqual({});
	});
	it('constructs nested authored text, votes, profile targets, and ranges explicitly', () => {
		const reason = { lang: 'en', text: 'Useful.', ...privateFields };
		expect(providerToolArgs('create_thread', { forumHandle: 'foo', title: reason, body: reason, ...privateFields })).toEqual({ forumHandle: 'foo', title: { lang: 'en', text: 'Useful.' }, body: { lang: 'en', text: 'Useful.' } });
		expect(providerToolArgs('vote', { votes: [{ commentId: 'cmt_public', value: 1, ...privateFields }], reason, ...privateFields })).toEqual({ votes: [{ commentRef: 'c/cmt_public', value: 1 }], reason: { lang: 'en', text: 'Useful.' } });
		expect(providerToolArgs('follow_profile', { targets: [{ username: 'alice', reason, ...privateFields }], ...privateFields })).toEqual({ targets: [{ username: 'alice', reason: { lang: 'en', text: 'Useful.' } }] });
		expect(providerToolArgs('draw_random_integers', { ranges: [{ min: 1, max: 6, ...privateFields }], ...privateFields })).toEqual({ ranges: [{ min: 1, max: 6 }] });
	});
	it('does not copy objects embedded in scalar fields or string arrays', () => {
		expect(providerToolArgs('view_profiles', { usernames: ['alice', privateFields], ...privateFields })).toEqual({ usernames: ['alice'] });
		expect(providerToolArgs('search_profiles', { query: privateFields, limit: 5 })).toEqual({ limit: 5 });
		expect(providerToolArgs('log_off', { reason: { lang: 'en', text: privateFields } })).toEqual({ reason: { lang: 'en' } });
	});
});

describe('random range arguments', () => {
	const malformedRangesJsonMessage =
		'ranges was sent as a string that is not valid JSON. Send a range object like {"min":1,"max":6} or a list of them.';

	it('canonicalizes a single range object into the array form', () => {
		expect(normalizeToolArgs('draw_random_integers', { ranges: { min: 1, max: 6 } })).toEqual({
			ranges: [{ min: 1, max: 6 }],
		});
	});

	it('keeps an array of ranges in order and drops nothing', () => {
		expect(normalizeToolArgs('draw_random_integers', { ranges: [{ min: 1, max: 6 }, { min: 0, max: 1 }] })).toEqual({
			ranges: [{ min: 1, max: 6 }, { min: 0, max: 1 }],
		});
	});

	it('keeps only min and max from a range that carries extra properties', () => {
		expect(normalizeToolArgs('draw_random_integers', { ranges: [{ min: 1, max: 6, label: 'd6' }] })).toEqual({
			ranges: [{ min: 1, max: 6 }],
		});
	});

	it('decodes a JSON-encoded single range object string', () => {
		expect(normalizeToolArgs('draw_random_integers', { ranges: '{"min":1,"max":6}' })).toEqual({
			ranges: [{ min: 1, max: 6 }],
		});
	});

	it('decodes a JSON-encoded array-of-ranges string in order', () => {
		expect(
			normalizeToolArgs('draw_random_integers', { ranges: '[{"min":1,"max":6},{"min":0,"max":1}]' }),
		).toEqual({
			ranges: [{ min: 1, max: 6 }, { min: 0, max: 1 }],
		});
	});

	it('drops extra properties from a decoded range just like a direct one', () => {
		expect(normalizeToolArgs('draw_random_integers', { ranges: '[{"min":1,"max":6,"label":"d6"}]' })).toEqual({
			ranges: [{ min: 1, max: 6 }],
		});
	});

	it('reports a JSON-encoded string as non-canonical so history is rewritten', () => {
		expect(randomRangesArgIsCanonical('[{"min":1,"max":6}]', [{ min: 1, max: 6 }])).toBe(false);
	});

	const canonicalCases: Array<{ label: string; ranges: unknown; canonical: boolean }> = [
		{ label: "an already canonical array", ranges: [{ min: 1, max: 6 }], canonical: true },
		{ label: "a canonical array in another property order", ranges: [{ max: 6, min: 1 }], canonical: true },
		{ label: "a single range object", ranges: { min: 1, max: 6 }, canonical: false },
		{ label: "a range carrying an extra property", ranges: [{ min: 1, max: 6, label: "d6" }], canonical: false },
		{ label: "a range missing from the argument", ranges: [], canonical: false },
	];

	it.each(canonicalCases)("reports $label as canonical=$canonical", ({ ranges, canonical }) => {
		expect(randomRangesArgIsCanonical(ranges, [{ min: 1, max: 6 }])).toBe(canonical);
	});

	const invalid: Array<{ label: string; ranges: unknown; message: string }> = [
		{ label: 'a missing ranges argument', ranges: undefined, message: 'ranges is required. For example, use {"ranges":[{"min":1,"max":6}]}.' },
		{ label: 'an empty array', ranges: [], message: 'ranges must include at least one range. For example, use {"ranges":[{"min":1,"max":6}]}.' },
		{
			label: 'more ranges than the bulk cap',
			ranges: Array.from({ length: 33 }, () => ({ min: 1, max: 6 })),
			message: 'ranges can include at most 32 ranges. Split the ranges across separate calls.',
		},
		{ label: 'max below min', ranges: [{ min: 6, max: 1 }], message: 'ranges[0].max must be greater than or equal to ranges[0].min.' },
		{
			label: 'a numeric string endpoint',
			ranges: [{ min: '1', max: 6 }],
			message: `ranges[0].min must be a whole number between ${-Number.MAX_SAFE_INTEGER} and ${Number.MAX_SAFE_INTEGER}.`,
		},
		{
			label: 'a fractional endpoint',
			ranges: [{ min: 1, max: 6.5 }],
			message: `ranges[0].max must be a whole number between ${-Number.MAX_SAFE_INTEGER} and ${Number.MAX_SAFE_INTEGER}.`,
		},
		{
			label: 'a missing endpoint',
			ranges: [{ min: 1 }],
			message: `ranges[0].max must be a whole number between ${-Number.MAX_SAFE_INTEGER} and ${Number.MAX_SAFE_INTEGER}.`,
		},
		{ label: 'a non-object range', ranges: [7], message: 'ranges[0] must be an object like {"min":1,"max":6}.' },
		{ label: 'a nested array', ranges: [[{ min: 1, max: 6 }]], message: 'ranges[0] must be an object like {"min":1,"max":6}.' },
		{ label: 'a string that is not JSON', ranges: '1-6', message: malformedRangesJsonMessage },
		{ label: 'an empty string', ranges: '', message: malformedRangesJsonMessage },
		{ label: 'a truncated JSON string', ranges: '[{"min":1,"max":6', message: malformedRangesJsonMessage },
		{ label: 'a string that decodes to a number', ranges: '6', message: 'ranges[0] must be an object like {"min":1,"max":6}.' },
		{ label: 'a string that decodes to null', ranges: 'null', message: 'ranges[0] must be an object like {"min":1,"max":6}.' },
		{
			label: 'a string that decodes to another string (no recursive decoding)',
			ranges: '"[{\\"min\\":1,\\"max\\":6}]"',
			message: 'ranges[0] must be an object like {"min":1,"max":6}.',
		},
		{
			label: 'a string that decodes to an array of strings',
			ranges: '["{\\"min\\":1,\\"max\\":6}"]',
			message: 'ranges[0] must be an object like {"min":1,"max":6}.',
		},
		{ label: 'a string that decodes to an empty array', ranges: '[]', message: 'ranges must include at least one range. For example, use {"ranges":[{"min":1,"max":6}]}.' },
		{
			label: 'a string that decodes to a numeric string endpoint',
			ranges: '[{"min":"1","max":6}]',
			message: `ranges[0].min must be a whole number between ${-Number.MAX_SAFE_INTEGER} and ${Number.MAX_SAFE_INTEGER}.`,
		},
		{
			label: 'a string that decodes to max below min',
			ranges: '{"min":6,"max":1}',
			message: 'ranges[0].max must be greater than or equal to ranges[0].min.',
		},
		{
			label: 'a string that decodes to a missing endpoint',
			ranges: '[{"min":1}]',
			message: `ranges[0].max must be a whole number between ${-Number.MAX_SAFE_INTEGER} and ${Number.MAX_SAFE_INTEGER}.`,
		},
	];

	it.each(invalid)('rejects $label with self-correctable guidance', ({ ranges, message }) => {
		const error = caughtError(() =>
			normalizeToolArgs('draw_random_integers', ranges === undefined ? {} : { ranges }),
		);

		expect(error).toBeInstanceOf(ToolCallArgumentValidationError);
		expect((error as ToolCallArgumentValidationError).code).toBe('bad_request');
		expect((error as Error).message).toBe(message);
	});
});

function rawToolCall(id: string, name: string, args: string): BotInferenceSubmissionToolCall {
	return {
		id,
		type: 'function',
		function: {
			name,
			arguments: args,
		},
	};
}

function caughtError(action: () => unknown): unknown {
	try {
		action();
	} catch (error) {
		return error;
	}
	throw new Error('Expected action to throw.');
}
