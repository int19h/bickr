import { createRoot } from "react-dom/client";
import { act } from "react";
import { afterEach, describe, expect, it, vi } from "vitest";
import { scrollFocusedTableRow } from "./focus";

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

afterEach(() => {
	document.body.replaceChildren();
	vi.restoreAllMocks();
});

describe("scrollFocusedTableRow", () => {
	it("scrolls the whole tbody row into view when a control receives focus", () => {
		const scrollIntoView = vi.spyOn(HTMLElement.prototype, "scrollIntoView").mockImplementation(() => undefined);
		const host = document.createElement("div");
		document.body.append(host);
		act(() => createRoot(host).render(
			<div onFocusCapture={scrollFocusedTableRow}>
				<table><tbody><tr><td><input aria-label="Choose" type="checkbox" /></td></tr></tbody></table>
			</div>,
		));
		act(() => host.querySelector("input")?.focus());
		expect(scrollIntoView).toHaveBeenCalledWith({ block: "nearest" });
	});
});
