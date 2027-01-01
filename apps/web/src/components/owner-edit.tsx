import type { EditValue, EditValues } from "@bickr/shared/model";
import {
	editValues, getEditPath, sameEditValue, type EditFields, type OwnerEdit,
} from "@bickr/shared/owner-edit";
import { createContext, useContext, useEffect, useId, useRef, useState, type Dispatch, type SetStateAction } from "react";
import type { ApiFailure, ApiResult } from "../api";

export class OwnerEditSaveError extends Error {
	readonly failure: ApiFailure;

	constructor(failure: ApiFailure) {
		super(failure.message);
		this.failure = failure;
	}
}

export async function ownerEditResponse<T>(response: Promise<ApiResult<T>>) {
	const result = await response;
	if (!result.ok) throw new OwnerEditSaveError(result);
	return result;
}

type Notice = { kind: "changed"; values: EditValues } | { kind: "target_changed" | "waiting_for_current" | "unknown" | "error"; message?: string };

function noticeFor(error: unknown): Notice {
	if (error instanceof OwnerEditSaveError) {
		const { error: code, details, message } = error.failure;
		if (code === "conflict" && details?.editCause === "changed" && details.editConflicts) {
			return { kind: "changed", values: details.editConflicts };
		}
		if (code === "conflict" && details?.editCause === "target_changed") return { kind: "target_changed" };
		if (code === "server_error" && details?.editCause === "waiting_for_current") return { kind: "waiting_for_current" };
		if (code !== "network_error" && code !== "timeout" && code !== "server_error" && code !== "service_busy_unknown_outcome") {
			return { kind: "error", message };
		}
	}
	return { kind: "unknown" };
}

const noticeText = {
	changed: "A newer version is saved. Your edits are still here. To keep yours, save again.",
	target_changed: "This item changed or was removed. Copy your edits before leaving.",
	waiting_for_current: "The latest version isn’t available yet. Your edits are still here.",
	unknown: "We couldn’t confirm the save. Your edits are still here.",
};

const absent = { kind: "absent" } as const;

function changesFrom(base: EditValues, draft: EditValues): EditValues {
	return Object.fromEntries(Object.entries(draft).filter(([path, value]) => !sameEditValue(value, base[path])));
}

function isRecord(value: unknown): value is Record<string, unknown> {
	return Boolean(value) && typeof value === "object" && !Array.isArray(value);
}

// Keep only controls edited since the submitted snapshot. Nested control
// groups merge by leaf so typing into one control doesn't pin its siblings.
function retainEdits<T>(base: T, edited: T, saved: T): T {
	if (base === edited) return saved;
	if (isRecord(base) && isRecord(edited) && isRecord(saved)) {
		const keys = new Set([...Object.keys(saved), ...Object.keys(edited)]);
		return Object.fromEntries([...keys].map(key => [key, retainEdits(base[key], edited[key], saved[key])])) as T;
	}
	return edited;
}

function replacePath(value: unknown, segments: readonly string[], changed: unknown): unknown {
	const [key, ...rest] = segments;
	if (!key) return changed;
	const record = isRecord(value) ? value : {};
	return { ...record, [key]: replacePath(record[key], rest, changed) };
}

export function withSavedEditValue<T extends object>(source: T, fields: EditFields, path: string, value: EditValue): T {
	const field = fields[path];
	const kind = typeof field === "string" ? field : field?.[0];
	const current = getEditPath(source, path);
	const updated = isRecord(value) && value.kind === "absent" ? undefined
		: kind === "text" && typeof value === "string" ? { text: value, lang: isRecord(current) ? current.lang : null }
		: value;
	return replacePath(source, path.split("."), updated) as T;
}

type EditSource = { id: string };
type EditState<T, Draft> = { source: T; base: Draft; draft: Draft; expected: EditValues; notice: Notice | null };

export function useOwnerEdit<T extends EditSource, Draft>({
	source, fields, fromSource, toInput, onSave, worldId, fillUnloaded, project, useSavedValue,
}: {
	source: T;
	fields: EditFields;
	fromSource: (source: T) => Draft;
	toInput: (draft: Draft) => object;
	onSave: (edit: OwnerEdit) => Promise<T | null>;
	worldId?: string;
	fillUnloaded?: (draft: Draft, fromServer: Draft) => Draft;
	project?: (source: T) => object;
	useSavedValue?: (source: T, path: string, value: EditValue) => T;
}) {
	function fresh(source: T): EditState<T, Draft> {
		const base = fromSource(source);
		return { source, base, draft: base, expected: editValues(fields, project?.(source) ?? source), notice: null };
	}

	const [state, setState] = useState(() => fresh(source));
	const stateRef = useRef(state);
	const scope = useRef(source.id);
	scope.current = source.id;
	const mounted = useRef(false);
	const saving = useRef(false);
	const [pending, setPending] = useState(false);
	const serverValues = JSON.stringify(editValues(fields, project?.(source) ?? source));

	function update(next: EditState<T, Draft>) {
		stateRef.current = next;
		setState(next);
	}

	function draftValues(draft: Draft) { return editValues(fields, toInput(draft)); }
	function diff(base: Draft, draft: Draft) { return changesFrom(draftValues(base), draftValues(draft)); }
	function adoptSaved(source: T, draft: Draft, path: string, value: EditValue): Draft {
		const withValue = (value: EditValue) => fromSource(
			useSavedValue?.(source, path, value) ?? withSavedEditValue(source, fields, path, value),
		);
		const previous = draftValues(draft)[path];
		return retainEdits(withValue(previous === undefined ? absent : previous), withValue(value), draft);
	}

	useEffect(() => {
		mounted.current = true;
		return () => { mounted.current = false; };
	}, []);

	useEffect(() => {
		const current = stateRef.current;
		const incoming = fresh(source);
		if (current.source.id !== source.id || (!saving.current && !current.notice && !Object.keys(diff(current.base, current.draft)).length)) {
			update(incoming);
		} else if (fillUnloaded && !saving.current) {
			update({
				...current,
				source: incoming.source,
				base: fillUnloaded(current.base, incoming.base),
				draft: fillUnloaded(current.draft, incoming.draft),
				expected: { ...incoming.expected, ...current.expected },
			});
		}
	}, [source.id, serverValues]);

	const setDraft: Dispatch<SetStateAction<Draft>> = (next) => {
		const current = stateRef.current;
		update({ ...current, draft: typeof next === "function" ? (next as (draft: Draft) => Draft)(current.draft) : next });
	};

	async function save(activate = false): Promise<{ saved: T; clean: boolean } | null> {
		const submitted = stateRef.current;
		const id = submitted.source.id;
		const changes = diff(submitted.base, submitted.draft);
		if (saving.current || id !== scope.current || submitted.notice?.kind === "target_changed" ||
			(!activate && !Object.keys(changes).length)) return null;
		const expected = Object.fromEntries(Object.keys(changes).map(path =>
			[path, submitted.expected[path] === undefined ? absent : submitted.expected[path]]));
		saving.current = true;
		setPending(true);
		try {
			const saved = await onSave({ kind: "owner_edit", id, changes, expected, ...(worldId ? { worldId } : {}) });
			if (!mounted.current || scope.current !== id) return null;
			if (!saved || saved.id !== id) {
				update({ ...stateRef.current, notice: { kind: "unknown" } });
				return null;
			}
			const latest = stateRef.current;
			const next = fresh(saved);
			next.draft = retainEdits(submitted.draft, latest.draft, next.base);
			for (const path of Object.keys(diff(submitted.draft, latest.draft))) {
				if (!Object.hasOwn(changes, path)) next.expected[path] = submitted.expected[path] === undefined ? absent : submitted.expected[path]!;
			}
			update(next);
			return { saved, clean: !Object.keys(diff(next.base, next.draft)).length };
		} catch (error) {
			if (!mounted.current || scope.current !== id) return null;
			const notice = noticeFor(error);
			const latest = stateRef.current;
			if (notice.kind === "changed") {
				let base = latest.base;
				for (const [path, value] of Object.entries(notice.values)) base = adoptSaved(latest.source, base, path, value);
				update({ ...latest, base, notice, expected: { ...latest.expected, ...notice.values } });
			} else update({ ...latest, notice });
			return null;
		} finally {
			saving.current = false;
			if (mounted.current) setPending(false);
		}
	}

	function useSaved(path: string, value: EditValue) {
		const latest = stateRef.current;
		if (latest.notice?.kind !== "changed") return;
		const { [path]: _removed, ...values } = latest.notice.values;
		update({
			...latest,
			draft: adoptSaved(latest.source, latest.draft, path, value),
			notice: Object.keys(values).length ? { kind: "changed", values } : null,
		});
	}

	return {
		draft: state.draft, setDraft, save, pending,
		receive(saved: T) {
			const current = stateRef.current;
			if (mounted.current && saved.id === scope.current && !Object.keys(diff(current.base, current.draft)).length) update(fresh(saved));
		},
		dirty: Object.keys(diff(state.base, state.draft)).length > 0,
		blocked: state.notice?.kind === "target_changed",
		retry: state.notice?.kind === "waiting_for_current",
		notice: state.notice,
		conflicts: { values: state.notice?.kind === "changed" ? state.notice.values : {}, useSaved },
	};
}

export const OwnerEditConflicts = createContext<{ values: EditValues; useSaved: (field: string, value: EditValue) => void } | null>(null);

export function OwnerEditNotice({ notice }: { notice: Notice | null }) {
	if (!notice) return null;
	return <p className="owner-edit-notice" role="status">{notice.kind === "error" ? notice.message : noticeText[notice.kind]}</p>;
}

export function OwnerEditConflict({ field }: { field?: string }) {
	const context = useContext(OwnerEditConflicts);
	const labelId = useId();
	if (!context || !field || !Object.hasOwn(context.values, field)) return null;
	const saved = context.values[field]!;
	const display = saved === null || (isRecord(saved) && saved.kind === "absent") ? "No override"
		: saved === "" ? "Empty"
		: typeof saved === "boolean" ? (saved ? "Enabled" : "Disabled")
		: Array.isArray(saved) ? saved.join(", ")
		: isRecord(saved) ? String("locale" in saved ? saved.locale : saved.kind)
		: String(saved);
	return <div className="owner-edit-conflict">
		<span id={labelId}>Saved version</span>
		<output aria-labelledby={labelId} role="region" tabIndex={0}>{display}</output>
		<button className="btn compact" type="button" onClick={() => context.useSaved(field, saved)}>Use saved version</button>
	</div>;
}
