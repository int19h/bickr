import type { ApiErrorDetails, EditValues, LanguageTag } from "./model";
import {
	editValues, getEditPath, sameEditValue, setEditPath, worldEditFields, type EditFields, type OwnerEdit,
} from "./owner-edit";
import { RepositoryError } from "./repository-error";
import type { D1DatabaseLike } from "./storage";
import { InputError } from "./validation";

export function editTargetChanged(): never {
	throw new RepositoryError("conflict", "This item changed or was removed.", 409, { editCause: "target_changed" });
}

export function requireEditTarget(actual: string, expected: string): void {
	if (actual !== expected) editTargetChanged();
}

export function compareAndApplyOwnerEdit<T extends object>(
	edit: OwnerEdit,
	fields: EditFields,
	document: object & { id: string; language: LanguageTag | null },
	parse: (input: unknown, context: { language: LanguageTag | null }) => T,
): T {
	requireEditTarget(document.id, edit.id);
	if (Object.keys(edit.changes).length === 0) return {} as T;
	const requested: Record<string, unknown> = {};
	for (const [path, value] of Object.entries(edit.changes)) setEditPath(requested, path, value);
	const parsed = parse(requested, { language: document.language });
	const current = editValues(fields, document);
	const desired = editValues(fields, parsed);
	const patch: Record<string, unknown> = {};
	const editConflicts: EditValues = {};
	for (const path of Object.keys(edit.changes)) {
		const value = getEditPath(parsed, path);
		if (value === undefined) throw new InputError("Owner edit did not provide a value for a changed field.");
		const saved = current[path] === undefined ? { kind: "absent" } as const : current[path];
		if (sameEditValue(saved, desired[path])) continue;
		if (sameEditValue(saved, edit.expected[path])) setEditPath(patch, path, value);
		else editConflicts[path] = saved;
	}
	if (Object.keys(editConflicts).length) {
		throw new RepositoryError("conflict", "A newer version is saved.", 409, { editCause: "changed", editConflicts });
	}
	return patch as T;
}

// D1 reads without a Sessions API session use the primary. Only a published
// revision ahead of KV blocks a save. An unfinished projection can lag KV.
export async function currentEditDocument<T extends {
	id: string;
	type: "bot" | "user" | "world" | "forum";
	revision: number;
	updatedAt: string;
}>(db: D1DatabaseLike, load: () => Promise<T>, check = true): Promise<T> {
	for (const delay of [0, 40, 100]) {
		if (delay) await new Promise(resolve => setTimeout(resolve, delay));
		const document = await load();
		if (!check) return document;
		const published = await db.prepare(
			`SELECT revision, updated_at AS updatedAt FROM objects_index
			 WHERE object_id = ? AND object_type = ? AND deleted_at IS NULL LIMIT 1`,
		).bind(document.id, document.type).first<{ revision: number; updatedAt: string }>();
		if (!published || published.revision < document.revision ||
			(published.revision === document.revision && published.updatedAt <= document.updatedAt)) return document;
	}
	throw new RepositoryError("server_error", "The latest version isn’t available yet.", 503, { editCause: "waiting_for_current" });
}

export function projectOwnerEditError(envelope: Record<string, unknown>): ApiErrorDetails | undefined {
	const details = envelope.details;
	if (!details || typeof details !== "object" || Array.isArray(details)) return;
	const record = details as Record<string, unknown>;
	switch (record.editCause) {
		case "waiting_for_current":
		case "target_changed":
			return { editCause: record.editCause };
		case "changed":
			if (record.editConflicts && typeof record.editConflicts === "object" && !Array.isArray(record.editConflicts)) {
				// Only world edits cross a service decoder. Project the declared
				// editable fields there before exposing any saved values.
				const conflicts = editValuesForError(record.editConflicts);
				return { editCause: "changed", editConflicts: conflicts };
			}
	}
}

function editValuesForError(values: object): EditValues {
	const projected: EditValues = {};
	for (const path of Object.keys(worldEditFields)) {
		if (!Object.hasOwn(values, path)) continue;
		const value = (values as Record<string, unknown>)[path];
		if (value === null || typeof value === "string" || typeof value === "boolean" || typeof value === "number") {
			projected[path] = value;
		}
	}
	return projected;
}
