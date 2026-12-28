import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, expect, it } from "vitest";
import { openRouterWebFetchDefaults } from "@bickr/shared/model";
import { toolDraftFromSettings } from "../screens/bots/bot-drafts";
import { OpenRouterServerToolFields } from "./openrouter-tool-fields";

let container: HTMLDivElement;
let root: Root;

beforeEach(() => {
	container = document.createElement("div");
	root = createRoot(container);
	const draft = toolDraftFromSettings({ openRouter: { webSearch: { enabled: true }, webFetch: { enabled: true } } });
	act(() => root.render(<OpenRouterServerToolFields available draft={draft} onChange={() => {}} />));
});
afterEach(() => act(() => root.unmount()));

function group(title: string): HTMLFieldSetElement {
	return [...container.querySelectorAll("fieldset")].find((item) => item.querySelector(".tool-group-title")?.textContent === title)!;
}

function control(title: string, label: string): HTMLInputElement | HTMLSelectElement {
	const field = [...group(title).querySelectorAll(".field")].find((item) => item.querySelector("label")?.textContent === label)!;
	return field.querySelector<HTMLInputElement | HTMLSelectElement>("input, select, textarea")!;
}

it("shows the web fetch values that apply when the owner sets none", () => {
	const engine = control("Web Fetch", "Engine") as HTMLSelectElement;
	expect(engine.value).toBe("");
	expect(engine.selectedOptions[0]?.textContent).toBe(`default (${openRouterWebFetchDefaults.engine})`);
	expect(control("Web Fetch", "Max content tokens").getAttribute("placeholder")).toBe(`default (${openRouterWebFetchDefaults.maxContentTokens})`);
});

it("does not show an unsent value as the current one", () => {
	for (const label of ["Max results", "Max total results"]) expect(control("Web Search", label).getAttribute("placeholder")).toBe("default");
	expect(control("Web Fetch", "Max uses").getAttribute("placeholder")).toBe("default");
	const examples = [...container.querySelectorAll("[placeholder]")].map((item) => item.getAttribute("placeholder")!).filter((text) => !text.startsWith("default"));
	expect(examples.length).toBeGreaterThan(0);
	expect(examples.filter((text) => !text.startsWith("e.g. "))).toEqual([]);
});
