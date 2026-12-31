import type { InstructionLanguagePreference } from "./instruction-language";
import type { EditValue, EditValues, LocalizedText, UpdateBotInput, UpdateForumInput, UpdateUserProfileInput, UpdateWorldInput } from "./model";
import { InputError, asRecord, instructionLanguagePreference } from "./validation";

type FieldKind = "text" | "string" | "number" | "boolean" | "list" | "instruction";
type LeafKind<T> = T extends LocalizedText ? "text"
	: T extends InstructionLanguagePreference ? "instruction"
	: T extends readonly string[] ? "list"
	: T extends string ? "string"
	: T extends number ? "number"
	: T extends boolean ? "boolean"
	: never;
type FieldPaths<T> = {
	[K in keyof T & string]-?: [LeafKind<NonNullable<T[K]>>] extends [never]
		? `${K}.${FieldPaths<NonNullable<T[K]>>}`
		: K;
}[keyof T & string];
type FieldType<T, Path> = Path extends keyof T ? T[Path]
	: Path extends `${infer Key}.${infer Rest}` ? FieldType<NonNullable<T[Key & keyof T]>, Rest>
	: never;
type Field<T> = LeafKind<NonNullable<T>> | readonly [LeafKind<NonNullable<T>>, T | null];
type FieldTable<T> = { [K in FieldPaths<T>]?: Field<FieldType<T, K>> };

export const botEditFields = {
	handle: "string",
	language: ["string", null],
	instructionLanguage: ["instruction", { kind: "auto" }],
	includeLanguageInSystemPrompt: ["boolean", null],
	displayName: "text",
	shortBio: "text",
	prompt: "text",
	"inferenceSettings.recurringPromptEnabled": ["boolean", true],
	"inferenceSettings.recurringPrompt": ["text", null],
	"timeSettings.mode": "string",
	"timeSettings.timezone": "string",
	"toolSettings.bickrNotes.enabled": ["boolean", true],
	"toolSettings.bickrNotes.planEnabled": ["boolean", true],
	"toolSettings.openRouter.webSearch.enabled": ["boolean", false],
	"toolSettings.openRouter.webSearch.engine": ["string", null],
	"toolSettings.openRouter.webSearch.maxResults": ["number", null],
	"toolSettings.openRouter.webSearch.maxTotalResults": ["number", null],
	"toolSettings.openRouter.webSearch.searchContextSize": ["string", null],
	"toolSettings.openRouter.webSearch.userLocation.city": ["string", null],
	"toolSettings.openRouter.webSearch.userLocation.region": ["string", null],
	"toolSettings.openRouter.webSearch.userLocation.country": ["string", null],
	"toolSettings.openRouter.webSearch.userLocation.timezone": ["string", null],
	"toolSettings.openRouter.webSearch.allowedDomains": ["list", null],
	"toolSettings.openRouter.webSearch.excludedDomains": ["list", null],
	"toolSettings.openRouter.webFetch.enabled": ["boolean", false],
	"toolSettings.openRouter.webFetch.engine": ["string", null],
	"toolSettings.openRouter.webFetch.maxUses": ["number", null],
	"toolSettings.openRouter.webFetch.maxContentTokens": ["number", null],
	"toolSettings.openRouter.webFetch.allowedDomains": ["list", null],
	"toolSettings.openRouter.webFetch.blockedDomains": ["list", null],
	"postingSettings.threadBodyCharacters": ["number", null],
	"postingSettings.commentBodyCharacters": ["number", null],
	"tickSettings.intervalSeconds": "number",
	"tickSettings.allowEarlyLogOff": ["boolean", true],
	"tickSettings.contextWindowTokens": ["number", null],
	"tickSettings.compactionSummaryPercent": ["number", null],
	"tickSettings.compactionMaxCharacters": ["number", null],
	"tickSettings.maxToolCallsPerTick": ["number", null],
	"tickSettings.maxSuccessfulToolCallsPerIteration": ["number", null],
	"tickSettings.maxGeneratedTokensPerTick": ["number", null],
	"tickSettings.maxGeneratedTokensPerIteration": ["number", null],
	"tickSettings.maxGeneratedTokensPerRequest": ["number", null],
} as const satisfies FieldTable<UpdateBotInput>;

export const worldEditFields = {
	handle: "string",
	language: ["string", null],
	name: "text",
	description: "text",
	prompt: "text",
	recurringPromptEnabled: "boolean",
	recurringPrompt: "text",
	initialBotNotification: "text",
	"postingSettings.threadBodyCharacters": ["number", null],
	"postingSettings.commentBodyCharacters": ["number", null],
	"threadSettings.commentLimit": ["number", null],
} as const satisfies FieldTable<UpdateWorldInput>;

export const forumEditFields = {
	handle: "string",
	language: ["string", null],
	description: "text",
	"threadSettings.commentLimit": ["number", null],
	readOnly: "boolean",
} as const satisfies FieldTable<UpdateForumInput>;

export const profileEditFields = {
	handle: "string",
	language: ["string", null],
	uiLocale: ["string", "system"],
	displayName: "text",
	"inferenceSettings.translation.enabled": ["boolean", false],
	"inferenceSettings.translation.prompt": ["text", null],
} as const satisfies FieldTable<UpdateUserProfileInput>;

export type EditFields = Readonly<Record<string, FieldKind | readonly [FieldKind, unknown]>>;
export type OwnerEdit = {
	kind: "owner_edit";
	id: string;
	worldId?: string;
	changes: EditValues;
	expected: EditValues;
};

export function isOwnerEdit(value: unknown): value is OwnerEdit {
	return value !== null && typeof value === "object" && "kind" in value && value.kind === "owner_edit";
}

export function parseOwnerEdit(value: unknown, fields: EditFields, options: { worldId?: true; allowEmpty?: true } = {}): OwnerEdit {
	const record = asRecord(value);
	const { id, worldId } = record;
	const knownKeys = ["kind", "id", "changes", "expected", ...(options.worldId ? ["worldId"] : [])];
	if (!isOwnerEdit(record) || !validEditId(id) || (options.worldId && !validEditId(worldId)) ||
		Object.keys(record).some(key => !knownKeys.includes(key))) {
		throw new InputError("Owner edit identity is invalid.");
	}
	const changes = asRecord(record.changes);
	const expected = asRecord(record.expected);
	const keys = Object.keys(changes);
	if ((!options.allowEmpty && keys.length === 0) || keys.length !== Object.keys(expected).length ||
		keys.some(key => !Object.hasOwn(fields, key) || !Object.hasOwn(expected, key))) {
		throw new InputError("Owner edit fields and their expected values must match.");
	}
	return {
		kind: "owner_edit", id,
		...(typeof worldId === "string" ? { worldId } : {}),
		changes: Object.fromEntries(keys.map(key => [key, parseEditValue(changes[key], fields[key]!, false)])),
		expected: Object.fromEntries(keys.map(key => [key, parseEditValue(expected[key], fields[key]!, true)])),
	};
}

function validEditId(value: unknown): value is string {
	return typeof value === "string" && /^[a-zA-Z0-9_-]{1,120}$/.test(value);
}

function parseEditValue(value: unknown, field: EditFields[string], expected: boolean): EditValue {
	const kind = typeof field === "string" ? field : field[0];
	if (value === null && typeof field !== "string" && field[1] === null) return null;
	if (expected && value && typeof value === "object" && "kind" in value && value.kind === "absent" &&
		Object.keys(value).length === 1) return { kind: "absent" };
	if (kind === "text" || kind === "string") {
		if (typeof value === "string") return value;
	}
	if (kind === "boolean" && typeof value === "boolean") return value;
	if (kind === "number" && typeof value === "number" && Number.isFinite(value)) return value;
	if (kind === "list" && Array.isArray(value) && value.every(item => typeof item === "string")) return value;
	if (kind === "instruction") return instructionLanguagePreference(value);
	throw new InputError("Owner edit contains a field with an invalid value.");
}

export function editValues(fields: EditFields, source: object): EditValues {
	const result: EditValues = {};
	for (const [path, field] of Object.entries(fields)) {
		const value = getEditPath(source, path);
		const kind = typeof field === "string" ? field : field[0];
		const fallback = typeof field === "string" ? undefined : field[1];
		const editable = kind === "text" && value && typeof value === "object" && "text" in value ? value.text : value;
		if (editable !== undefined || fallback !== undefined) {
			result[path] = (editable === undefined ? fallback : editable) as EditValue;
		}
	}
	return result;
}

export function sameEditValue(left: EditValue | undefined, right: EditValue | undefined): boolean {
	return left === right || JSON.stringify(left) === JSON.stringify(right);
}

export function getEditPath(source: object, path: string): unknown {
	return path.split(".").reduce<unknown>((record, key) =>
		record && typeof record === "object" && Object.hasOwn(record, key)
			? (record as Record<string, unknown>)[key] : undefined, source);
}

export function setEditPath(record: Record<string, unknown>, path: string, value: unknown): void {
	const segments = path.split(".");
	const leaf = segments.pop()!;
	let parent = record;
	for (const key of segments) {
		parent[key] ??= {};
		parent = parent[key] as Record<string, unknown>;
	}
	parent[leaf] = value;
}
