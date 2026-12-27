import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import type { NotificationSummaryView } from "../notifications/state";
import { NotificationBell } from "./index";

/**
 * The drawer is closed until the bell is clicked, so static markup cannot see
 * the Mark all read control. This opens it.
 */

let container: HTMLDivElement;
let root: Root;

function renderBell(unreadCount: NotificationSummaryView["unreadCount"]): void {
	act(() => {
		root.render(
			<NotificationBell
				notifications={{ unreadCount, notifications: [] }}
				onDismissNotification={async () => true}
				onMarkAllRead={() => undefined}
				onOpenNotification={() => undefined}
				onRefresh={() => undefined}
			/>,
		);
	});
}

async function openBell(): Promise<void> {
	const button = container.querySelector<HTMLButtonElement>("button.notify");
	expect(button).not.toBeNull();
	if (button!.getAttribute("aria-expanded") === "true") {
		return;
	}
	await act(async () => {
		button!.click();
	});
}

function markAllRead(): HTMLButtonElement {
	const found = [...container.querySelectorAll("button")].find((button) => button.textContent?.trim() === "Mark all read");
	expect(found, "Mark all read").toBeDefined();
	return found as HTMLButtonElement;
}

beforeEach(() => {
	(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
	container = document.createElement("div");
	document.body.appendChild(container);
	root = createRoot(container);
});

afterEach(() => {
	act(() => {
		root.unmount();
	});
	container.remove();
	(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = false;
});

describe("notification bell", () => {
	it("disables mark all read at zero and leaves it enabled when the count is capped", async () => {
		renderBell(0);
		expect(container.querySelector(".notify-badge")).toBeNull();
		await openBell();
		expect(markAllRead().disabled).toBe(true);

		renderBell("capped");
		expect(container.querySelector(".notify-badge")?.textContent).toBe("99+");
		expect(container.querySelector("button.notify")?.className).toContain("active");
		await openBell();
		expect(markAllRead().disabled).toBe(false);
	});
});
