import { useState } from "react";
import { StrictMode, act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
	localizedText,
	maxSpotlightSendBots,
	publicWorldListSummary,
	type OwnedBotListItem,
	type ForumSummary,
	type LanguageTag,
	type SpotlightDeliveryResult,
	type SpotlightTickPendingReason,
} from "@bickr/shared/model";
import { maxSpotlightFocusLength } from "@bickr/shared/validation";
import { ToastContext } from "../../ui";
import type { ParticipantListRead } from "../../participant-list-read";
import type { WorldView } from "../../components/content";
import { SpotlightPanel } from "./spotlight-panel";

/**
 * The panel as a sequence of renders: a send is a run with its own progress,
 * its own snapshot of the selection, and a retry that must exclude whoever the
 * run already reached. Only a real render loop can tell those states apart.
 */

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

const language = "en" as LanguageTag;
const now = "2026-08-16T12:00:00.000Z";

const world: WorldView = {
	...publicWorldListSummary({
		id: "wld_spot",
		handle: "spot",
		language,
		name: localizedText("Spot", language),
		description: localizedText("A world.", language),
		prompt: localizedText("Prompt.", language),
		recurringPromptEnabled: false,
		recurringPrompt: localizedText("", language),
		initialBotNotification: localizedText("Welcome.", language),
		createdByUserId: "usr_owner",
		createdAt: now,
		updatedAt: now,
	}, { forumCount: 1, botCount: 1 }),
	bannerIdx: 0,
	isMine: true,
	myBotCount: 1,
};

const forum: ForumSummary = {
	id: "frm_spot",
	worldId: world.id,
	worldHandle: world.handle,
	handle: "general",
	language,
	description: localizedText("Discussion.", language),
	createdByUserId: world.createdByUserId,
	readOnly: false,
	createdAt: now,
	updatedAt: now,
};

function bot(index: number): OwnedBotListItem {
	const handle = `bot-${String(index).padStart(2, "0")}`;
	return {
		id: `bot_${index}`,
		homeWorldId: world.id,
		homeWorldHandle: world.handle,
		handle,
		language,
		displayName: localizedText(`Bot ${index}`, language),
		shortBio: localizedText("A participant.", language),
		ownerUserId: world.createdByUserId,
		tick: "enabled",
		linkedSourceBotId: null,
		lastActiveAt: now,
		createdAt: now,
		updatedAt: now,
	} as unknown as OwnedBotListItem;
}

type SendCall = {
	botIds: string[];
	spotlightId?: string;
	autoStartTick?: boolean;
	focusText?: string;
};

type FetchHarness = {
	calls: SendCall[];
	/** Resolves the request that is waiting, so a test can observe mid-run state. */
	release(): void;
};

function stubFetch(
	respond: (call: SendCall, index: number) => { spotlightId?: string; deliveries: SpotlightDeliveryResult[] } | "error",
	options: { hold?: boolean } = {},
): FetchHarness {
	const calls: SendCall[] = [];
	const waiting: Array<() => void> = [];
	globalThis.fetch = (async (_input: RequestInfo | URL, init?: RequestInit) => {
		const body = JSON.parse(String(init?.body)) as SendCall;
		const index = calls.length;
		calls.push(body);
		if (options.hold) {
			await new Promise<void>((resolve) => waiting.push(resolve));
		}
		const answer = respond(body, index);
		if (answer === "error") {
			return new Response(JSON.stringify({ ok: false, error: "server_error", message: "Delivery service is down." }), {
				status: 500,
				headers: { "content-type": "application/json" },
			});
		}
		return new Response(
			JSON.stringify({
				ok: true,
				data: { spotlightId: answer.spotlightId ?? `spt_${index}`, deliveries: answer.deliveries },
			}),
			{ status: 200, headers: { "content-type": "application/json" } },
		);
	}) as typeof fetch;
	return {
		calls,
		release: () => {
			for (const resolve of waiting.splice(0, waiting.length)) {
				resolve();
			}
		},
	};
}

let mounted: { container: HTMLElement; root: Root } | null = null;
const toasts: string[] = [];
let cleared = 0;

beforeEach(() => {
	toasts.length = 0;
	cleared = 0;
	window.localStorage.clear();
});

afterEach(() => {
	if (mounted) {
		const { container, root } = mounted;
		act(() => root.unmount());
		container.remove();
		mounted = null;
	}
	vi.unstubAllGlobals();
	vi.restoreAllMocks();
});

/** These replace a prop of the mounted panel, as its page does. */
let setInitialFocusText: (text: string) => void = () => {};
let setOwnedBotsRead: (read: ParticipantListRead) => void = () => {};

function mountPanel(
	bots: OwnedBotListItem[],
	initialFocusText = "",
	project: () => OwnedBotListItem[] | Promise<OwnedBotListItem[]> = () => bots,
	commentIds = ["cmt_one"],
): void {
	function Harness() {
		const [focusSeed, setFocusSeed] = useState(initialFocusText);
		const [read, setRead] = useState<ParticipantListRead>({ kind: "current" });
		setInitialFocusText = setFocusSeed;
		setOwnedBotsRead = setRead;
		const [rows, setRows] = useState(bots);
		return <SpotlightPanel
			commentIds={commentIds}
			forum={forum}
			initialFocusText={focusSeed}
			onClear={() => { cleared += 1; }}
			ownedBots={rows}
			ownedBotsRead={read}
			onReadOwnedBots={async () => { const current = await project(); setRows(current); return current; }}
			targetType="comments"
			threadId="thr_one"
			threadIds={[]}
			world={world}
		/>;
	}
	const container = document.createElement("div");
	document.body.append(container);
	const root = createRoot(container);
	mounted = { container, root };
	act(() => {
		root.render(
			<StrictMode>
				<ToastContext.Provider value={{ push: (message) => toasts.push(String(message)) }}>
					<Harness />
				</ToastContext.Provider>
			</StrictMode>,
		);
	});
}

function container(): HTMLElement {
	if (!mounted) {
		throw new Error("nothing is mounted");
	}
	return mounted.container;
}

function checkboxes(): HTMLInputElement[] {
	return [...container().querySelectorAll<HTMLInputElement>(".bot-pick-row .cb")];
}

function clickText(text: string): void {
	const target = [...container().querySelectorAll("button")].find((button) => button.textContent?.includes(text));
	if (!target) {
		throw new Error(`no button matching ${text}`);
	}
	act(() => {
		target.click();
	});
}

function button(text: string): HTMLButtonElement | undefined {
	return [...container().querySelectorAll("button")].find((candidate) => candidate.textContent === text);
}

function expectSendDisabled(disabled: boolean): void {
	expect([button("React")?.disabled, button("Queue")?.disabled]).toEqual([disabled, disabled]);
}

function typeFocus(text: string): void {
	const textarea = container().querySelector<HTMLTextAreaElement>("textarea")!;
	act(() => {
		Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, "value")!.set!.call(textarea, text);
		textarea.dispatchEvent(new Event("input", { bubbles: true }));
	});
}

async function settle(): Promise<void> {
	await act(async () => {
		await Promise.resolve();
		await Promise.resolve();
		await Promise.resolve();
	});
}

const started = (botId: string): SpotlightDeliveryResult => ({
	status: "tick_started",
	botId,
	injectionId: `inj_${botId}`,
});

const pending = (botId: string, reason: SpotlightTickPendingReason): SpotlightDeliveryResult => ({
	status: "tick_pending",
	botId,
	injectionId: `inj_${botId}`,
	reason,
});

const alreadyDelivered = (botId: string): SpotlightDeliveryResult => ({ status: "already_delivered", botId });

describe("Spotlight panel", () => {
	const sentToast = "Spotlight sent to 1 bot.";
	const queuedToast = "Spotlight queued for 1 bot.";

	// The outcomes that the server can answer with for each mode.
	it.each<{ label: string; autoStartTick: boolean; toast: string; outcome: string; deliver: (botId: string) => SpotlightDeliveryResult }>([
		{ label: "React", autoStartTick: true, toast: sentToast, outcome: "tick_started", deliver: started },
		{ label: "React", autoStartTick: true, toast: sentToast, outcome: "tick_pending", deliver: (botId) => pending(botId, "queued_behind_run") },
		{ label: "React", autoStartTick: true, toast: "1 bot already had the spotlight.", outcome: "already_delivered", deliver: alreadyDelivered },
		{ label: "Queue", autoStartTick: false, toast: queuedToast, outcome: "tick_pending", deliver: (botId) => pending(botId, "deferred") },
		{ label: "Queue", autoStartTick: false, toast: "1 bot already had the spotlight.", outcome: "already_delivered", deliver: alreadyDelivered },
	])("$label sends autoStartTick $autoStartTick and reports $outcome in the toast", async ({ label, autoStartTick, toast, deliver }) => {
		const harness = stubFetch((call) => ({ deliveries: call.botIds.map(deliver) }));
		mountPanel([bot(1)]);
		clickText("Select all");
		expect(container().querySelector(".leftnote")?.textContent).toBe("1 bot selected.");
		clickText(label);
		await settle();
		expect(harness.calls.map((call) => call.autoStartTick)).toEqual([autoStartTick]);
		expect(toasts).toEqual([toast]);
		expect(cleared).toBe(1);
	});

	it.each([
		{ first: "React", retry: "React", modes: [true, true], toast: "Spotlight sent to 1 bot." },
		{ first: "React", retry: "Queue", modes: [true, false], toast: "Spotlight queued for 1 bot." },
		{ first: "Queue", retry: "React", modes: [false, true], toast: "Spotlight sent to 1 bot." },
		{ first: "Queue", retry: "Queue", modes: [false, false], toast: "Spotlight queued for 1 bot." },
	])("retries a failed $first with $retry under the same run", async ({ first, retry, modes, toast }) => {
		const harness = stubFetch((call, index) => ({
			deliveries: call.botIds.map((botId) =>
				index === 0 ? { status: "not_injected", botId, cause: "timeout", message: "No answer." }
				: call.autoStartTick ? started(botId)
				: pending(botId, "deferred"),
			),
		}));
		mountPanel([bot(1)]);
		clickText("Select all");
		clickText(first);
		await settle();
		expect(button("Retry")).toBeUndefined();
		expectSendDisabled(false);
		toasts.length = 0;
		clickText(retry);
		await settle();
		expect(harness.calls.map((call) => call.autoStartTick)).toEqual(modes);
		expect(harness.calls[0]?.spotlightId).toMatch(/^spt_[0-9a-f-]{36}$/);
		expect(harness.calls[1]?.spotlightId).toBe(harness.calls[0]?.spotlightId);
		expect(toasts).toEqual([toast]);
	});

	it("scrolls the whole bot row into view for keyboard focus", () => {
		const scrollIntoView = vi.spyOn(HTMLElement.prototype, "scrollIntoView").mockImplementation(() => undefined);
		mountPanel([bot(1)]);
		const checkbox = checkboxes()[0]!;
		const matches = vi.spyOn(checkbox, "matches").mockImplementation((selector) => selector === ":focus-visible");
		scrollIntoView.mockClear();
		const event = new FocusEvent("focusin", { bubbles: true, cancelable: true });
		event.preventDefault();
		act(() => checkbox.dispatchEvent(event));
		expect(matches).toHaveBeenCalledWith(":focus-visible");
		expect(scrollIntoView).toHaveBeenCalledWith({ block: "nearest" });
		expect(scrollIntoView.mock.instances).toEqual([checkbox.closest("label")]);
	});

	it("does not scroll the bot row for pointer focus", () => {
		const scrollIntoView = vi.spyOn(HTMLElement.prototype, "scrollIntoView").mockImplementation(() => undefined);
		mountPanel([bot(1)]);
		const checkbox = checkboxes()[0]!;
		const matches = vi.spyOn(checkbox, "matches").mockReturnValue(false);
		const event = new FocusEvent("focusin", { bubbles: true, cancelable: true });
		event.preventDefault();
		act(() => checkbox.dispatchEvent(event));
		expect(matches).toHaveBeenCalledWith(":focus-visible");
		expect(scrollIntoView).not.toHaveBeenCalled();
	});

	it("disables both buttons until a participant is selected", () => {
		mountPanel([bot(1)]);
		expectSendDisabled(true);
		clickText("Select all");
		expectSendDisabled(false);
	});

	it("disables both buttons when nothing is targeted", () => {
		mountPanel([bot(1)], "", undefined, []);
		clickText("Select all");
		expectSendDisabled(true);
	});

	it.each<ParticipantListRead>([
		{ kind: "pending" },
		{ kind: "stale" },
		{ kind: "denied" },
		{ kind: "failed", message: "No answer." },
	])("disables both buttons while the participant list is $kind", (read) => {
		mountPanel([bot(1)]);
		clickText("Select all");
		expectSendDisabled(false);
		act(() => setOwnedBotsRead(read));
		expectSendDisabled(true);
	});

	it("disables both buttons and the focus text while it checks the recipients", async () => {
		const harness = stubFetch((call) => ({ deliveries: call.botIds.map(started) }));
		let answer: (rows: OwnedBotListItem[]) => void = () => {};
		mountPanel([bot(1)], "", () => new Promise((resolve) => { answer = resolve; }));
		clickText("Select all");
		clickText("Queue");
		expectSendDisabled(true);
		expect(container().querySelector("textarea")?.disabled).toBe(true);
		answer([bot(1)]);
		await settle();
		expect(harness.calls).toHaveLength(1);
	});

	// jsdom has no layout. The box takes its height from this copy of the text.
	it("sizes the focus text box from its text, or from the hint when it is empty", () => {
		mountPanel([bot(1)]);
		const textarea = container().querySelector("textarea")!;
		const sizingText = () => container().querySelector(".spot-focus")?.getAttribute("data-sizing-text");
		expect(textarea.placeholder).toBe("Injected thought in first person.");
		expect(sizingText()).toBe(textarea.placeholder);
		act(() => setInitialFocusText("A quote\nselected later"));
		expect(textarea.value).toBe("A quote\nselected later");
		expect(sizingText()).toBe(textarea.value);
		typeFocus("Short");
		expect(sizingText()).toBe("Short");
		typeFocus("");
		expect(sizingText()).toBe(textarea.placeholder);
	});

	/**
	 * A text box with a 10 px scrollbar, as a browser lays it out: the scrollbar
	 * goes only when the text is laid out without it. The copy of the text gives
	 * the wrapper its height, up to a maximum of 85.2 px.
	 */
	function layOutWithScrollbar(textarea: HTMLTextAreaElement, copyHeight: number): { scrollbar: boolean } {
		const layout = { scrollbar: true };
		Object.defineProperties(textarea, {
			offsetWidth: { get: () => 350 },
			clientLeft: { get: () => 1 },
			clientWidth: { get: () => (layout.scrollbar ? 338 : 348) },
			scrollHeight: {
				get: () => {
					if (textarea.style.overflowY === "hidden") layout.scrollbar = false;
					return 100;
				},
			},
		});
		vi.spyOn(textarea.parentElement!, "getBoundingClientRect").mockReturnValue(new DOMRect(0, 0, 350, copyHeight));
		vi.spyOn(window, "getComputedStyle").mockImplementation((element, pseudo) => {
			expect([element, pseudo]).toEqual([textarea.parentElement, "::after"]);
			return { maxHeight: "85.2px" } as CSSStyleDeclaration;
		});
		return layout;
	}

	it("removes a scrollbar that the focus text no longer needs", () => {
		mountPanel([bot(1)], "A longer text");
		const textarea = container().querySelector("textarea")!;
		const layout = layOutWithScrollbar(textarea, 81);
		typeFocus("Three lines");
		expect(layout.scrollbar).toBe(false);
		expect(textarea.style.overflowY).toBe("");
	});

	it("does not touch a scrollbar that the focus text needs", () => {
		mountPanel([bot(1)], "A longer text");
		const layout = layOutWithScrollbar(container().querySelector("textarea")!, 85.1875);
		typeFocus("A longer text.");
		expect(layout.scrollbar).toBe(true);
	});

	it("removes an unneeded scrollbar after the size changes without a text change", () => {
		const observed = new Map<Element, () => void>();
		vi.stubGlobal("ResizeObserver", class {
			readonly callback: () => void;
			constructor(callback: () => void) { this.callback = callback; }
			observe(element: Element) { observed.set(element, this.callback); }
			disconnect() {}
		});
		mountPanel([bot(1)], "A longer text");
		const layout = layOutWithScrollbar(container().querySelector("textarea")!, 81);
		observed.get(container().querySelector(".spot-focus")!)!();
		expect(layout.scrollbar).toBe(false);
	});

	it("shows the focus limit and sends all 5000 characters without trimming", async () => {
		const focus = ` ${"x".repeat(maxSpotlightFocusLength - 6)} end `;
		const harness = stubFetch((call) => ({ deliveries: call.botIds.map(started) }));
		mountPanel([bot(1)], focus);
		const textarea = container().querySelector<HTMLTextAreaElement>("textarea")!;
		expect(textarea.maxLength).toBe(maxSpotlightFocusLength);
		expect(textarea.value).toBe(focus);
		expect(container().textContent).toContain("5000 / 5000 characters");
		clickText("Select all");
		clickText("React");
		await settle();
		expect(harness.calls[0]?.focusText).toBe(focus);
	});

	it("keeps an overlength selected quote visible and blocks send until corrected", async () => {
		const harness = stubFetch((call) => ({ deliveries: call.botIds.map(started) }));
		const focus = "x".repeat(maxSpotlightFocusLength + 1);
		mountPanel([bot(1)], focus);
		clickText("Select all");
		const textarea = container().querySelector<HTMLTextAreaElement>("textarea")!;
		expect(textarea.value).toBe(focus);
		expect(textarea.getAttribute("aria-invalid")).toBe("true");
		expect(container().textContent).toContain("5001 / 5000 characters");
		expect(container().querySelector('[role="alert"]')?.textContent).toContain("Shorten it");
		expectSendDisabled(true);
		clickText("React");
		clickText("Queue");
		expect(harness.calls).toHaveLength(0);
		typeFocus("Corrected focus");
		expectSendDisabled(false);
		expect(textarea.getAttribute("aria-invalid")).toBe("false");
		clickText("React");
		await settle();
		expect(harness.calls[0]?.focusText).toBe("Corrected focus");
	});

	it.each(["paused", "unknown"] as const)("rechecks selected recipients that become %s", async (tick) => {
		const first = bot(1);
		const second = bot(2);
		let fresh = [first, second];
		const harness = stubFetch((call) => ({ deliveries: call.botIds.map(started) }));
		mountPanel(fresh, "Keep this focus", () => fresh);
		clickText("Select all");
		fresh = [{ ...first, tick }, second];
		clickText("React");
		await settle();
		expect(harness.calls).toHaveLength(0);
		expect(checkboxes().map((box) => box.checked)).toEqual([true, true]);
		expect(container().textContent).toContain("The available targets changed.");
		expect(container().querySelector("textarea")?.value).toBe("Keep this focus");
		clickText("React");
		await settle();
		expect(harness.calls.map((call) => call.botIds)).toEqual([[second.id]]);
	});

	it("retains the paused selection through a refresh and sends only after a new click", async () => {
		const first = bot(1);
		let fresh: OwnedBotListItem[] = [first];
		const harness = stubFetch((call) => ({ deliveries: call.botIds.map(started) }));
		mountPanel(fresh, "", () => fresh);
		clickText("Select all");
		fresh = [{ ...first, tick: "paused" }];
		clickText("React");
		await settle();
		fresh = [first];
		clickText("Refresh");
		await settle();
		expect(harness.calls).toHaveLength(0);
		expect(checkboxes()[0]?.checked).toBe(true);
		clickText("React");
		await settle();
		expect(harness.calls[0]?.botIds).toEqual([first.id]);
	});

	it("selects and unselects the participants the filter currently shows", () => {
		mountPanel([bot(1), bot(2), bot(3)]);

		clickText("Select all (3)");
		expect(checkboxes().every((box) => box.checked)).toBe(true);

		const search = container().querySelector<HTMLInputElement>(".spot-search .input");
		act(() => {
			if (search) {
				Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value")?.set?.call(search, "Bot 2");
				search.dispatchEvent(new Event("input", { bubbles: true }));
			}
		});
		expect(checkboxes()).toHaveLength(1);

		// Acting on the visible set alone: unselecting the one match must not
		// disturb the two the filter is hiding.
		clickText("Unselect all (1)");
		act(() => {
			if (search) {
				Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value")?.set?.call(search, "");
				search.dispatchEvent(new Event("input", { bubbles: true }));
			}
		});
		expect(checkboxes().map((box) => box.checked)).toEqual([true, false, true]);
	});

	it("splits a selection above the cap into consecutive batches sharing one run", async () => {
		const bots = Array.from({ length: maxSpotlightSendBots + 2 }, (_, index) => bot(index + 1));
		const harness = stubFetch((call) => ({
			spotlightId: "spt_run",
			deliveries: call.botIds.map(started),
		}));
		mountPanel(bots);

		clickText(`Select all (${bots.length})`);
		clickText("React");
		await settle();

		expect(harness.calls.map((call) => call.botIds.length)).toEqual([maxSpotlightSendBots, 2]);
		// The run is named by the client, from the very first batch, and every
		// batch carries that same name — which is what makes a replay idempotent
		// per participant even when a response goes missing.
		expect(harness.calls[0]?.spotlightId).toMatch(/^spt_[0-9a-f-]{36}$/);
		expect(harness.calls[1]?.spotlightId).toBe(harness.calls[0]?.spotlightId);
		expect(toasts).toEqual([`Spotlight sent to ${bots.length} bots.`]);
		expect(cleared).toBe(1);
	});

	it("shows progress against the selection it started with and locks its inputs", async () => {
		const bots = Array.from({ length: maxSpotlightSendBots + 1 }, (_, index) => bot(index + 1));
		const harness = stubFetch((call) => ({ spotlightId: "spt_run", deliveries: call.botIds.map(started) }), { hold: true });
		mountPanel(bots);
		clickText(`Select all (${bots.length})`);
		clickText("React");
		await settle();

		const progress = container().querySelector("[role='progressbar']");
		expect(progress?.getAttribute("aria-valuemax")).toBe(String(bots.length));
		expect(progress?.getAttribute("aria-valuenow")).toBe("0");
		expect(checkboxes().every((box) => box.disabled)).toBe(true);
		expect(container().querySelector<HTMLInputElement>(".spot-search .input")?.disabled).toBe(true);
		expect(container().querySelector<HTMLTextAreaElement>(".textarea")?.disabled).toBe(true);

		// First batch lands: its participants are unchecked and counted.
		harness.release();
		await settle();
		expect(container().querySelector("[role='progressbar']")?.getAttribute("aria-valuenow")).toBe(
			String(maxSpotlightSendBots),
		);

		harness.release();
		await settle();
		expect(container().querySelector("[role='progressbar']")).toBeNull();
		expect(cleared).toBe(1);
	});

	it("keeps only the participants that failed selected, and retries them under the same run", async () => {
		const bots = [bot(1), bot(2)];
		const harness = stubFetch((call, index) => ({
			spotlightId: "spt_run",
			deliveries: call.botIds.map((botId) =>
				index === 0 && botId === "bot_2" ?
					{ status: "injected_tick_failed", botId, injectionId: "inj_2", message: "The visit never started." }
				:	started(botId),
			),
		}));
		mountPanel(bots);
		clickText("Select all (2)");
		clickText("React");
		await settle();

		// The panel stays open on a partial failure, holding exactly the retry.
		expect(cleared).toBe(0);
		expect(checkboxes().map((box) => box.checked)).toEqual([false, true]);
		expect(container().querySelector(".spot-failures")?.textContent).toContain("The visit never started.");
		expect(toasts).toEqual(["Spotlight reached 1 of 2 bots. 1 still selected for retry."]);

		clickText("React");
		await settle();

		expect(harness.calls[1]).toMatchObject({ botIds: ["bot_2"], spotlightId: harness.calls[0]?.spotlightId });
		expect(cleared).toBe(1);
	});

	it.each<{
		name: string;
		outcomes: Array<"new" | "already" | "failed">;
		toast: string;
		checked: boolean[];
		cleared: number;
	}>([
		{
			name: "all new with a failure",
			outcomes: ["new", "new", "failed"],
			toast: "Spotlight reached 2 of 3 bots. 1 still selected for retry.",
			checked: [false, false, true],
			cleared: 0,
		},
		{
			name: "some new and some already delivered",
			outcomes: ["new", "new", "already"],
			toast: "Spotlight queued for 2 bots. 1 bot already had it.",
			checked: [false, false, false],
			cleared: 1,
		},
		{
			name: "all already delivered",
			outcomes: ["already", "already", "already"],
			toast: "3 bots already had the spotlight.",
			checked: [false, false, false],
			cleared: 1,
		},
		{
			name: "new, already delivered, and failed",
			outcomes: ["new", "already", "failed"],
			toast: "Spotlight queued for 1 bot. 1 bot already had it. 1 still selected for retry.",
			checked: [false, false, true],
			cleared: 0,
		},
		{
			name: "already delivered and failed with none new",
			outcomes: ["already", "already", "failed"],
			toast: "2 bots already had the spotlight. 1 still selected for retry.",
			checked: [false, false, true],
			cleared: 0,
		},
	])("reports $name by what the Queue attempt did", async ({ outcomes, toast, checked, cleared: expectedCleared }) => {
		const harness = stubFetch((call) => ({
			deliveries: call.botIds.map((botId, index) => {
				const outcome = outcomes[index];
				return outcome === "new" ? pending(botId, "deferred")
					: outcome === "already" ? alreadyDelivered(botId)
					: { status: "not_injected", botId, cause: "timeout", message: "No answer." };
			}),
		}));
		mountPanel([bot(1), bot(2), bot(3)]);
		clickText("Select all (3)");
		clickText("Queue");
		await settle();

		expect(harness.calls).toHaveLength(1);
		expect(toasts).toEqual([toast]);
		expect(checkboxes().map((box) => box.checked)).toEqual(checked);
		expect(cleared).toBe(expectedCleared);
	});

	it("reports a Queue retry that only confirms the earlier React delivery", async () => {
		const harness = stubFetch((call, index) => ({
			deliveries: call.botIds.map((botId) => index === 0 ?
				{ status: "not_injected", botId, cause: "timeout", message: "The response was lost." }
			: alreadyDelivered(botId)),
		}));
		mountPanel([bot(1)]);
		clickText("Select all (1)");
		clickText("React");
		await settle();
		toasts.length = 0;
		clickText("Queue");
		await settle();

		expect(harness.calls.map((call) => call.autoStartTick)).toEqual([true, false]);
		expect(harness.calls[1]?.spotlightId).toBe(harness.calls[0]?.spotlightId);
		expect(toasts).toEqual(["1 bot already had the spotlight."]);
		expect(checkboxes().map((box) => box.checked)).toEqual([false]);
		expect(cleared).toBe(1);
	});

	it("distinguishes new and already delivered bots in a React toast", async () => {
		stubFetch((call) => ({
			deliveries: call.botIds.map((botId, index) => index === 2 ? alreadyDelivered(botId) : started(botId)),
		}));
		mountPanel([bot(1), bot(2), bot(3)]);
		clickText("Select all (3)");
		clickText("React");
		await settle();

		expect(toasts).toEqual(["Spotlight sent to 2 bots. 1 bot already had it."]);
		expect(checkboxes().map((box) => box.checked)).toEqual([false, false, false]);
		expect(cleared).toBe(1);
	});

	// `retry_after_busy`: D1 refused the start. `awaiting_resume`: the
	// participant is paused. In both, the runtime holds the queue entry.
	it.each(["retry_after_busy", "awaiting_resume"] as const)("clears a participant whose runtime holds the Spotlight with reason %s", async (reason) => {
		const harness = stubFetch((call) => ({
			spotlightId: "spt_run",
			deliveries: call.botIds.map((botId) => ({ status: "tick_pending" as const, botId, injectionId: `inj_${botId}`, reason })),
		}));
		mountPanel([bot(1)]);
		clickText("Select all (1)");
		clickText("React");
		await settle();

		// The runtime owns the next attempt, so there is nothing to resend.
		expect(harness.calls).toHaveLength(1);
		expect(cleared).toBe(1);
		expect(container().querySelector(".spot-failures")).toBeNull();
	});

	it("reports a batch that never answered and leaves its participants selected", async () => {
		stubFetch(() => "error");
		mountPanel([bot(1)]);
		clickText("Select all (1)");
		clickText("React");
		await settle();

		expect(cleared).toBe(0);
		expect(checkboxes().map((box) => box.checked)).toEqual([true]);
		expect(container().querySelector(".spot-status")?.textContent).toBe("Delivery service is down.");
		expect(container().querySelector(".spot-failures")?.textContent).toContain("Delivery service is down.");
	});

	it("replaces a participant's reason on retry rather than listing it twice", async () => {
		const harness = stubFetch((call) => ({
			spotlightId: call.spotlightId,
			deliveries: call.botIds.map((botId) => ({
				status: "not_injected" as const,
				botId,
				cause: "timeout" as const,
				message: `Attempt ${harness.calls.length}: no answer.`,
			})),
		}));
		mountPanel([bot(1)]);
		clickText("Select all (1)");
		clickText("React");
		await settle();
		clickText("React");
		await settle();

		// One participant, one current reason — the superseded attempt is gone,
		// not stacked beneath the new one.
		expect(container().querySelectorAll(".spot-failure")).toHaveLength(1);
		expect(container().querySelector(".spot-failure")?.textContent).toContain("Attempt 2");
	});

	it("retries a first batch whose response never arrived under the same run", async () => {
		// The request reaches the server and its participants really are
		// spotlighted; only the answer is lost. Retrying under a fresh run id
		// would spotlight them a second time, because the server's dedupe has
		// nothing but the id to recognise the repeat by.
		const calls: SendCall[] = [];
		let answered = false;
		globalThis.fetch = (async (_input: RequestInfo | URL, init?: RequestInit) => {
			const body = JSON.parse(String(init?.body)) as SendCall;
			calls.push(body);
			if (!answered) {
				answered = true;
				throw new TypeError("network error");
			}
			return new Response(
				JSON.stringify({
					ok: true,
					data: { spotlightId: body.spotlightId, deliveries: body.botIds.map(started) },
				}),
				{ status: 200, headers: { "content-type": "application/json" } },
			);
		}) as typeof fetch;
		mountPanel([bot(1)]);

		clickText("Select all (1)");
		clickText("React");
		await settle();
		expect(checkboxes().map((box) => box.checked)).toEqual([true]);

		clickText("React");
		await settle();

		expect(calls).toHaveLength(2);
		expect(calls[1]?.spotlightId).toBe(calls[0]?.spotlightId);
		expect(calls[1]?.botIds).toEqual(calls[0]?.botIds);
		expect(cleared).toBe(1);
	});

	it("names a changed spotlight as a new run rather than continuing the old one", async () => {
		// A different focus is a different spotlight, and the server refuses to
		// continue one run under another's id. Re-minting here is what keeps an
		// edited retry from coming back as a continuation conflict.
		const harness = stubFetch((call, index) => ({
			spotlightId: call.spotlightId,
			deliveries: call.botIds.map((botId) =>
				index === 0 ?
					{ status: "not_injected", botId, cause: "timeout", message: "The participant did not answer." }
				:	started(botId),
			),
		}));
		mountPanel([bot(1)]);
		clickText("Select all (1)");
		clickText("React");
		await settle();
		expect(checkboxes().map((box) => box.checked)).toEqual([true]);

		typeFocus("Look here instead.");
		clickText("React");
		await settle();

		expect(harness.calls).toHaveLength(2);
		expect(harness.calls[1]?.spotlightId).not.toBe(harness.calls[0]?.spotlightId);
	});

	it("stops the batches that have not been sent when the panel is closed mid-run", async () => {
		const bots = Array.from({ length: maxSpotlightSendBots + 1 }, (_, index) => bot(index + 1));
		const harness = stubFetch((call) => ({ spotlightId: "spt_run", deliveries: call.botIds.map(started) }), { hold: true });
		mountPanel(bots);
		clickText(`Select all (${bots.length})`);
		clickText("React");
		await settle();

		const close = container().querySelector<HTMLButtonElement>("[aria-label='Close spotlight panel']");
		act(() => close?.click());
		expect(cleared).toBe(1);

		harness.release();
		await settle();

		// The batch already in flight is allowed to finish; the one behind it is
		// never sent, so its participants keep their spotlight for a later run.
		expect(harness.calls).toHaveLength(1);
		expect(toasts).toEqual([]);
	});
});
