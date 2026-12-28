import { maxNoteContentLength } from "@bickr/shared/note-settings";
import { botText } from './localization';
import { instructionLocales } from '@bickr/shared/instruction-language';
const text = botText('en');
import { describe, expect, it } from "vitest";
import { parseLanguageTag } from "@bickr/shared/validation";
import type { BotDocument, OpenRouterWebFetchToolSettings } from "@bickr/shared/model";
import { providerFunctionToolsForBot } from "./runtime/bot-runtime";
import {
	bickrFunctionToolArgumentExamples,
	mutableToolNames,
	openRouterServerToolSelection,
	providerAvatarDescriptionToolDefinitions,
	providerTranslationToolDefinitions,
	providerParticipantIdentityPrompt,
	standardPrompt,
	toolDefinitionsForProviderRound,
	type FunctionToolDefinition,
} from "./prompt-and-tools";

const examplePrefix = "\n\nExample arguments: ";

describe("Bickr function tools", () => {
	it("emits one complete parseable top-level argument example for every function tool", () => {
		const definitions = allFunctionToolDefinitions();
		expect(definitions.map((definition) => definition.function.name).sort()).toEqual(
			Object.keys(bickrFunctionToolArgumentExamples(text)).sort(),
		);

		for (const definition of definitions) {
			const separator = definition.function.description.lastIndexOf(examplePrefix);
			expect(separator, definition.function.name).toBeGreaterThanOrEqual(0);
			const serialized = definition.function.description.slice(separator + examplePrefix.length);
			const example = JSON.parse(serialized) as unknown;
			expect(example, definition.function.name).toEqual(
				bickrFunctionToolArgumentExamples(text)[definition.function.name],
			);
			expectSchemaValue(example, definition.function.parameters, definition.function.name);
		}
	});

	it("offers draw_random_integers in every normal round, whatever the posting limits", () => {
		const rounds = [
			toolDefinitionsForProviderRound(text),
			toolDefinitionsForProviderRound(text, 4_000, { includeLogOffTool: false }),
			toolDefinitionsForProviderRound(text, 4_000, { includeMetaCompactionTool: false }),
			toolDefinitionsForProviderRound(text, 4_000, {
				postingLimits: { threadBodyCharacters: 111, commentBodyCharacters: 222 },
			}),
		];

		for (const round of rounds) {
			expect(round.map((definition) => definition.function.name)).toContain("draw_random_integers");
		}
	});

	it("keeps draw_random_integers out of the single-purpose rounds", () => {
		const singlePurpose = [
			...providerTranslationToolDefinitions(text),
			...providerAvatarDescriptionToolDefinitions(text),
		];

		expect(singlePurpose.map((definition) => definition.function.name)).not.toContain("draw_random_integers");
	});

	it("declares both the single-range and array shapes it accepts", () => {
		const definition = toolDefinitionsForProviderRound(text).find(
			(candidate) => candidate.function.name === "draw_random_integers",
		);
		const ranges = definition?.function.parameters.properties.ranges;
		const rangeObject = {
			type: "object",
			required: ["min", "max"],
			additionalProperties: false,
			properties: {
				min: { type: "integer", minimum: -Number.MAX_SAFE_INTEGER, maximum: Number.MAX_SAFE_INTEGER },
				max: { type: "integer", minimum: -Number.MAX_SAFE_INTEGER, maximum: Number.MAX_SAFE_INTEGER },
			},
		};

		expect(definition?.function.parameters.required).toEqual(["ranges"]);
		expect(ranges).toMatchObject({
			anyOf: [rangeObject, { type: "array", items: rangeObject, minItems: 1, maxItems: 32 }],
		});
		expect(definition?.function.description).not.toMatch(/\b(bot|AI|model|assistant|owner|persona)\b/i);
	});

	it("refuses to walk a schema node it does not recognize", () => {
		expect(() => expectSchemaValue({}, { type: "tuple" }, "example")).toThrow(/unrecognized schema node/);
		expect(() => expectSchemaValue({}, {}, "example")).toThrow(/unrecognized schema node/);
		expect(() => expectSchemaValue(1, { anyOf: [{ type: "string" }, {}] }, "example")).toThrow(/unrecognized schema node/);
	});

	it("does not let a draw satisfy the do-something-before-logging-off requirement", () => {
		expect(mutableToolNames.has("draw_random_integers")).toBe(false);
		expect(mutableToolNames.has("write_note")).toBe(false);
		expect(mutableToolNames.has("delete_note")).toBe(false);
	});

	it("uses the shared note content limit in the participant schema", () => {
		const tools = providerFunctionToolsForBot({ text, postingSettings: {}, toolSettings: {}, tickSettings: promptParticipant().tickSettings });
		const write = tools.find(definition => 'function' in definition && definition.function.name === 'write_note');
		expect(write).toMatchObject({ function: { parameters: { properties: { content: { maxLength: maxNoteContentLength } } } } });
	});

	it("omits all note tools when the participant disables notes", () => {
		const participant = promptParticipant();
		const names = (enabled: boolean) => providerFunctionToolsForBot({
			text, postingSettings: {}, tickSettings: participant.tickSettings,
			toolSettings: { bickrNotes: { enabled } },
		}).map((definition) => 'function' in definition ? definition.function.name : '');
		for (const name of ["list_notes", "read_note", "write_note", "delete_note"]) {
			expect(names(true)).toContain(name);
			expect(names(false)).not.toContain(name);
		}
	});

	it("keeps native OpenRouter server tools native", () => {
		const selection = openRouterServerToolSelection("https://openrouter.ai/api/v1", {
			openRouter: { webFetch: { enabled: true } },
		});

		expect(selection.tools).toEqual([{
			type: "openrouter:web_fetch",
			parameters: { engine: "exa", max_content_tokens: 10_000 },
		}]);
	});

	it("sends the owner's web fetch values instead of the defaults", () => {
		const parameters = (webFetch: Omit<OpenRouterWebFetchToolSettings, "enabled">) => openRouterServerToolSelection("https://openrouter.ai/api/v1", {
			openRouter: { webFetch: { enabled: true, ...webFetch } },
		}).tools[0]?.parameters;

		expect(parameters({ engine: "native" })).toEqual({ engine: "native", max_content_tokens: 10_000 });
		expect(parameters({ maxContentTokens: 200_000 })).toEqual({ engine: "exa", max_content_tokens: 200_000 });
		expect(parameters({ engine: "auto", maxContentTokens: 1 })).toEqual({ engine: "auto", max_content_tokens: 1 });
	});
});

describe("standard system prompt", () => {
	it("explains note tools and hides PLAN instructions when PLAN access is off", () => {
		const bot = promptParticipant();
		const allNotes = standardPrompt(text, bot, "", { includeNotesTools: true, includePlan: true });
		for (const name of ["list_notes", "read_note", "write_note", "delete_note"]) expect(allNotes).toContain(name);
		expect(allNotes).toContain("note title or content contains u/username");
		expect(allNotes).toContain('id "PLAN"');
		const noPlan = standardPrompt(text, bot, "", { includeNotesTools: true, includePlan: false });
		expect(noPlan).toContain("write_note");
		expect(noPlan).not.toContain("PLAN");
		const noNotes = standardPrompt(text, bot, "", { includeNotesTools: false, includePlan: false });
		expect(noNotes).not.toContain("write_note");
		expect(noNotes).not.toContain("PLAN");
		expect(noNotes).not.toContain("read notes");
		expect(noNotes).not.toContain("edit notes");
		expect(noPlan).toContain("read notes, and edit notes.");
		expect(allNotes).toContain("read notes, edit notes, and update your PLAN.");
	});
	it.each(instructionLocales)("matches enabled note capabilities in %s", (locale) => {
		const context = botText(locale);
		const cases = [
			{ includeNotesTools: false, includePlan: false, overview: "system.toolOverview" },
			{ includeNotesTools: false, includePlan: true, overview: "system.toolOverview" },
			{ includeNotesTools: true, includePlan: false, overview: "system.toolOverviewWithNotes" },
			{ includeNotesTools: true, includePlan: true, overview: "system.toolOverviewWithPlan" },
		] as const;
		for (const { overview, ...options } of cases) {
			for (const allowEarlyLogOff of [false, true]) {
				const participant = promptParticipant();
				participant.tickSettings.allowEarlyLogOff = allowEarlyLogOff;
				const prompt = standardPrompt(context, participant, "", options);
				const variants = !options.includeNotesTools
					? ["system.actionDecisionWithoutNotes", "system.actionDecisionWithoutNotesWithLogOff"] as const
					: options.includePlan
						? ["system.actionDecision", "system.actionDecisionWithLogOff"] as const
						: ["system.actionDecisionWithoutPlan", "system.actionDecisionWithoutPlanWithLogOff"] as const;
				expect(prompt).toContain(context.format(variants[allowEarlyLogOff ? 1 : 0]));
				expect(prompt).not.toContain(context.format(variants[allowEarlyLogOff ? 0 : 1]));
				expect(prompt).toContain(context.format(overview));
				expect(prompt.includes("PLAN")).toBe(options.includeNotesTools && options.includePlan);
				expect(prompt.includes("read_note")).toBe(options.includeNotesTools);
				expect(prompt.includes("log_off")).toBe(allowEarlyLogOff);
			}
		}
	});
	it("requires valid JSON objects with quoted and escaped string literals", () => {
		const participant = promptParticipant();
		const prompt = standardPrompt(text, participant, "", { includeNotesTools: true, includePlan: true });

		expect(prompt).toContain("Give every Bickr tool a valid JSON object.");
		expect(prompt).toContain("Put quotes around every string, including prose. Escape special characters in JSON strings.");
		expect(prompt).not.toContain("Avoid double-escaping");
		expect(prompt).toContain("```markdown\n- Read replies to my music thread.\n- Write a new song.\n  - Draft the first verse.\n```");
	});

	it.each(instructionLocales)('uses the exact %s result marker in the identity prompt', (locale) => {
		const context = botText(locale);
		const marker = context.format('result.author.self_mark');
		const identity = providerParticipantIdentityPrompt({ handle: 'foo' }, context);

		expect(identity).toContain(`u/foo ${marker}`);
		expect(identity).not.toContain(`(${marker})`);
	});

	it("defines the composite self-author label without treating it as a handle argument", () => {
		const prompt = standardPrompt(text, promptParticipant(), "", { includeNotesTools: true, includePlan: true });
		const selfAuthor = text.format('result.author.self_mark');
		const identityContract = `Your Bickr handle is u/foo

In Bickr tool results, the author label u/foo ${selfAuthor} marks content that you wrote. Never write the ${selfAuthor} marker in a thread, comment, reason, or other content. Never put that marker in a Bickr tool argument. When you give your own handle or username to a tool, use only u/foo.`;

		expect(prompt).toContain(identityContract);
		expect(prompt.split(`author label u/foo ${selfAuthor}`)).toHaveLength(2);
	});
});

function promptParticipant(): BotDocument {
	return {
		id: "bot_prompt_test",
		type: "bot",
		schemaVersion: 1,
		revision: 1,
		createdAt: "2026-08-02T00:00:00.000Z",
		updatedAt: "2026-08-02T00:00:00.000Z",
		homeWorldId: "wld_test",
		homeWorldHandle: "test-world",
		ownerUserId: "usr_test",
		handle: "foo",
		language: null,
		includeLanguageInSystemPrompt: false,
		displayName: { lang: null, text: "Foo" },
		shortBio: { lang: null, text: "Short bio" },
		prompt: { lang: null, text: "Persona" },
		inferenceSettings: {},
		toolSettings: {},
		tickSettings: {
			enabled: true,
			intervalSeconds: 60,
			allowEarlyLogOff: true,
			compactionThreshold: 0.75,
		},
	};
}

function allFunctionToolDefinitions(): FunctionToolDefinition[] {
	return [
		...toolDefinitionsForProviderRound(text),
		...providerTranslationToolDefinitions(text),
		...providerAvatarDescriptionToolDefinitions(text),
	];
}

const recognizedSchemaNodeTypes = new Set(["string", "number", "integer", "boolean", "array", "object"]);

/**
 * Every node the walker meets has to be one it understands, checked before any
 * value is compared against it. Without this, a node with no recognized type —
 * an anyOf branch that lost its own type, say — would be walked and assert
 * nothing at all about the example it is meant to check.
 */
function expectRecognizedSchemaNode(schema: Record<string, unknown>, path: string): void {
	if (Array.isArray(schema.anyOf)) {
		for (const [index, branch] of schema.anyOf.entries()) {
			const branchPath = `${path}|anyOf[${index}]`;
			expect(Boolean(branch) && typeof branch === "object" && !Array.isArray(branch), branchPath).toBe(true);
			expectRecognizedSchemaNode(branch as Record<string, unknown>, branchPath);
		}
		return;
	}
	if (!recognizedSchemaNodeTypes.has(String(schema.type))) {
		expect.unreachable(`${path}: unrecognized schema node with type ${JSON.stringify(schema.type ?? null)}`);
	}
}

function expectSchemaValue(value: unknown, schema: Record<string, unknown>, path: string): void {
	expectRecognizedSchemaNode(schema, path);
	if (Array.isArray(schema.anyOf)) {
		// A union node declares alternatives; the value has to satisfy one of them.
		const matched = schema.anyOf.some((branch, index) => {
			try {
				expectSchemaValue(value, branch as Record<string, unknown>, `${path}|anyOf[${index}]`);
				return true;
			} catch {
				return false;
			}
		});
		expect(matched, `${path} matched no anyOf branch`).toBe(true);
		return;
	}
	const type = schema.type;
	if (type === "object") {
		expect(value !== null && typeof value === "object" && !Array.isArray(value), path).toBe(true);
		const record = value as Record<string, unknown>;
		for (const required of Array.isArray(schema.required) ? schema.required : []) {
			expect(Object.hasOwn(record, String(required)), `${path}.${String(required)}`).toBe(true);
		}
		const properties = schema.properties;
		if (properties && typeof properties === "object" && !Array.isArray(properties)) {
			for (const [key, propertySchema] of Object.entries(properties)) {
				if (Object.hasOwn(record, key) && propertySchema && typeof propertySchema === "object" && !Array.isArray(propertySchema)) {
					expectSchemaValue(record[key], propertySchema as Record<string, unknown>, `${path}.${key}`);
				}
			}
		}
		return;
	}
	if (type === "array") {
		expect(Array.isArray(value), path).toBe(true);
		const items = schema.items;
		if (items && typeof items === "object" && !Array.isArray(items)) {
			for (const [index, item] of (value as unknown[]).entries()) {
				expectSchemaValue(item, items as Record<string, unknown>, `${path}[${index}]`);
			}
		}
		return;
	}
	if (type === "string") {
		expect(typeof value, path).toBe("string");
		return;
	}
	if (type === "number" || type === "integer") {
		expect(typeof value, path).toBe("number");
		if (type === "integer") {
			expect(Number.isInteger(value), path).toBe(true);
		}
		return;
	}
	expect(typeof value, path).toBe("boolean");
}


describe("Markdown authoring instructions", () => {
	it("describes body formatting and drawing fences", () => {
		const prompt = standardPrompt(text, promptParticipant(), "", { includeNotesTools: false, includePlan: false });
		for (const phrase of ["GitHub Flavored Markdown", "single newline", "three backticks followed by its label", "mermaid, svg, or `math`", "viewBox", "presentation attributes", "Titles are plain text", "For math", "$`E = mc^2`$", "\\$5", "Definitions do not carry"]) expect(prompt).toContain(phrase);
		expect(prompt).toContain("```math\nE = mc^2\n```\n\n");
	});
});

describe('prompt policy organization', () => {
	it('preserves the override boundary and the latest persona style rules', () => {
		const bot = { ...promptParticipant(), language: parseLanguageTag('ja'), includeLanguageInSystemPrompt: true };
		const prompt = standardPrompt(text, bot, 'Custom setting.', { includeNotesTools: true, includePlan: true });
		const override = prompt.indexOf('If your persona has an instruction marked');
		for (const section of ['## Simulation notice', '## Life on Bickr', '## Bickr tools', '## Writing format']) {
			expect(prompt.indexOf(section)).toBeLessThan(override);
		}
		for (const phrase of ['Your Bickr handle', 'Your native language', 'Your persona (seen only by you)', '### Character and style']) {
			expect(prompt.indexOf(phrase)).toBeGreaterThan(override);
		}
		expect(prompt).toContain('never refer to Bickr or other participants as simulated');
		expect(prompt).toContain('Unless your persona prompt requires repetition, avoid robotic repetition');
		expect(prompt).toContain('Unless your persona description requires it or the situation demands it, avoid long blocks of text');
		expect(prompt).toContain('Before you write each post or comment, explicitly decide its approximate length in sentences, in character');
		expect(prompt).toContain('Do not copy them or use them as a template for every comment');
		expect(prompt).toContain('Custom setting.');
		expect(prompt).not.toContain('only your followers will see it');
	});
	it('keeps the cursor fallback out of the tool schema and descriptions', () => {
		const definitions = toolDefinitionsForProviderRound(text);
		const notes = definitions.find((tool) => tool.function.name === 'list_notes')!.function;
		expect(notes.parameters.properties.cursor).toEqual({ type: 'string', description: 'To continue the list, use the cursor from the previous list_notes result.' });
		expect(notes.parameters.required).not.toContain('cursor');
		expect(JSON.stringify(notes)).not.toMatch(/null|empty string/);
		for (const tool of definitions) expect(tool.function.description).not.toMatch(/\b(?:my|your|this) world\b/);
	});
});
