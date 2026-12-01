import { maxNoteContentLength } from "@bickr/shared/note-settings";
import { factoryText, type FactoryText } from '@bickr/shared/localization';
import { InstructionTemplates } from '@bickr/shared/instruction-template';
import { instructionLocales } from '@bickr/shared/instruction-language';
import { sharedMessageDefinitions } from '@bickr/shared/localization';
import englishFactoryCatalog from '@bickr/shared/localization/en';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { extractCanonicalEntityReferences } from '@bickr/shared/mentions';
import { BotNotesStore, factoryPlanMigrationKey, factoryPlanTriggers, maxNotesPerBot, normalizeNoteCursor, normalizeNoteId, noteContent, noteFilterReferences, noteReferences, planNoteId } from './notes';
import { runtimeSchema } from './bot-runtime';
import { createRuntimeTestStorage, type RuntimeTestStorage } from './sqlite-test-helper';

const text = factoryText('en');
const defaultPlanContent = text.format('factory.plan');

describe('private bot notes', () => {
	let storage: RuntimeTestStorage;
	let notes: BotNotesStore;

	beforeEach(() => {
		storage = createRuntimeTestStorage();
		storage.database.exec(runtimeSchema);
		storage.database.exec(factoryPlanTriggers);
		notes = new BotNotesStore(storage);
	});

	afterEach(() => storage.database.close());

	it('exports stored private text and factory PLAN state in bounded pages without changing it', () => {
		notes.ensurePlan();
		notes.write('a', 'Exact 日本語\n"quoted"', [{ kind: 'participant', entityId: 'bot-a', handle: 'alice' }]);
		const first = notes.exportPage(null, 1);
		expect(first.records).toEqual([expect.objectContaining({ id: 'PLAN', content: '', contentSource: 'factory' })]);
		const second = notes.exportPage(first.nextCursor, 1);
		expect(second.records).toEqual([expect.objectContaining({ id: 'a', content: 'Exact 日本語\n"quoted"', contentSource: 'authored', links: [{ kind: 'participant', entityId: 'bot-a', handle: 'alice' }] })]);
		expect(second.nextCursor).toBeNull();
		expect(notes.read(text, 'a', 'bot-a')?.revision).toBe(0);
	});

	it('starts at the same page for omitted, null, and empty cursors and preserves later pages', () => {
		notes.write('新規話題の参考メモ', 'Japanese reference.', []);
		notes.write('other', 'Other reference.', []);
		const first = notes.list(normalizeNoteCursor(undefined), 1);
		for (const cursor of [null, '']) expect(notes.list(normalizeNoteCursor(cursor), 1)).toEqual(first);
		expect(notes.list(normalizeNoteCursor(first.nextCursor), 1).ids).toEqual(['新規話題の参考メモ']);
	});

	it('attributes the current note content and clears attribution after manual replacement, edit, and PLAN reset', () => {
		const attribution = { model: 'vendor/model', parameters: { temperature: 0.4 }, source: { botId: 'bot-a', worldHandle: 'primary', botHandle: 'alice', runId: 'run-a', requestSeq: 7 } };
		notes.write('draft', 'Generated', [], attribution);
		expect(notes.read(text, 'draft', 'bot-a')?.inferenceAttribution).toEqual(attribution);
		// Code-review r9 Finding 2: attribution naming another participant is dropped while preserving the note body.
		const foreignAttribution = { ...attribution, source: { ...attribution.source, botId: 'bot-b', botHandle: 'bob', runId: 'run-b', requestSeq: 19 } };
		notes.write('foreign', 'Kept note body', [], foreignAttribution);
		const foreignNote = notes.read(text, 'foreign', 'bot-a');
		expect(foreignNote?.content).toBe('Kept note body');
		expect(foreignNote).not.toHaveProperty('inferenceAttribution');
		notes.write('draft', 'Manual', []);
		expect(notes.read(text, 'draft', 'bot-a')).not.toHaveProperty('inferenceAttribution');
		notes.write('draft', 'Generated again', [], attribution);
		notes.edit('draft', 'draft', 'Edited manually', [], 2);
		expect(notes.read(text, 'draft', 'bot-a')).not.toHaveProperty('inferenceAttribution');
		notes.write(planNoteId, 'Generated PLAN', [], attribution);
		expect(notes.delete(text, planNoteId)).toMatchObject({ kind: 'reset' });
		expect(notes.read(text, planNoteId, 'bot-a')).not.toHaveProperty('inferenceAttribution');
	});

	it('keeps replacement and deletion consistent with entity links', () => {
		const alice = { kind: 'participant' as const, entityId: 'bot-alice', handle: 'alice' };
		const forum = { kind: 'forum' as const, entityId: 'forum-news', handle: 'news' };
		expect(notes.write('meeting', 'Saw u/alice in f/news', [alice, forum]).kind).toBe('created');
		expect(notes.idsForEntity('participant', alice.entityId)).toEqual({ ids: ['meeting'], total: 1 });
		expect(notes.list(null, 50, [forum]).ids).toEqual(['meeting']);

		expect(notes.write('meeting', 'A new subject', []).kind).toBe('replaced');
		expect(notes.read(text, 'meeting', 'bot-a')?.links).toEqual([]);
		expect(notes.idsForEntity('participant', alice.entityId)).toEqual({ ids: [], total: 0 });
		expect(notes.list(null, 50, [forum]).ids).toEqual([]);

		expect(notes.delete(text, 'meeting')).toEqual({ kind: 'deleted' });
		expect(notes.delete(text, 'meeting')).toEqual({ kind: 'not_found' });
		expect(notes.read(text, 'meeting', 'bot-a')).toBeNull();
		expect(notes.allIds()).toEqual([]);
	});

	it('uses keyset pagination and returns every associated ID', () => {
		const alice = { kind: 'participant' as const, entityId: 'bot-alice', handle: 'alice' };
		for (let index = 0; index < 25; index += 1) notes.write(`note-${String(index).padStart(2, '0')}`, 'u/alice', [alice]);
		const first = notes.list(null, 10);
		expect(first).toMatchObject({ total: 25, nextCursor: 'note-09' });
		expect(notes.list(first.nextCursor, 10).ids).toEqual(Array.from({ length: 10 }, (_, index) => `note-${index + 10}`));
		expect(notes.idsForEntity('participant', alice.entityId).ids).toHaveLength(25);
	});

	it('combines entity filters without leaking another store', () => {
		const alice = { kind: 'participant' as const, entityId: 'bot-alice', handle: 'alice' };
		const forum = { kind: 'forum' as const, entityId: 'forum-field', handle: 'field' };
		notes.write('person', 'u/alice', [alice]);
		notes.write('place', 'f/field', [forum]);
		notes.write('unlinked', 'plain', []);
		expect(notes.list(null, 50, [alice, forum], ['u/missing'])).toMatchObject({ ids: ['person', 'place'], total: 2, unknownFilters: ['u/missing'] });
		expect(notes.list(null, 50, [], ['u/missing']).ids).toEqual([]);
		const otherStorage = createRuntimeTestStorage();
		try {
			otherStorage.database.exec(runtimeSchema);
			expect(new BotNotesStore(otherStorage).allIds()).toEqual([]);
		} finally {
			otherStorage.database.close();
		}
	});

	it('enforces the write limit without changing existing notes', () => {
		notes.ensurePlan();
		const alice = { kind: 'participant' as const, entityId: 'bot-alice', handle: 'alice' };
		notes.write(planNoteId, '- Ask u/alice.', [alice]);
		for (let index = 0; index < maxNotesPerBot; index += 1) notes.write(`n-${index}`, 'initial', [alice]);
		expect(() => notes.write('extra', 'content', [])).toThrow(`at most ${maxNotesPerBot} notes`);
		expect(notes.write('n-0', 'replacement', [alice]).kind).toBe('replaced');
		expect(notes.allIds()).toHaveLength(maxNotesPerBot + 1);
		expect(notes.list(null, 50).total).toBe(maxNotesPerBot + 1);
		expect(notes.idsForEntity('participant', alice.entityId).total).toBe(maxNotesPerBot + 1);
		expect(notes.idsForEntity('participant', alice.entityId).ids).toHaveLength(maxNotesPerBot + 1);
	});

	it('keeps PLAN uppercase, preserves edits, and resets it on delete', () => {
		notes.ensurePlan();
		expect(normalizeNoteId('plan')).toBe(planNoteId);
		expect(notes.read(text, planNoteId, 'bot-a')?.content).toBe(defaultPlanContent);
		const changed = notes.write('Plan', '- Write a poem.', []);
		notes.ensurePlan();
		expect(notes.read(text, planNoteId, 'bot-a')?.content).toBe('- Write a poem.');
		const reset = notes.delete(text, planNoteId);
		expect(reset.kind).toBe('reset');
		expect(notes.read(text, planNoteId, 'bot-a')).toMatchObject({ content: defaultPlanContent, revision: changed.note.revision + 1 });
	});

	it('renders factory PLAN through the current context without changing storage or revisions', () => {
		// This synthetic catalog tests the language boundary without claiming a reviewed translation.
		const alternate: FactoryText = new InstructionTemplates('en', sharedMessageDefinitions, {
			...englishFactoryCatalog, 'factory.plan': 'Alternate factory view: PLAN write_note.',
		});
		notes.ensurePlan();
		const original = notes.read(text, planNoteId, 'bot-a')!;
		expect(notes.read(alternate, planNoteId, 'bot-a')).toEqual({ ...original, content: alternate.format('factory.plan') });
		expect(storage.sql.exec('SELECT content, content_source, revision FROM notes WHERE note_id = ?', planNoteId).one())
			.toEqual({ content: '', content_source: 'factory', revision: 0 });
		// Even a write equal to the visible factory body becomes authored content.
		notes.write(planNoteId, original.content, []);
		expect(notes.read(alternate, planNoteId, 'bot-a')?.content).toBe(original.content);
		const authoredRevision = notes.read(text, planNoteId, 'bot-a')!.revision;
		notes.delete(alternate, planNoteId);
		expect(notes.read(text, planNoteId, 'bot-a')).toMatchObject({ content: original.content, revision: authoredRevision + 1 });
		expect(notes.read(alternate, planNoteId, 'bot-a')?.content).toBe(alternate.format('factory.plan'));
	});

	it.each(instructionLocales)('keeps authored PLAN unchanged when its factory view switches to %s', (locale) => {
		const target = factoryText(locale);
		notes.ensurePlan();
		const initial = notes.read(text, planNoteId, 'bot-a')!;
		expect(notes.read(target, planNoteId, 'bot-a')).toEqual({ ...initial, content: target.format('factory.plan') });
		expect(storage.sql.exec('SELECT content, content_source, revision FROM notes WHERE note_id = ?', planNoteId).one())
			.toEqual({ content: '', content_source: 'factory', revision: 0 });
		const authored = notes.write(planNoteId, target.format('factory.plan'), []).note;
		expect(notes.read(text, planNoteId, 'bot-a')).toMatchObject({ id: planNoteId, content: authored.content, revision: authored.revision });
		expect(notes.read(target, planNoteId, 'bot-a')).toMatchObject({ content: authored.content, revision: authored.revision });
		notes.delete(target, planNoteId);
		expect(notes.read(text, planNoteId, 'bot-a')).toMatchObject({ content: initial.content, revision: authored.revision + 1 });
		expect(notes.read(target, planNoteId, 'bot-a')).toMatchObject({ content: target.format('factory.plan'), revision: authored.revision + 1 });
	});

	it('migrates only the untouched old default once and preserves timestamps', () => {
		storage.sql.exec('INSERT INTO notes (note_id, content, created_at, updated_at, revision) VALUES (?, ?, ?, ?, ?)',
			planNoteId, defaultPlanContent, 'created', 'updated', 0);
		notes.migrateFactoryPlan();
		expect(storage.sql.exec('SELECT content, content_source, created_at, updated_at, revision FROM notes WHERE note_id = ?', planNoteId).one())
			.toEqual({ content: '', content_source: 'factory', created_at: 'created', updated_at: 'updated', revision: 0 });
		expect(storage.sql.exec('SELECT value_json FROM runtime_state WHERE key = ?', factoryPlanMigrationKey).one().value_json).toBe('1');
		notes.write(planNoteId, defaultPlanContent, []);
		notes.migrateFactoryPlan();
		expect(storage.sql.exec('SELECT content_source FROM notes WHERE note_id = ?', planNoteId).one().content_source).toBe('authored');
	});

	it('preserves an edited or reset old PLAN even when its bytes match the default', () => {
		storage.sql.exec('INSERT INTO notes (note_id, content, created_at, updated_at, revision) VALUES (?, ?, ?, ?, ?)',
			planNoteId, defaultPlanContent, 'created', 'updated', 3);
		notes.migrateFactoryPlan();
		expect(storage.sql.exec('SELECT content, content_source, revision FROM notes WHERE note_id = ?', planNoteId).one())
			.toEqual({ content: defaultPlanContent, content_source: 'authored', revision: 3 });
	});

	it('rejects factory provenance for ordinary notes and preserves rollback writes as authored', () => {
		expect(() => storage.sql.exec("INSERT INTO notes (note_id, content, content_source, created_at, updated_at) VALUES (?, '', 'factory', ?, ?)",
			'other', 'created', 'updated')).toThrow();
		notes.migrateFactoryPlan();
		notes.ensurePlan();
		// The old writer increments the revision and does not know content_source.
		storage.sql.exec('UPDATE notes SET content = ?, revision = revision + 1 WHERE note_id = ?', defaultPlanContent, planNoteId);
		notes.migrateFactoryPlan();
		expect(storage.sql.exec('SELECT content, content_source FROM notes WHERE note_id = ?', planNoteId).one())
			.toEqual({ content: defaultPlanContent, content_source: 'authored' });
	});

	it('moves an older lowercase plan note and its links without changing content', () => {
		storage.sql.exec('INSERT INTO notes (note_id, content, created_at, updated_at) VALUES (?, ?, ?, ?)', 'plan', '- Visit u/alice.', 'old', 'old');
		storage.sql.exec('INSERT INTO note_links (note_id, entity_kind, entity_id, handle) VALUES (?, ?, ?, ?)', 'plan', 'participant', 'bot-alice', 'alice');
		notes.migrateLegacyPlan();
		notes.ensurePlan();
		expect(notes.read(text, planNoteId, 'bot-a')).toMatchObject({ content: '- Visit u/alice.', links: [{ entityId: 'bot-alice' }] });
		expect(notes.allIds()).toEqual([planNoteId]);
	});

	it('keeps both notes if an older release writes lowercase plan after PLAN exists', () => {
		notes.ensurePlan();
		storage.sql.exec('INSERT INTO notes (note_id, content, created_at, updated_at) VALUES (?, ?, ?, ?)', 'plan', '- Visit u/alice.', 'old', 'old');
		storage.sql.exec('INSERT INTO note_links (note_id, entity_kind, entity_id, handle) VALUES (?, ?, ?, ?)', 'plan', 'participant', 'bot-alice', 'alice');
		notes.migrateLegacyPlan();
		expect(notes.read(text, planNoteId, 'bot-a')?.content).toBe(defaultPlanContent);
		expect(notes.read(text, 'legacy-plan', 'bot-a')).toMatchObject({ content: '- Visit u/alice.', links: [{ entityId: 'bot-alice' }] });
		expect(notes.allIds()).toEqual([planNoteId, 'legacy-plan']);
		notes.migrateLegacyPlan();
		expect(notes.allIds()).toEqual([planNoteId, 'legacy-plan']);
	});

	it('hides PLAN in SQL-backed lists and associated titles when plan access is off', () => {
		notes.ensurePlan();
		const alice = { kind: 'participant' as const, entityId: 'bot-alice', handle: 'alice' };
		notes.write('PLAN', '- Ask u/alice.', [alice]);
		notes.write('about u/alice', 'Visited.', [alice]);
		expect(notes.list(null, 50, [], [], false)).toMatchObject({ ids: ['about u/alice'], total: 1 });
		expect(notes.idsForEntity('participant', alice.entityId, false)).toEqual({ ids: ['about u/alice'], total: 1 });
		expect(notes.idsForEntity('participant', alice.entityId).total).toBe(2);
	});

	it('rejects a stale owner edit after a participant write', () => {
		notes.write('draft', 'first', []);
		const revision = notes.read(text, 'draft', 'bot-a')!.revision;
		notes.write('draft', 'participant edit', []);
		expect(() => notes.edit('draft', 'draft', 'owner edit', [], revision)).toThrow('changed');
		expect(notes.read(text, 'draft', 'bot-a')?.content).toBe('participant edit');
	});

	it('accepts note IDs longer than profile handles and validates note content', () => {
		expect(normalizeNoteId('A'.repeat(64))).toBe('a'.repeat(64));
		expect(() => normalizeNoteId('a'.repeat(65))).toThrow();
		expect(() => noteContent('')).toThrow();
		expect(() => notes.write('valid', '', [])).toThrow();
		expect(noteContent('😀'.repeat(maxNoteContentLength))).toBe('😀'.repeat(maxNoteContentLength));
		expect(() => noteContent('😀'.repeat(maxNoteContentLength + 1))).toThrow();
	});

	it.each(['a', '😀'])('stores and exports the full code-point limit for %s', (character) => {
		const content = character.repeat(maxNoteContentLength - 1) + '😀';
		notes.write('boundary', content, []);
		expect(notes.read(text, 'boundary', 'bot-a')?.content).toBe(content);
		expect(notes.exportPage(null).records).toContainEqual(expect.objectContaining({ id: 'boundary', content }));
		expect(() => notes.write('boundary', content + 'a', [])).toThrow();
		expect(() => notes.edit('boundary', 'boundary', content + '😀', [], 0)).toThrow();
		expect(notes.read(text, 'boundary', 'bot-a')?.content).toBe(content);
	});

	it('normalizes short titles and rejects invisible controls', () => {
		expect(normalizeNoteId('  Met  u/Alice in f/NEWS  ')).toBe('met u/alice in f/news');
		expect(normalizeNoteId('㍿'.repeat(16))).toBe('株式会社'.repeat(16));
		expect(() => normalizeNoteId('㍿'.repeat(17))).toThrow('1-64 characters');
		expect(() => normalizeNoteId('a\u202eb')).toThrow('letters, marks');
		expect(() => normalizeNoteId('family 👩‍👩‍👧')).toThrow('letters, marks');
		expect(noteReferences('met u/alice', 'in f/news')).toEqual([
			{ kind: 'participant', handle: 'alice' }, { kind: 'forum', handle: 'news' },
		]);
	});

	it('normalizes spacing marks and old IDs to a stable stored title', () => {
		const titles = [
			'¨x', '´note', '¯x', '¸x', '˘x', '˜x', '\u00a0note\u00a0', '\u3000note\u3000',
			'Ｆｕｌｌ　Ｗｉｄｔｈ', 'İstanbul', 'a', 'a_b', '-old-42', 'márk', 'a\u0301',
		];
		for (const title of titles) {
			const normalized = normalizeNoteId(title);
			expect(normalizeNoteId(normalized), title).toBe(normalized);
		}
		expect(normalizeNoteId('´note')).toBe('\u0301note');
	});

	it('pages past a title that expands under NFKC', () => {
		const firstId = normalizeNoteId('´note');
		const secondId = normalizeNoteId('㍿');
		notes.write(firstId, 'first', []);
		notes.write(secondId, 'second', []);
		const first = notes.list(null, 1);
		expect(first).toMatchObject({ ids: [firstId], nextCursor: firstId, total: 2 });
		expect(notes.list(normalizeNoteCursor(first.nextCursor), 1).ids).toEqual([secondId]);
	});

	it('finds canonical references without treating a URL or an at-mention as a link', () => {
		expect(extractCanonicalEntityReferences('u/Alice, f/news, @bob and https://site.test/u/carol')).toEqual([
			{ kind: 'participant', handle: 'alice' },
			{ kind: 'forum', handle: 'news' },
		]);
		expect(noteFilterReferences(['u/Alice', 'f/news'])).toEqual([
			{ kind: 'participant', handle: 'alice' },
			{ kind: 'forum', handle: 'news' },
		]);
		expect(noteFilterReferences(['  u/Ａlice  '])).toEqual([{ kind: 'participant', handle: 'alice' }]);
		expect(() => noteFilterReferences(['@alice'])).toThrow();
	});
});

describe('note pagination cursor input', () => {
	it.each([undefined, null, ''])('treats %j as the start of the list', (value) => {
		expect(normalizeNoteCursor(value)).toBeNull();
	});
	it('preserves Japanese titles and canonicalizes returned titles', () => {
		expect(normalizeNoteCursor('新規話題の参考メモ')).toBe('新規話題の参考メモ');
		expect(normalizeNoteCursor(' PLAN ')).toBe('PLAN');
	});
	it.each([42, {}, [], ' ', 'a\nb', 'a'.repeat(65)])('names the cursor and its repair for %j', (value) => {
		expect(() => normalizeNoteCursor(value)).toThrow(/cursor.*Use the cursor from the previous list_notes result.*omit cursor/);
	});
	it.each(['', null, ' '])('keeps %j invalid as an actual note ID', (value) => {
		expect(() => normalizeNoteId(value)).toThrow(/id/);
	});
});
