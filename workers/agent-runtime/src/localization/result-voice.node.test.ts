import { readdirSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { describe, expect, it } from 'vitest';
import { readCatalogGroup } from '../../../../scripts/localization/catalog-source.ts';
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

function reachesToolResult(key: string): boolean {
	return key.startsWith('result.') || key.startsWith('tool.') || key.startsWith('issue.')
		|| key.startsWith('read.') || key.startsWith('notifications.check.')
		|| key.startsWith('recovery.guidance.') || key.startsWith('recovery.unknown.') || key.startsWith('recovery.batch.')
		|| ['recovery.preparationFailure', 'recovery.notDispatched', 'recovery.interrupted', 'recovery.genericError'].includes(key);
}

function reachesToolDefinition(key: string): boolean {
	return key.startsWith('tools.') || (key.startsWith('schema.') && !key.startsWith('schema.compaction.'));
}

describe('English participant address', () => {
	it('uses no first-person pronouns in tool results or tool definitions', () => {
		const directory = `${root}/workers/agent-runtime/src/localization/en`;
		const files = readdirSync(directory, { recursive: true, encoding: 'utf8' }).filter(file => file.endsWith('.yaml'));
		for (const file of files) {
			const catalog = readCatalogGroup(`${directory}/${file}`, directory, messageParameters).messages;
			for (const [key, message] of Object.entries(catalog)) {
				if (!reachesToolResult(key) && !reachesToolDefinition(key)) continue;
				for (const variant of typeof message === 'string' ? [message] : Object.values(message)) {
					const example = firstPersonExampleKeys.has(key) ? variant.replaceAll('{"lang":"en","text":"my text"}', '') : variant;
					const prose = example.replace(/\{\{[^{}]+\}\}/gu, '');
					expect(prose, key).not.toMatch(/\b(?:I|me|my|mine|myself|we|us|our|ours|ourselves)\b/iu);
				}
			}
		}
	});
});
