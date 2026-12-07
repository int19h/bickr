import { cpSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { afterEach, expect, it } from 'vitest';
import { catalogRoots, repository } from './paths.ts';
import { checkTranslationSources, translationSourceDirectory, webCatalogDirectory } from './translation-sources.ts';

const fixtures = [];
function fixture() {
	const parent = join(repository, '.wrangler/localization-tests');
	mkdirSync(parent, { recursive: true });
	const root = mkdtempSync(join(parent, 'translation-sources-'));
	fixtures.push(root);
	for (const directory of [...catalogRoots, webCatalogDirectory, translationSourceDirectory]) {
		cpSync(join(repository, directory), join(root, directory), { recursive: true });
	}
	return root;
}

function replaceText(root, file, original, changed) {
	const path = join(root, file);
	const text = readFileSync(path, 'utf8');
	expect(text.split(original)).toHaveLength(2);
	writeFileSync(path, text.replace(original, changed));
}

afterEach(() => {
	for (const root of fixtures.splice(0)) rmSync(root, { recursive: true, force: true });
});

it('matches source records in all three catalog systems', async () => {
	await expect(checkTranslationSources()).resolves.toBeUndefined();
});

it.each([
	['pending agent message', 'workers/agent-runtime/src/localization/en/results.yaml',
		'More posts may match.', 'Other posts may match.', 'agent/result.search.continue', 'ar, be, da, de, eo, fr, ga, hi, id, it, ja, ko, pt, ru, tr, uk, vi, zh'],
	['blank line in the pending system prompt', 'workers/agent-runtime/src/localization/en/system/main.md',
		'\n\nThe persona should reason in first person in-character about the motivation to reply',
		'\nThe persona should reason in first person in-character about the motivation to reply',
		'agent/system.main', 'ar, be, da, de, eo, fr, ga, hi, id, it, ja, ko, pt, ru, tr, uk, vi, zh'],
	['English shared message', 'packages/shared/src/localization/en/factory.yaml',
		'Translate to English.', 'Translate this to English.', 'shared/factory.translationPrompt', 'ar, be, da, de, eo, fr, ga, hi, id, it, ja, ko, pt, ru, tr, uk, vi, zh'],
	['English web UI label', 'apps/web/src/components/locales/en.ts',
		'You can always find the Discord link in the sidebar.', 'Find the Discord link in the sidebar.',
		'web/discordInvite.note', 'eo, es, ja, ru, uk, zh-Hans'],
])('rejects an edit to the %s even if English is the only changed file', async (_name, file, original, changed, key, locales) => {
	const root = fixture();
	if (key.startsWith('agent/')) {
		const inventoryDirectory = join(root, 'docs/prompt-localization/inventory');
		mkdirSync(inventoryDirectory);
		writeFileSync(join(inventoryDirectory, 'index.json'), JSON.stringify({ pendingTranslationKeys: [key.slice('agent/'.length)] }));
	}
	replaceText(root, file, original, changed);
	await expect(checkTranslationSources(root)).rejects.toMatchObject({ message: [
		`${key}: stale or missing translation source record for ${locales}.`,
		'',
		'Compare each listed translation with the current English. Update the translation where needed, then update its source record. See the “Translation source records” section of docs/prompt-localization.md. Run npm run localization:check again.',
	].join('\n') });
});

it('requires a current record for each locale and binds it to the translated text', async () => {
	const root = fixture();
	const stampPath = join(root, translationSourceDirectory, 'eo.json');
	const stamps = JSON.parse(readFileSync(stampPath, 'utf8'));
	delete stamps['web/discordInvite.note'];
	writeFileSync(stampPath, JSON.stringify(stamps));
	replaceText(root, 'apps/web/src/components/locales/es.ts',
		'Siempre puedes encontrar el enlace a Discord en la barra lateral.', 'El enlace a Discord está en la barra lateral.');
	await expect(checkTranslationSources(root)).rejects.toThrow(
		'web/discordInvite.note: stale or missing translation source record for eo, es.',
	);
});

it('checks a supported web locale even when its catalog file is missing', async () => {
	const root = fixture();
	rmSync(join(root, webCatalogDirectory, 'es.ts'));
	rmSync(join(root, translationSourceDirectory, 'es.json'));
	await expect(checkTranslationSources(root)).rejects.toThrow(
		'web/discordInvite.note: stale or missing translation source record for es.',
	);
});

it('hashes the decoded UI text from the requested root', async () => {
	const root = fixture();
	replaceText(root, join(webCatalogDirectory, 'en.ts'),
		'You can always find the Discord link in the sidebar.',
		'You can \\u0061lways find the Discord link in the sidebar.');
	await expect(checkTranslationSources(root)).resolves.toBeUndefined();
});

it('rejects executable statements in a web catalog without running them', async () => {
	const root = fixture();
	replaceText(root, join(webCatalogDirectory, 'es.ts'),
		'export default uiText;', 'throw new Error("Locale code ran.");\nexport default uiText;');
	await expect(checkTranslationSources(root)).rejects.toThrow(
		'es.ts: Export a literal UI catalog, directly or through one local const.',
	);
});
