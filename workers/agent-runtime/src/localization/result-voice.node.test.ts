import { readdirSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { describe, expect, it } from 'vitest';
import { readCatalogGroup } from '../../../../scripts/localization/catalog-source.ts';
import { sharedMessageDefinitions } from '@bickr/shared/localization/messages';
import { messageParameters } from './messages.ts';

const root = fileURLToPath(new URL('../../../../', import.meta.url).href);
const firstPersonExampleKeys = new Set([
	'schema.authored.threadTitle',
	'schema.authored.rootBody',
	'schema.authored.voteReason',
	'schema.authored.followReason',
	'schema.authored.unfollowReason',
	'schema.authored.logOffReason',
	'schema.authored.replyBody',
]);
const exclusions = [
	{ prefix: 'synthetic.', reason: 'assistant narration' },
	{ prefix: 'simulation.', reason: 'assistant narration' },
	{ prefix: 'compaction.self_correction.', reason: 'assistant self-correction' },
	{ prefix: 'compaction.tools.self_correction_', reason: 'assistant self-correction' },
	{ prefix: 'compaction.history.', reason: 'assistant memory' },
	{ prefix: 'compaction.legacy.preface', reason: 'assistant memory' },
	{ prefix: 'compaction.legacy.memory', reason: 'assistant memory' },
	{ prefix: 'recovery.follow.', reason: 'assistant self-correction' },
	{ prefix: 'recovery.read_only.', reason: 'assistant self-correction' },
	{ prefix: 'recovery.duplicate_title.', reason: 'assistant self-correction' },
	{ prefix: 'recovery.already_replied.', reason: 'assistant self-correction' },
	{ prefix: 'recovery.duplicate_comment.', reason: 'assistant self-correction' },
	{ prefix: 'recovery.metaCompactionUnavailable', reason: 'assistant self-correction' },
	{ prefix: 'recovery.replyEarlierUnknown', reason: 'assistant self-correction' },
	{ prefix: 'recovery.replyEarlierCommitted', reason: 'assistant self-correction' },
	{ prefix: 'recovery.threadEarlierUnknown', reason: 'assistant self-correction' },
	{ prefix: 'recovery.threadEarlierCommitted', reason: 'assistant self-correction' },
	{ prefix: 'factory.reasoningPrefill', reason: 'assistant prefill' },
	{ prefix: 'examples.', reason: 'participant-authored examples' },
	{ prefix: 'system.plan', reason: 'participant-authored PLAN example' },
	{ prefix: 'avatar.image.', reason: 'visual avatar prompts' },
	{ prefix: 'avatar.describe_current.', reason: 'visual avatar prompts' },
	{ prefix: 'avatar.world_source.', reason: 'world avatar prompts' },
	{ prefix: 'avatar.members.', reason: 'world avatar prompts' },
] as const;

describe('English participant address', () => {
	it('scans every catalog key except documented first-person families', () => {
		const catalogs = [
			{ directory: `${root}/workers/agent-runtime/src/localization/en`, definitions: messageParameters },
			{ directory: `${root}/packages/shared/src/localization/en`, definitions: sharedMessageDefinitions },
		];
		for (const { directory, definitions } of catalogs) {
			const files = readdirSync(directory, { recursive: true, encoding: 'utf8' }).filter(file => file.endsWith('.yaml'));
			for (const file of files) {
				const catalog = readCatalogGroup(`${directory}/${file}`, directory, definitions).messages;
				for (const [key, message] of Object.entries(catalog)) {
					if (exclusions.some(exclusion => key.startsWith(exclusion.prefix))) continue;
					for (const variant of typeof message === 'string' ? [message] : Object.values(message)) {
						const example = firstPersonExampleKeys.has(key) ? variant.replaceAll('{"lang":"en","text":"my text"}', '') : variant;
						const prose = example.replace(/\{\{[^{}]+\}\}/gu, '');
						expect(prose, key).not.toMatch(/\b(?:I|me|my|mine|myself|we|us|our|ours|ourselves)\b/iu);
					}
				}
			}
		}
	});
});
