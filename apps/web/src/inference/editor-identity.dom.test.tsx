import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import type { RedactedInferenceConfigurationDto } from "@bickr/shared/inference-configuration-owner";
import { InferenceConfigurationEditorScreen } from "./editor";
import { inferenceEditorFields } from "./field-model";

let root: Root;
let box: HTMLDivElement;
let pending: Map<string, (data: unknown) => void>;
const changed = vi.fn();
const json = (data: unknown) => new Response(JSON.stringify({ ok: true, data }));
function dto(id: string, revision = 1): RedactedInferenceConfigurationDto {
	return { id, displayName: id, kind: "custom", identity: { kind: "custom", name: id }, revision,
		parentId: null, path: [], effectiveModel: "test", imagePreviews: { participant: { model: "image" } },
		credential: { mode: "inherit", resolution: { kind: "unavailable", reason: "no_credential" } },
		fields: Object.fromEntries(inferenceEditorFields.map((field) => [field, {
			override: { kind: "inherit" }, effective: null, request: { kind: "value", value: null }, provenance: { unset: null }, adjustment: null,
			inherited: { request: { kind: "value", value: null }, effective: null, provenance: { unset: null }, adjustment: null },
		}])),
	} as unknown as RedactedInferenceConfigurationDto;
}
async function render(id: string) { await act(async () => root.render(<InferenceConfigurationEditorScreen configurationId={id} onInferenceChanged={changed} onNavigate={() => {}} />)); }
async function respond(id: string, revision = 1) { await act(async () => pending.get(`/api/me/inference-configurations/${id}`)!({ configuration: dto(id, revision) })); }
function typeName(value: string) {
	const input = box.querySelector<HTMLInputElement>("#inference-name")!;
	Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value")!.set!.call(input, value);
	input.dispatchEvent(new Event("input", { bubbles: true }));
}
beforeEach(() => {
	(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
	pending = new Map(); changed.mockClear();
	vi.stubGlobal("fetch", (url: string) => new Promise<Response>((resolve) => pending.set(url, (data) => resolve(json(data)))));
	box = document.createElement("div"); document.body.append(box); root = createRoot(box);
});
afterEach(async () => { await act(async () => root.unmount()); box.remove(); vi.unstubAllGlobals(); });
it("ignores an old configuration load after navigation", async () => {
	await render("cfg_A"); await render("cfg_B"); await respond("cfg_B"); await respond("cfg_A");
	expect(box.querySelector("h1")?.textContent).toBe("cfg_BCustom");
});
it("keeps edits typed while a focus refresh is pending", async () => {
	await render("cfg_A"); await respond("cfg_A");
	await act(async () => window.dispatchEvent(new Event("focus")));
	await act(async () => typeName("My unsaved name"));
	await respond("cfg_A");
	expect(box.querySelector<HTMLInputElement>("#inference-name")?.value).toBe("My unsaved name");
});
it("presents a conflict if a focus refresh changes revision under new edits", async () => {
	await render("cfg_A"); await respond("cfg_A");
	await act(async () => window.dispatchEvent(new Event("focus")));
	await act(async () => typeName("My unsaved name"));
	await respond("cfg_A", 2);
	expect(box.querySelector<HTMLInputElement>("#inference-name")?.value).toBe("My unsaved name");
	expect(box.textContent).toContain("now at revision 2");
});
it("ignores a mutation completion after navigating to another configuration", async () => {
	await render("cfg_A"); await respond("cfg_A");
	await act(async () => typeName("Renamed A"));
	await act(async () => [...box.querySelectorAll("button")].find((button) => button.textContent === "Rename")!.click());
	await render("cfg_B"); await respond("cfg_B");
	await act(async () => pending.get("/api/me/inference-configurations/cfg_A/rename")!({ configuration: dto("cfg_A", 2) }));
	expect(box.querySelector("h1")?.textContent).toBe("cfg_BCustom");
	expect(changed).not.toHaveBeenCalled();
});
it("keeps a newer name typed while a rename is pending", async () => {
	await render("cfg_A"); await respond("cfg_A");
	await act(async () => typeName("Submitted name"));
	await act(async () => [...box.querySelectorAll("button")].find((button) => button.textContent === "Rename")!.click());
	await act(async () => typeName("Next name"));
	await act(async () => pending.get("/api/me/inference-configurations/cfg_A/rename")!({ configuration: dto("cfg_A", 2) }));
	expect(box.querySelector<HTMLInputElement>("#inference-name")?.value).toBe("Next name");
});
it("keeps an in-flight save active when a stale-conflict reload is clicked", async () => {
	await render("cfg_A"); await respond("cfg_A");
	await act(async () => box.querySelector<HTMLInputElement>('[aria-label="Override Model"]')!.click());
	const label = [...box.querySelectorAll("label")].find(entry => entry.textContent === "Model")!;
	const input = box.querySelector<HTMLInputElement>(`#${CSS.escape(label.htmlFor)}`)!;
	await act(async () => {
		Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value")!.set!.call(input, "changed-model");
		input.dispatchEvent(new Event("input", { bubbles: true }));
	});
	await act(async () => window.dispatchEvent(new Event("focus")));
	await respond("cfg_A", 2);
	expect(box.textContent).toContain("now at revision 2");
	await act(async () => [...box.querySelectorAll("button")].find(button => button.textContent === "Save changes")!.click());
	const finishSave = pending.get("/api/me/inference-configurations/cfg_A")!;
	const reload = [...box.querySelectorAll("button")].find(button => button.textContent?.includes("Reload saved values"))!;
	expect(reload.disabled).toBe(true);
	await act(async () => reload.click());
	expect(pending.get("/api/me/inference-configurations/cfg_A")).toBe(finishSave);
	await act(async () => finishSave({ configuration: dto("cfg_A", 3) }));
	expect(box.textContent).not.toContain("Saving...");
	expect(box.textContent).not.toContain("now at revision 2");
	expect(changed).toHaveBeenCalledTimes(1);
});

it("loads owner model suggestions when the editor opens and keeps the existing model catalogs", async () => {
	await render("cfg_A");
	const complete = pending.get("/api/me/inference-configurations/model-suggestions")!;
	expect(complete).toBeDefined();
	await respond("cfg_A");
	await act(async () => {
		complete({ models: [" z/model ", " ", "a/model", "a/model", "test"] });
		pending.get("/api/openrouter/image-models")!({ models: [{ id: "image/catalog", name: "Image model" }] });
	});
	const options = [...box.querySelectorAll("datalist")].map((list) =>
		[...list.querySelectorAll("option")].map((option) => option.value));
	expect(options).toContainEqual(["a/model", "test", "z/model"]);
	expect(options).toContainEqual(["image/catalog"]);
});

it("keeps the editor usable when suggestions fail and ignores an earlier editor's suggestions", async () => {
	const suggestions = "/api/me/inference-configurations/model-suggestions";
	const originalFetch = globalThis.fetch;
	vi.stubGlobal("fetch", (input: string, init?: RequestInit) => {
		if (input === suggestions && pending.has(suggestions)) return Promise.resolve(new Response(null, { status: 503 }));
		return originalFetch(input, init);
	});
	await render("cfg_A");
	const old = pending.get(suggestions)!;
	await render("cfg_B");
	await respond("cfg_B");
	await act(async () => old({ models: ["old/model"] }));
	expect(box.querySelector("h1")?.textContent).toBe("cfg_BCustom");
	expect([...box.querySelectorAll("option")].map((option) => option.value)).not.toContain("old/model");
	expect(box.querySelector("[aria-label='Override Model']")).not.toBeNull();
});
