import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import type { RedactedInferenceConfigurationDto } from "@bickr/shared/inference-configuration-owner";
import { InferenceConfigurationEditorScreen } from "./editor";
import { inferenceEditorFields } from "./field-model";

vi.mock("../api", async (importOriginal) => {
	const original = await importOriginal<typeof import("../api")>();
	return {
		...original,
		api: <T,>(path: string, options?: Parameters<typeof original.api>[1]) => {
			if (path.startsWith("/api/openrouter/tool-support")) {
				return new Promise((resolve) => pending.set(path, (data) => resolve({ ok: true, data: data as T } as const)));
			}
			return original.api<T>(path, options);
		},
	};
});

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
async function respondConfiguration(configuration: RedactedInferenceConfigurationDto) {
	await act(async () => pending.get(`/api/me/inference-configurations/${configuration.id}`)!({ configuration }));
}
function visitDto(
	kind: "bot" | "translation" | "world",
	model = "google/lyria-4",
	baseUrl = "https://openrouter.ai/api/v1",
): RedactedInferenceConfigurationDto {
	const configuration = dto("cfg_A");
	if (kind === "bot") Object.assign(configuration, {
		kind, identity: { kind, botId: "bot_A", botHandle: "scout", homeWorldId: "world_A", homeWorldHandle: "main" },
	});
	if (kind === "translation") Object.assign(configuration, { kind, identity: { kind } });
	if (kind === "world") Object.assign(configuration, {
		kind, identity: { kind, worldId: "world_A", worldHandle: "main" },
	});
	configuration.effectiveModel = model;
	Object.assign(configuration.fields.model, {
		override: { kind: "value", value: model }, request: { value: model }, effective: model,
	});
	Object.assign(configuration.fields.model.inherited, { request: { value: model }, effective: model });
	Object.assign(configuration.fields.baseUrl, {
		override: { kind: "value", value: baseUrl }, request: { value: baseUrl }, effective: baseUrl,
	});
	Object.assign(configuration.fields.baseUrl.inherited, { request: { value: baseUrl }, effective: baseUrl });
	return configuration;
}
function typeModel(value: string) {
	const input = [...box.querySelectorAll("label")].find((label) => label.textContent === "Model")!;
	const field = box.querySelector<HTMLInputElement>(`#${CSS.escape(input.htmlFor)}`)!;
	Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value")!.set!.call(field, value);
	field.dispatchEvent(new Event("input", { bubbles: true }));
}
function toolSupportPath(model: string) {
	return `/api/openrouter/tool-support?model=${encodeURIComponent(model)}`;
}
async function advanceToolSupportLookup() {
	await act(async () => {
		vi.advanceTimersByTime(400);
		await Promise.resolve();
	});
}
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
afterEach(async () => { await act(async () => root.unmount()); box.remove(); vi.unstubAllGlobals(); vi.useRealTimers(); });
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


it("ignores a late tool-support answer for an older model and does not block saving", async () => {
	vi.useFakeTimers();
	await render("cfg_A");
	await respondConfiguration(visitDto("bot", "google/lyria-4"));
	await advanceToolSupportLookup();
	const older = pending.get(toolSupportPath("google/lyria-4"))!;
	expect(older).toBeDefined();

	await act(async () => box.querySelector<HTMLInputElement>('[aria-label="Override Model"]')!.click());
	await act(async () => typeModel("google/lyria-3-pro-preview"));
	await advanceToolSupportLookup();
	const newer = pending.get(toolSupportPath("google/lyria-3-pro-preview"))!;
	expect(newer).toBeDefined();
	await act(async () => older({ support: { kind: "unsupported" } }));
	expect(box.querySelector(".inference-field-warning")).toBeNull();
	await act(async () => newer({ support: { kind: "unsupported" } }));
	expect(box.querySelector(".inference-field-warning")?.textContent).toBe(
		"No available provider of google/lyria-3-pro-preview supports tools. Participants need tools for visits, so they cannot use this model. Choose another model.",
	);
	expect(box.querySelector(".inference-field-warning")?.getAttribute("role")).toBe("status");
	expect([...box.querySelectorAll("button")].find((button) => button.textContent === "Save changes")?.disabled).toBe(false);
});

it("does not look up or warn about a model on a custom provider base URL", async () => {
	vi.useFakeTimers();
	await render("cfg_A");
	await respondConfiguration(visitDto("bot", "google/lyria-4", "https://inference.example.com/v1"));
	await advanceToolSupportLookup();
	expect([...pending.keys()].some((path) => path.startsWith("/api/openrouter/tool-support"))).toBe(false);
	expect(box.querySelector(".inference-field-warning")).toBeNull();
});

it("uses the saved effective OpenRouter URL for a saved account-default draft", async () => {
	vi.useFakeTimers();
	const configuration = visitDto("bot");
	Object.assign(configuration.fields.baseUrl, { override: { kind: "account_default" } });
	await render("cfg_A");
	await respondConfiguration(configuration);
	await advanceToolSupportLookup();
	await act(async () => pending.get(toolSupportPath("google/lyria-4"))!({ support: { kind: "unsupported" } }));
	expect(box.querySelector(".inference-field-warning")).not.toBeNull();
});

it("does not look up an unsaved change to account default", async () => {
	vi.useFakeTimers();
	await render("cfg_A");
	await respondConfiguration(visitDto("bot"));
	await act(async () => {
		const select = box.querySelector<HTMLSelectElement>('[aria-label="Base URL explicit state"]')!;
		select.value = "account_default";
		select.dispatchEvent(new Event("change", { bubbles: true }));
	});
	await advanceToolSupportLookup();
	expect([...pending.keys()].some((path) => path.startsWith("/api/openrouter/tool-support"))).toBe(false);
	expect(box.querySelector(".inference-field-warning")).toBeNull();
});

it("does not look up a saved account-default draft with a custom account URL", async () => {
	vi.useFakeTimers();
	const configuration = visitDto("bot", "google/lyria-4", "https://inference.example.com/v1");
	Object.assign(configuration.fields.baseUrl, { override: { kind: "account_default" } });
	await render("cfg_A");
	await respondConfiguration(configuration);
	await advanceToolSupportLookup();
	expect([...pending.keys()].some((path) => path.startsWith("/api/openrouter/tool-support"))).toBe(false);
	expect(box.querySelector(".inference-field-warning")).toBeNull();
});

it("stops warning after the owner changes a direct model without tools to an inherited model with tools", async () => {
	vi.useFakeTimers();
	const configuration = visitDto("bot", "google/lyria-4");
	Object.assign(configuration.fields.model.inherited, { effective: "example/tools" });
	await render("cfg_A");
	await respondConfiguration(configuration);
	await advanceToolSupportLookup();
	await act(async () => pending.get(toolSupportPath("google/lyria-4"))!({ support: { kind: "unsupported" } }));
	expect(box.querySelector(".inference-field-warning")).not.toBeNull();
	await act(async () => box.querySelector<HTMLInputElement>('[aria-label="Override Model"]')!.click());
	await advanceToolSupportLookup();
	await act(async () => pending.get(toolSupportPath("example/tools"))!({ support: { kind: "supported" } }));
	expect(box.querySelector(".inference-field-warning")).toBeNull();
});

it("starts warning after the owner changes a direct model with tools to an inherited model without tools", async () => {
	vi.useFakeTimers();
	const configuration = visitDto("bot", "example/tools");
	Object.assign(configuration.fields.model.inherited, { effective: "google/lyria-4" });
	await render("cfg_A");
	await respondConfiguration(configuration);
	await advanceToolSupportLookup();
	await act(async () => pending.get(toolSupportPath("example/tools"))!({ support: { kind: "supported" } }));
	expect(box.querySelector(".inference-field-warning")).toBeNull();
	await act(async () => box.querySelector<HTMLInputElement>('[aria-label="Override Model"]')!.click());
	await advanceToolSupportLookup();
	await act(async () => pending.get(toolSupportPath("google/lyria-4"))!({ support: { kind: "unsupported" } }));
	expect(box.querySelector(".inference-field-warning")).not.toBeNull();
});

it("starts warning after the owner changes a direct custom URL to an inherited OpenRouter URL", async () => {
	vi.useFakeTimers();
	const configuration = visitDto("bot", "google/lyria-4", "https://inference.example.com/v1");
	Object.assign(configuration.fields.baseUrl.inherited, { effective: "https://openrouter.ai/api/v1" });
	await render("cfg_A");
	await respondConfiguration(configuration);
	await advanceToolSupportLookup();
	expect([...pending.keys()].some((path) => path.startsWith("/api/openrouter/tool-support"))).toBe(false);
	expect(box.querySelector(".inference-field-warning")).toBeNull();
	await act(async () => box.querySelector<HTMLInputElement>('[aria-label="Override Base URL"]')!.click());
	await advanceToolSupportLookup();
	await act(async () => pending.get(toolSupportPath("google/lyria-4"))!({ support: { kind: "unsupported" } }));
	expect(box.querySelector(".inference-field-warning")).not.toBeNull();
});

it("stops warning after the owner changes a direct OpenRouter URL to an inherited custom URL", async () => {
	vi.useFakeTimers();
	const configuration = visitDto("bot");
	Object.assign(configuration.fields.baseUrl.inherited, { effective: "https://inference.example.com/v1" });
	await render("cfg_A");
	await respondConfiguration(configuration);
	await advanceToolSupportLookup();
	await act(async () => pending.get(toolSupportPath("google/lyria-4"))!({ support: { kind: "unsupported" } }));
	expect(box.querySelector(".inference-field-warning")).not.toBeNull();
	const requestCount = [...pending.keys()].filter((path) => path.startsWith("/api/openrouter/tool-support")).length;
	await act(async () => box.querySelector<HTMLInputElement>('[aria-label="Override Base URL"]')!.click());
	await advanceToolSupportLookup();
	expect([...pending.keys()].filter((path) => path.startsWith("/api/openrouter/tool-support"))).toHaveLength(requestCount);
	expect(box.querySelector(".inference-field-warning")).toBeNull();
});

it("uses consistent data for a model already saved as inherit", async () => {
	vi.useFakeTimers();
	const configuration = visitDto("bot", "google/lyria-4");
	Object.assign(configuration.fields.model, { override: { kind: "inherit" }, effective: "google/lyria-4" });
	Object.assign(configuration.fields.model.inherited, { effective: "google/lyria-4" });
	await render("cfg_A");
	await respondConfiguration(configuration);
	await advanceToolSupportLookup();
	await act(async () => pending.get(toolSupportPath("google/lyria-4"))!({ support: { kind: "unsupported" } }));
	expect(box.querySelector(".inference-field-warning")).not.toBeNull();
});

it("names the saved direct model in the warning beside its fallback note", async () => {
	vi.useFakeTimers();
	const configuration = visitDto("bot", "google/lyria-4");
	configuration.effectiveModel = "openrouter/free";
	Object.assign(configuration.fields.model, {
		effective: "openrouter/free",
		adjustment: { kind: "model_fell_back", requestedModel: "google/lyria-4", effectiveModel: "openrouter/free" },
	});
	await render("cfg_A");
	await respondConfiguration(configuration);
	await advanceToolSupportLookup();
	await act(async () => pending.get(toolSupportPath("google/lyria-4"))!({ support: { kind: "unsupported" } }));
	expect(box.querySelector(".inference-field-adjustment")?.textContent).toBe(
		"google/lyria-4 cannot use the resolved provider credential, so openrouter/free is in effect.",
	);
	expect(box.querySelector(".inference-field-warning")?.textContent).toBe(
		"No available provider of google/lyria-4 supports tools. Participants need tools for visits, so they cannot use this model. Choose another model.",
	);
});

it.each(["translation", "world"] as const)("does not look up or warn about the %s model role", async (kind) => {
	vi.useFakeTimers();
	await render("cfg_A");
	await respondConfiguration(visitDto(kind));
	await advanceToolSupportLookup();
	expect([...pending.keys()].some((path) => path.startsWith("/api/openrouter/tool-support"))).toBe(false);
	expect(box.querySelector(".inference-field-warning")).toBeNull();
});

it.each(["supported", "unknown"] as const)("shows no warning for a %s tool-support answer", async (kind) => {
	vi.useFakeTimers();
	await render("cfg_A");
	await respondConfiguration(visitDto("bot"));
	await advanceToolSupportLookup();
	await act(async () => pending.get(toolSupportPath("google/lyria-4"))!({ support: { kind } }));
	expect(box.querySelector(".inference-field-warning")).toBeNull();
});


it("loads every custom configuration page and saves the selected fallback without a JSON control", async () => {
	const base = "/api/me/inference-configurations";
	const patchRequests: unknown[] = [];
	const originalFetch = globalThis.fetch;
	vi.stubGlobal("fetch", (url: string, init?: RequestInit) => {
		if (url === `${base}/cfg_A` && init?.method === "PATCH") patchRequests.push(JSON.parse(String(init.body)));
		return originalFetch(url, init);
	});
	await render("cfg_A");
	const configuration = dto("cfg_A");
	configuration.path = [{ id: "cfg_A", kind: "custom", identity: { kind: "custom", name: "Self" }, displayName: "Self", revision: 1 }];
	await respondConfiguration(configuration);
	await act(async () => pending.get(`${base}?section=custom`)!({
		configurations: { items: [{ id: "cfg_A", displayName: "Self" }], nextCursor: "next" },
	}));
	await act(async () => pending.get(`${base}?section=custom&cursor=next`)!({
		configurations: { items: [{ id: "cfg_B", displayName: "Local summaries" }], nextCursor: null },
	}));
	const select = (label: string) => {
		const field = [...box.querySelectorAll("label")].find(item => item.textContent === label)!;
		return box.querySelector<HTMLSelectElement>(`#${CSS.escape(field.htmlFor)}`)!;
	};
	const choose = async (label: string, value: string) => act(async () => {
		const field = select(label);
		field.value = value;
		field.dispatchEvent(new Event("change", { bubbles: true }));
	});
	expect(select("Fallback for summaries").value).toBe("inherit");
	await choose("Fallback for summaries", "off");
	expect(box.textContent).toContain("From this configuration · Off");
	await choose("Fallback for summaries", "configuration");
	expect([...select("Configuration").options].map(option => option.value)).toEqual(["", "cfg_B"]);
	await choose("Configuration", "cfg_B");
	const target = dto("cfg_B");
	Object.assign(target.fields.model, { effective: "local/unknown" });
	Object.assign(target.fields.baseUrl, { effective: "https://summary.example/v1" });
	await respondConfiguration(target);
	expect(box.textContent).toContain("Bickr cannot verify this model’s context limit. Enter a window size.");
	const windowLabel = [...box.querySelectorAll("label")].find(item => item.textContent === "Summary window (tokens)")!;
	await act(async () => {
		const input = box.querySelector<HTMLInputElement>(`#${CSS.escape(windowLabel.htmlFor)}`)!;
		Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value")!.set!.call(input, "64000");
		input.dispatchEvent(new Event("input", { bubbles: true }));
	});
	await act(async () => [...box.querySelectorAll("button")].find(button => button.textContent === "Save changes")!.click());
	expect(patchRequests).toEqual([expect.objectContaining({
		overrides: { compactionFallback: { kind: "value", value: { kind: "configuration", configurationId: "cfg_B", contextWindowTokens: 64_000 } } },
	})]);
});

it("opens a configuration from a runtime that omits the fallback field", async () => {
	await render("cfg_A");
	const configuration = dto("cfg_A");
	Reflect.deleteProperty(configuration.fields, "compactionFallback");
	await respondConfiguration(configuration);
	expect(box.querySelector("h1")?.textContent).toBe("cfg_ACustom");
	expect(box.textContent).not.toContain("Fallback for summaries");
});
