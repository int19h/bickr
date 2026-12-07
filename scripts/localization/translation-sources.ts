import { createHash } from 'node:crypto';
import { existsSync, readFileSync, readdirSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { pathToFileURL } from 'node:url';
import { parseArgs } from 'node:util';
import ts from 'typescript';
import { supportedUiLocales } from '../../apps/web/src/components/ui-locales.ts';
import { instructionLocales } from '../../packages/shared/src/instruction-language.ts';
import { sharedMessageDefinitions } from '../../packages/shared/src/localization/messages.ts';
import { messageParameters } from '../../workers/agent-runtime/src/localization/messages.ts';
import { readLanguage } from '../generate-localization.ts';
import { catalogRoots, repository } from './paths.ts';

export const translationSourceDirectory = 'docs/prompt-localization/translation-sources';
export const webCatalogDirectory = 'apps/web/src/components/locales';

type Stamp = readonly [english: string, translation: string];
type CatalogDigests = Map<string, string>;
type Catalogs = Map<string, CatalogDigests>;

function digest(value: unknown): string {
	return createHash('sha256').update(JSON.stringify(value)).digest('hex');
}

function webCatalogObject(source: ts.SourceFile): ts.ObjectLiteralExpression {
	const statements = source.statements.filter(statement =>
		!(ts.isImportDeclaration(statement) && statement.importClause?.isTypeOnly));
	const exported = statements.at(-1);
	const invalid = () => new Error(`${source.fileName}: Export a literal UI catalog, directly or through one local const.`);
	if (!exported || !ts.isExportAssignment(exported) || exported.isExportEquals) throw invalid();

	let expression = exported.expression;
	if (ts.isIdentifier(expression) && statements.length === 2) {
		const declaration = statements[0]!;
		if (!ts.isVariableStatement(declaration) || !(declaration.declarationList.flags & ts.NodeFlags.Const)
			|| declaration.declarationList.declarations.length !== 1) throw invalid();
		const binding = declaration.declarationList.declarations[0]!;
		if (!ts.isIdentifier(binding.name) || binding.name.text !== expression.text || !binding.initializer) throw invalid();
		expression = binding.initializer;
	} else if (statements.length !== 1) {
		throw invalid();
	}
	while (ts.isSatisfiesExpression(expression) || ts.isAsExpression(expression) || ts.isParenthesizedExpression(expression)) {
		expression = expression.expression;
	}
	if (!ts.isObjectLiteralExpression(expression)) throw invalid();
	return expression;
}

function readWebCatalog(source: ts.SourceFile): CatalogDigests {
	const file = source.fileName;
	const messages: CatalogDigests = new Map();
	function visit(value: ts.Expression, key: string): void {
		if (ts.isStringLiteralLike(value)) {
			if (messages.has(key)) throw new Error(`${file}: Duplicate UI unit ${key}.`);
			messages.set(key, digest(value.text));
			return;
		}
		if (!ts.isObjectLiteralExpression(value)) {
			throw new Error(`${file}: Expected literal UI text or a group at ${key}.`);
		}
		const names = new Set<string>();
		for (const property of value.properties) {
			if (!ts.isPropertyAssignment(property)
				|| !(ts.isIdentifier(property.name) || ts.isStringLiteral(property.name))) {
				throw new Error(`${file}: Expected a named UI property at ${key}.`);
			}
			const name = property.name.text;
			const childKey = `${key}${key === 'web/' ? '' : '.'}${name}`;
			if (name === '__proto__') throw new Error(`${file}: Invalid UI property ${childKey}.`);
			if (names.has(name)) throw new Error(`${file}: Duplicate UI property ${childKey}.`);
			names.add(name);
			visit(property.initializer, childKey);
		}
	}
	visit(webCatalogObject(source), 'web/');
	return messages;
}

function readWebCatalogs(root: string): Catalogs {
	const files = supportedUiLocales.map(locale => [locale, resolve(root, webCatalogDirectory, `${locale}.ts`)] as const);
	// Parse the requested root as data. Loading locale modules would run their code.
	const program = ts.createProgram({
		rootNames: files.filter(([, file]) => existsSync(file)).map(([, file]) => file),
		options: { noResolve: true, noLib: true, types: [] },
	});
	return new Map(files.map(([locale, file]) => {
		const source = program.getSourceFile(file);
		if (!source) {
			if (locale === 'en' || existsSync(file)) throw new Error(`${file}: Cannot read the UI catalog.`);
			return [locale, new Map()] as const;
		}
		const diagnostic = program.getSyntacticDiagnostics(source)[0];
		if (diagnostic) throw new Error(`${file}: ${ts.flattenDiagnosticMessageText(diagnostic.messageText, '\n')}`);
		return [locale, readWebCatalog(source)] as const;
	}));
}

export async function collectTranslationStamps(root: string): Promise<Map<string, Map<string, Stamp | undefined>>> {
	const readInstructionCatalogs = (directory: string, prefix: string, definitions: Parameters<typeof readLanguage>[1]): Catalogs =>
		new Map(instructionLocales.map(locale => [locale, new Map(
			Object.entries(readLanguage(join(root, directory, locale), definitions))
				.map(([key, value]) => [`${prefix}/${key}`, digest(value)]),
		)]));
	const families = [
		readInstructionCatalogs(catalogRoots[0], 'shared', sharedMessageDefinitions),
		readInstructionCatalogs(catalogRoots[1], 'agent', messageParameters),
		readWebCatalogs(root),
	];

	const expected = new Map<string, Map<string, Stamp | undefined>>();
	for (const family of families) {
		const english = family.get('en');
		if (!english) throw new Error('A localization catalog has no English source.');
		for (const [locale, translation] of family) {
			if (locale === 'en') continue;
			const stamps = expected.get(locale) ?? new Map();
			expected.set(locale, stamps);
			for (const [key, source] of english) {
				const target = translation.get(key);
				stamps.set(key, target === undefined ? undefined : [source, target]);
			}
			for (const key of translation.keys()) {
				if (!english.has(key)) throw new Error(`${key}: ${locale} has no corresponding English source.`);
			}
		}
	}
	return expected;
}

function readStamps(file: string): Record<string, unknown> {
	if (!existsSync(file)) return {};
	const data: unknown = JSON.parse(readFileSync(file, 'utf8'));
	if (data === null || typeof data !== 'object' || Array.isArray(data)) {
		throw new Error(`${file}: Expected a map of units to translation fingerprints.`);
	}
	return data as Record<string, unknown>;
}

export async function checkTranslationSources(root = repository): Promise<void> {
	const expected = await collectTranslationStamps(root);
	const directory = join(root, translationSourceDirectory);
	const stale = new Map<string, string[]>();
	const obsolete: string[] = [];
	for (const [locale, units] of expected) {
		const recorded = readStamps(join(directory, `${locale}.json`));
		for (const [key, stamp] of units) {
			const entry = Object.hasOwn(recorded, key) ? recorded[key] : undefined;
			if (stamp && Array.isArray(entry) && entry.length === 2 && entry[0] === stamp[0] && entry[1] === stamp[1]) continue;
			const locales = stale.get(key) ?? [];
			locales.push(locale);
			stale.set(key, locales);
		}
		for (const key of Object.keys(recorded)) {
			if (!units.has(key)) obsolete.push(`${key}: remove the obsolete record for ${locale}.`);
		}
	}
	if (existsSync(directory)) {
		for (const file of readdirSync(directory).filter(file => file.endsWith('.json'))) {
			if (!expected.has(file.slice(0, -5))) obsolete.push(`${file}: remove the obsolete locale record.`);
		}
	}
	const diagnostics = [...stale].sort(([a], [b]) => a.localeCompare(b))
		.map(([key, locales]) => `${key}: stale or missing translation source record for ${locales.sort().join(', ')}.`);
	diagnostics.push(...obsolete);
	if (stale.size) {
		diagnostics.push('', 'Compare each listed translation with the current English. Update the translation where needed, then update its source record. See the “Translation source records” section of docs/prompt-localization.md. Run npm run localization:check again.');
	}
	if (diagnostics.length) {
		throw new Error(diagnostics.join('\n'));
	}
}

async function printStamps(locale: string, units: string[]): Promise<void> {
	const stamps = (await collectTranslationStamps(repository)).get(locale);
	if (!stamps) throw new Error(`Unknown translation locale: ${locale}.`);
	for (const key of units) {
		const stamp = stamps.get(key);
		if (!stamp) throw new Error(`${key}: no English and translated text pair for ${locale}.`);
		console.log(`${JSON.stringify(key)}: ${JSON.stringify(stamp)}`);
	}
}

if (process.argv[1] && import.meta.url === pathToFileURL(resolve(process.argv[1])).href) {
	const { values } = parseArgs({
		options: { locale: { type: 'string' }, unit: { type: 'string', multiple: true } },
	});
	try {
		if (values.locale !== undefined && values.unit?.length) {
			await printStamps(values.locale, values.unit);
		} else if (values.locale === undefined && values.unit === undefined) {
			await checkTranslationSources();
			console.log('Translation source records match all catalog text.');
		} else {
			throw new Error('To print fingerprints, supply --locale and at least one --unit.');
		}
	} catch (error) {
		process.stderr.write(`${error instanceof Error ? error.message : String(error)}\n`);
		process.exitCode = 1;
	}
}
