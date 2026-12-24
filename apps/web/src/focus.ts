import type { FocusEvent } from "react";

export function scrollFocusedTableRow(event: FocusEvent<HTMLElement>): void {
	if (event.target instanceof Element) {
		event.target.closest("tbody tr")?.scrollIntoView({ block: "nearest" });
	}
}
