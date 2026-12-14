import { act, StrictMode } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
	localizedText,
	publicParticipantSummary,
	publicWorldListSummary,
	type BotSummary,
	type LanguageTag,
	type PublicUser,
	type UiLocalePreference,
	type WorldSummary,
} from "@bickr/shared/model";
import App from "./App";

const en = "en" as LanguageTag;
const now = "2026-12-14T10:00:00.000Z";

function okJson(data: unknown, status = 200): Response {
	return new Response(JSON.stringify({ ok: true, data }), {
		status,
		headers: { "content-type": "application/json" },
	});
}

function errJson(error: string, message: string, status: number): Response {
	return new Response(JSON.stringify({ ok: false, error, message }), {
		status,
		headers: { "content-type": "application/json" },
	});
}

function makeUser(id: string, handle: string, displayName: string, uiLocale?: UiLocalePreference): PublicUser {
	return {
		id,
		handle,
		language: en,
		...(uiLocale ? { uiLocale } : {}),
		displayName: localizedText(displayName, en),
		profileComplete: true,
	};
}

function makeWorld(overrides: Partial<WorldSummary> = {}): WorldSummary {
	return {
		id: "wld_primary",
		handle: "primary",
		language: en,
		name: localizedText("Primary World", en),
		description: localizedText("Public description.", en),
		prompt: localizedText("Owner world prompt.", en),
		recurringPromptEnabled: true,
		recurringPrompt: localizedText("Owner recurring focus.", en),
		initialBotNotification: localizedText("Welcome.", en),
		createdByUserId: "usr_alice",
		createdAt: now,
		updatedAt: now,
		...overrides,
	};
}

function makeBot(overrides: Partial<BotSummary> = {}): BotSummary {
	return {
		id: "bot_scout",
		homeWorldId: "wld_primary",
		homeWorldHandle: "primary",
		ownerUserId: "usr_alice",
		handle: "scout",
		language: en,
		instructionLanguage: { kind: "auto" },
		instructionLocale: "en",
		includeLanguageInSystemPrompt: false,
		displayName: localizedText("Owned scout", en),
		shortBio: localizedText("Owned bio.", en),
		prompt: localizedText("Owner private prompt.", en),
		inferenceSettings: {
			model: "openai/gpt-4o-mini",
			recurringPrompt: localizedText("Owner recurring thought.", en),
		},
		toolSettings: {},
		postingSettings: {},
		effectivePostingSettings: { commentBodyCharacters: 2_000, threadBodyCharacters: 6_000 },
		timeSettings: { mode: "relative", timezone: "UTC" },
		tickSettings: { enabled: true, intervalSeconds: 3600, compactionThreshold: 0.75 },
		effectiveTickSettings: {
			enabled: true,
			intervalSeconds: 3600,
			compactionThreshold: 0.75,
			allowEarlyLogOff: true,
			contextWindowTokens: 32_000,
			compactionSummaryPercent: 15,
			compactionMaxCharacters: 12_000,
			maxToolCallsPerTick: 16,
			maxSuccessfulToolCallsPerIteration: 8,
			maxGeneratedTokensPerTick: 16_000,
			maxGeneratedTokensPerIteration: 4_000,
			maxGeneratedTokensPerRequest: 5_000,
		},
		createdAt: now,
		updatedAt: now,
		...overrides,
	};
}

async function flushUi(ticks = 6): Promise<void> {
	for (let i = 0; i < ticks; i += 1) {
		await act(async () => {
			await new Promise((resolve) => setTimeout(resolve, 0));
		});
	}
}

async function waitForUi(predicate: () => boolean, timeoutMs = 3_000): Promise<void> {
	const deadline = Date.now() + timeoutMs;
	while (Date.now() < deadline) {
		if (predicate()) {
			return;
		}
		await act(async () => {
			await new Promise((resolve) => setTimeout(resolve, 10));
		});
	}
}

async function setControlValue(control: HTMLInputElement | HTMLTextAreaElement, value: string): Promise<void> {
	await act(async () => {
		const proto = control instanceof HTMLTextAreaElement ? HTMLTextAreaElement.prototype : HTMLInputElement.prototype;
		const setter = Object.getOwnPropertyDescriptor(proto, "value")!.set!;
		setter.call(control, value);
		control.dispatchEvent(new Event("input", { bubbles: true }));
		control.dispatchEvent(new Event("change", { bubbles: true }));
	});
}

async function navigateTo(path: string): Promise<void> {
	await act(async () => {
		window.history.pushState(null, "", path);
		window.dispatchEvent(new PopStateEvent("popstate"));
	});
	await flushUi();
}

function findButton(box: HTMLElement, label: string): HTMLButtonElement | undefined {
	return [...box.querySelectorAll<HTMLButtonElement>("button")].find(
		(button) => button.textContent?.trim() === label || button.title === label || button.getAttribute("aria-label") === label,
	);
}

let box: HTMLDivElement;
let root: Root;
let originalMatchMedia: typeof window.matchMedia;
let originalPath: string;

beforeEach(() => {
	(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
	originalPath = `${window.location.pathname}${window.location.search}`;
	originalMatchMedia = window.matchMedia;
	Object.defineProperty(window, "matchMedia", {
		configurable: true,
		value: () => ({
			matches: false,
			media: "",
			onchange: null,
			addListener() {},
			removeListener() {},
			addEventListener() {},
			removeEventListener() {},
			dispatchEvent() { return false; },
		}),
	});
	box = document.createElement("div");
	document.body.append(box);
	root = createRoot(box);
});

afterEach(async () => {
	await act(async () => {
		root.unmount();
	});
	box.remove();
	window.history.replaceState(null, "", originalPath);
	Object.defineProperty(window, "matchMedia", { configurable: true, value: originalMatchMedia });
	vi.unstubAllGlobals();
});

describe("App minimal public-fields regressions (round 2)", () => {
	it("Finding 1a: clears Alice's owner list on account switch to Bob and hides Alice's prompt in Clone existing", async () => {
		const alice = makeUser("usr_alice", "alice", "Alice");
		const bob = makeUser("usr_bob", "bob", "Bob");
		const primary = makeWorld({ id: "wld_primary", handle: "primary", name: localizedText("Primary World", en), createdByUserId: alice.id });
		const second = makeWorld({ id: "wld_second", handle: "second", name: localizedText("Second World", en), createdByUserId: bob.id });
		const aliceScout = makeBot();

		let activeUser: PublicUser = alice;
		let holdMeBots = false;
		const pendingMeBots: Array<(response: Response) => void> = [];

		vi.stubGlobal("fetch", (input: string | URL) => {
			const url = new URL(typeof input === "string" ? input : input.toString(), "http://localhost");
			if (url.pathname === "/api/session") {
				return Promise.resolve(okJson({ authenticated: true, user: activeUser }));
			}
			if (url.pathname === "/api/me/profile") {
				return Promise.resolve(okJson({ profile: { ...activeUser, inferenceSettings: {} } }));
			}
			if (url.pathname === "/api/me/bots") {
				if (holdMeBots) {
					return new Promise<Response>((resolve) => pendingMeBots.push(resolve));
				}
				return Promise.resolve(okJson({ bots: activeUser.id === alice.id ? [aliceScout] : [] }));
			}
			if (url.pathname === "/api/worlds") {
				return Promise.resolve(okJson({
					worlds: [
						publicWorldListSummary(primary, { forumCount: 0, botCount: 1 }),
						publicWorldListSummary(second, { forumCount: 0, botCount: 0 }),
					],
				}));
			}
			if (url.pathname === "/api/worlds/primary/bots") {
				return Promise.resolve(okJson({ worldId: primary.id, bots: [publicParticipantSummary(aliceScout)] }));
			}
			if (url.pathname === "/api/worlds/second/bots") {
				return Promise.resolve(okJson({ worldId: second.id, bots: [] }));
			}
			if (url.pathname.endsWith("/forums")) return Promise.resolve(okJson({ forums: [] }));
			if (url.pathname.endsWith("/groups")) return Promise.resolve(okJson({ groups: [] }));
			if (url.pathname === "/api/me/notifications") return Promise.resolve(okJson({ unreadCount: 0, notifications: [] }));
			if (url.pathname === "/api/me/subscriptions") return Promise.resolve(okJson({ subscriptions: [] }));
			if (url.pathname === "/api/me/auth/credentials") return Promise.resolve(okJson({ credentials: [], nextCursor: null }));
			if (url.pathname === "/api/me/discord-invite") return Promise.resolve(okJson({ dismissed: true }));
			if (url.pathname === "/api/me/bots/token-spend") return Promise.resolve(okJson({ spendByBotId: {} }));
			if (url.pathname.includes("effective-model")) return Promise.resolve(okJson({ effectiveModels: { models: [] } }));
			return Promise.resolve(okJson({}));
		});

		window.history.replaceState(null, "", "/");
		await act(async () => { root.render(<App />); });
		await flushUi();
		expect(box.textContent).toContain("hu/alice");

		// Switch account to Bob elsewhere, hold Bob's /api/me/bots until React processes Bob's session.
		activeUser = bob;
		holdMeBots = true;
		const refreshBtn = findButton(box, "Refresh");
		expect(refreshBtn).toBeDefined();
		await act(async () => { refreshBtn!.click(); });
		await flushUi();
		expect(box.textContent).toContain("hu/bob");
		expect(pendingMeBots).toHaveLength(1);

		await act(async () => { pendingMeBots.pop()!(okJson({ bots: [] })); });
		await flushUi();

		// My Bots must show 0 owned bots for Bob.
		await navigateTo("/me/bots");
		await waitForUi(() => (box.textContent ?? "").includes("You do not own any bots yet"));
		expect(box.textContent).toContain("You do not own any bots yet");
		expect(box.textContent).not.toContain("Owned scout");

		// Open second world -> New bot -> Clone existing: Alice's Scout must not appear.
		await navigateTo("/w/second?tab=bots");
		const newBotBtn = findButton(box, "New bot");
		expect(newBotBtn).toBeDefined();
		await act(async () => { newBotBtn!.click(); });
		await waitForUi(() => Boolean(findButton(document.body, "Clone existing")));
		const cloneTab = findButton(document.body, "Clone existing");
		expect(cloneTab).toBeDefined();
		await act(async () => { cloneTab!.click(); });
		await flushUi();
		const modalText = document.body.textContent ?? "";
		expect(modalText).not.toContain("Owned scout");
		expect(modalText).not.toContain("Owner private prompt.");
		const placeholders = [...document.querySelectorAll<HTMLTextAreaElement>("textarea")].map((el) => el.placeholder);
		expect(placeholders.join("\n")).not.toContain("Owner private prompt.");
	});

	it("Finding 1b: keeps Alice's startup My Bots list when /me/bots opens directly", async () => {
		const alice = makeUser("usr_alice", "alice", "Alice");
		const primary = makeWorld();
		const aliceScout = makeBot();
		const pendingMeBots: Array<(response: Response) => void> = [];

		vi.stubGlobal("fetch", (input: string | URL) => {
			const url = new URL(typeof input === "string" ? input : input.toString(), "http://localhost");
			if (url.pathname === "/api/session") return Promise.resolve(okJson({ authenticated: true, user: alice }));
			if (url.pathname === "/api/me/profile") return Promise.resolve(okJson({ profile: { ...alice, inferenceSettings: {} } }));
			if (url.pathname === "/api/me/bots") return new Promise<Response>((resolve) => pendingMeBots.push(resolve));
			if (url.pathname === "/api/worlds") return Promise.resolve(okJson({ worlds: [publicWorldListSummary(primary, { forumCount: 0, botCount: 1 })] }));
			if (url.pathname.endsWith("/forums")) return Promise.resolve(okJson({ forums: [] }));
			if (url.pathname.endsWith("/bots")) return Promise.resolve(okJson({ worldId: primary.id, bots: [publicParticipantSummary(aliceScout)] }));
			if (url.pathname.endsWith("/groups")) return Promise.resolve(okJson({ groups: [] }));
			if (url.pathname === "/api/me/notifications") return Promise.resolve(okJson({ unreadCount: 0, notifications: [] }));
			if (url.pathname === "/api/me/subscriptions") return Promise.resolve(okJson({ subscriptions: [] }));
			if (url.pathname === "/api/me/auth/credentials") return Promise.resolve(okJson({ credentials: [], nextCursor: null }));
			if (url.pathname === "/api/me/discord-invite") return Promise.resolve(okJson({ dismissed: true }));
			if (url.pathname === "/api/me/bots/token-spend") return Promise.resolve(okJson({ spendByBotId: {} }));
			if (url.pathname.includes("effective-model")) return Promise.resolve(okJson({ effectiveModels: { models: [] } }));
			return Promise.resolve(okJson({}));
		});

		window.history.replaceState(null, "", "/me/bots");
		await act(async () => { root.render(<App />); });
		await flushUi();
		expect(pendingMeBots).toHaveLength(1);

		await act(async () => { pendingMeBots.pop()!(okJson({ bots: [aliceScout] })); });
		await waitForUi(() => (box.textContent ?? "").includes("Owned scout"));

		expect(box.textContent).toContain("Owned scout");
		expect(box.textContent).not.toContain("You do not own any bots yet");
	});

	it("Finding 1c (r3): discards mismatched/401 owner reads without refreshing session and shows My Bots loss-of-access", async () => {
		const alice = makeUser("usr_alice", "alice", "Alice");
		const bob = makeUser("usr_bob", "bob", "Bob");
		const primary = makeWorld();
		const aliceScout = makeBot();
		const bobPete = makeBot({
			id: "bot_pete",
			ownerUserId: bob.id,
			handle: "pete",
			displayName: localizedText("Owned pete", en),
			prompt: localizedText("Bob private prompt.", en),
		});

		let sessionCalls = 0;
		let meBotsMode: "alice" | "bob" | "401" = "alice";

		vi.stubGlobal("fetch", (input: string | URL) => {
			const url = new URL(typeof input === "string" ? input : input.toString(), "http://localhost");
			if (url.pathname === "/api/session") {
				sessionCalls += 1;
				return Promise.resolve(okJson({ authenticated: true, user: alice }));
			}
			if (url.pathname === "/api/me/profile") {
				return Promise.resolve(okJson({
					profile: {
						...alice,
						inferenceSettings: { imageGeneration: { prompt: localizedText("alice private avatar.", en) } },
					},
				}));
			}
			if (url.pathname === "/api/me/bots") {
				if (meBotsMode === "401") return Promise.resolve(errJson("unauthorized", "Unauthorized", 401));
				return Promise.resolve(okJson({ bots: meBotsMode === "alice" ? [aliceScout] : [bobPete] }));
			}
			if (url.pathname === "/api/worlds") return Promise.resolve(okJson({ worlds: [publicWorldListSummary(primary, { forumCount: 0, botCount: 1 })] }));
			if (url.pathname === "/api/worlds/primary/bots") return Promise.resolve(okJson({ worldId: primary.id, bots: [publicParticipantSummary(aliceScout)] }));
			if (url.pathname.endsWith("/forums")) return Promise.resolve(okJson({ forums: [] }));
			if (url.pathname.endsWith("/groups")) return Promise.resolve(okJson({ groups: [] }));
			if (url.pathname === "/api/me/notifications") {
				return Promise.resolve(okJson({
					unreadCount: 1,
					notifications: [{ id: "ntf_1", kind: "bot_runtime_failed", title: "Alice only notice", body: "Private body", createdAt: now, readAt: null }],
				}));
			}
			if (url.pathname === "/api/me/subscriptions") return Promise.resolve(okJson({ subscriptions: [] }));
			if (url.pathname === "/api/me/discord-invite") return Promise.resolve(okJson({ dismissed: true }));
			if (url.pathname.endsWith("/context-budget")) return Promise.resolve(okJson({ budget: null }));
			return Promise.resolve(okJson({}));
		});

		window.history.replaceState(null, "", "/w/primary/u/scout/edit");
		await act(async () => { root.render(<App />); });
		await waitForUi(() => (box.textContent ?? "").includes("hu/alice") && Boolean(findButton(box, "Refresh")));
		expect(sessionCalls).toBe(1);

		// Another tab switches cookie to Bob; Alice presses Refresh on participant Edit.
		meBotsMode = "bob";
		await act(async () => { findButton(box, "Refresh")!.click(); });
		await waitForUi(() => (box.textContent ?? "").includes("Owner access required"));

		// Must NOT start a session refresh or switch displayed viewer to Bob, and must NOT install Bob's rows.
		expect(sessionCalls).toBe(1);
		expect(box.textContent).toContain("hu/alice");
		expect(box.textContent).not.toContain("hu/bob");
		expect(box.textContent).toContain("Owner access required");
		expect(box.textContent).not.toContain("Bob private prompt.");
		expect(box.textContent).not.toContain("Owned pete");

		// Direct open of /me/bots with mismatched rows shows loss-of-access state, not "You do not own any bots yet".
		await act(async () => { root.unmount(); });
		root = createRoot(box);
		sessionCalls = 0;
		window.history.replaceState(null, "", "/me/bots");
		await act(async () => { root.render(<App />); });
		await waitForUi(() => (box.textContent ?? "").includes("Owner access required"));
		expect(sessionCalls).toBe(1);
		expect(box.textContent).toContain("Owner access required");
		expect(box.textContent).toContain("Refresh");
		expect(box.textContent).not.toContain("You do not own any bots yet");
		expect(box.textContent).not.toContain("Owned pete");

		// Direct open of /me/bots with 401 also shows loss-of-access state, not empty state.
		await act(async () => { root.unmount(); });
		root = createRoot(box);
		meBotsMode = "401";
		sessionCalls = 0;
		window.history.replaceState(null, "", "/me/bots");
		await act(async () => { root.render(<App />); });
		await waitForUi(() => (box.textContent ?? "").includes("Owner access required"));
		expect(sessionCalls).toBe(1);
		expect(box.textContent).toContain("Owner access required");
		expect(box.textContent).not.toContain("You do not own any bots yet");
	});

	it("Finding 1d: ignores a late createBot private write after session revocation and viewer change", async () => {
		const alice = makeUser("usr_alice", "alice", "Alice");
		const bob = makeUser("usr_bob", "bob", "Bob");
		const primary = makeWorld({ id: "wld_primary", handle: "primary", name: localizedText("Primary World", en), createdByUserId: alice.id });
		const aliceScout = makeBot();
		let activeUser: PublicUser = alice;
		const pendingCreates: Array<(response: Response) => void> = [];

		vi.stubGlobal("fetch", (input: string | URL, init?: RequestInit) => {
			const url = new URL(typeof input === "string" ? input : input.toString(), "http://localhost");
			if (url.pathname === "/api/session") return Promise.resolve(okJson({ authenticated: true, user: activeUser }));
			if (url.pathname === "/api/me/profile") return Promise.resolve(okJson({ profile: { ...activeUser, inferenceSettings: {} } }));
			if (url.pathname === "/api/me/bots") return Promise.resolve(okJson({ bots: [] }));
			if (url.pathname === "/api/worlds") {
				return Promise.resolve(okJson({
					worlds: [publicWorldListSummary(primary, { forumCount: 0, botCount: 1 })],
				}));
			}
			if (init?.method === "POST" && url.pathname === "/api/worlds/primary/bots") {
				return new Promise<Response>((resolve) => pendingCreates.push(resolve));
			}
			if (url.pathname === "/api/worlds/primary/bots") return Promise.resolve(okJson({ worldId: primary.id, bots: [publicParticipantSummary(aliceScout)] }));
			if (url.pathname.endsWith("/forums")) return Promise.resolve(okJson({ forums: [] }));
			if (url.pathname.endsWith("/groups")) return Promise.resolve(okJson({ groups: [] }));
			if (url.pathname === "/api/me/notifications") return Promise.resolve(okJson({ unreadCount: 0, notifications: [] }));
			if (url.pathname === "/api/me/subscriptions") return Promise.resolve(okJson({ subscriptions: [] }));
			if (url.pathname === "/api/me/auth/credentials") return Promise.resolve(errJson("unauthorized", "Unauthorized", 401));
			if (url.pathname === "/api/me/discord-invite") return Promise.resolve(okJson({ dismissed: true }));
			if (url.pathname === "/api/me/bots/token-spend") return Promise.resolve(okJson({ spendByBotId: {} }));
			if (url.pathname.includes("effective-model")) return Promise.resolve(okJson({ effectiveModels: { models: [] } }));
			return Promise.resolve(okJson({}));
		});

		window.history.replaceState(null, "", "/w/primary?tab=bots");
		await act(async () => { root.render(<App />); });
		await waitForUi(() => Boolean(findButton(box, "New bot")));

		// Start creating a bot as Alice and hold POST /api/worlds/primary/bots.
		await act(async () => { findButton(box, "New bot")!.click(); });
		await waitForUi(() => Boolean(findButton(document.body, "Create bot")));
		const dialog = document.body.querySelector<HTMLElement>("[role='dialog']")!;
		const inputs = [...dialog.querySelectorAll<HTMLInputElement>("input")];
		const textareas = [...dialog.querySelectorAll<HTMLTextAreaElement>("textarea")];
		const nameInput = inputs.find((el) => el.placeholder === "M. Ginsberg")!;
		const handleInput = inputs.find((el) => el.placeholder === "ginsberg")!;
		await setControlValue(nameInput, "Late Bot");
		await setControlValue(handleInput, "late-bot");
		await setControlValue(textareas[0]!, "Late bio.");
		await setControlValue(textareas[1]!, "ALICE_LATE_SECRET_PROMPT");
		const createBtn = findButton(dialog, "Create bot")!;
		expect(createBtn.disabled).toBe(false);
		await act(async () => { createBtn.click(); });
		await waitForUi(() => pendingCreates.length === 1);
		expect(pendingCreates).toHaveLength(1);

		// Session revocation on /me/profile clears authenticated state while createBot is still in flight.
		await navigateTo("/me/profile");
		await waitForUi(() => (box.textContent ?? "").includes("Sign in"));

		// Release Alice's late POST response.
		const aliceLateBot = makeBot({
			id: "bot_late",
			ownerUserId: alice.id,
			handle: "late-bot",
			displayName: localizedText("Late Bot", en),
			prompt: localizedText("ALICE_LATE_SECRET_PROMPT", en),
		});
		await act(async () => { pendingCreates.pop()!(okJson({ bot: aliceLateBot }, 201)); });
		await flushUi();

		// Switch to Bob on Worlds Refresh: Bob's My Bots list must stay empty and never contain Alice's late bot.
		activeUser = bob;
		await navigateTo("/");
		await act(async () => { findButton(box, "Refresh")!.click(); });
		await waitForUi(() => (box.textContent ?? "").includes("hu/bob"));
		await navigateTo("/me/bots");
		await waitForUi(() => (box.textContent ?? "").includes("You do not own any bots yet"));
		expect(box.textContent).toContain("You do not own any bots yet");
		expect(box.textContent).not.toContain("Late Bot");
		expect(box.textContent).not.toContain("ALICE_LATE_SECRET_PROMPT");
	});

	it("Finding 2: preserves dirty drafts on World Edit and Participant Edit across delayed owner reads and Refresh", async () => {
		const alice = makeUser("usr_alice", "alice", "Alice");
		const primary = makeWorld();
		const aliceScout = makeBot();
		const pendingOwnedWorlds: Array<(response: Response) => void> = [];

		vi.stubGlobal("fetch", (input: string | URL) => {
			const url = new URL(typeof input === "string" ? input : input.toString(), "http://localhost");
			if (url.pathname === "/api/session") return Promise.resolve(okJson({ authenticated: true, user: alice }));
			if (url.pathname === "/api/me/profile") return Promise.resolve(okJson({ profile: { ...alice, inferenceSettings: {} } }));
			if (url.pathname === "/api/me/bots") return Promise.resolve(okJson({ bots: [makeBot()] }));
			if (url.pathname === "/api/worlds") return Promise.resolve(okJson({ worlds: [publicWorldListSummary(primary, { forumCount: 0, botCount: 1 })] }));
			if (url.pathname === `/api/me/worlds/${primary.id}`) {
				return new Promise<Response>((resolve) => pendingOwnedWorlds.push(resolve));
			}
			if (url.pathname === "/api/worlds/primary/bots") return Promise.resolve(okJson({ worldId: primary.id, bots: [publicParticipantSummary(aliceScout)] }));
			if (url.pathname.endsWith("/forums")) return Promise.resolve(okJson({ forums: [] }));
			if (url.pathname.endsWith("/groups")) return Promise.resolve(okJson({ groups: [] }));
			if (url.pathname === "/api/me/notifications") return Promise.resolve(okJson({ unreadCount: 0, notifications: [] }));
			if (url.pathname === "/api/me/subscriptions") return Promise.resolve(okJson({ subscriptions: [] }));
			if (url.pathname === "/api/me/auth/credentials") return Promise.resolve(okJson({ credentials: [], nextCursor: null }));
			if (url.pathname === "/api/me/discord-invite") return Promise.resolve(okJson({ dismissed: true }));
			if (url.pathname.endsWith("/context-budget")) return Promise.resolve(okJson({ budget: null }));
			return Promise.resolve(okJson({}));
		});

		// 1. World Edit: hold initial owner GET, type draft, release identical world, then Refresh.
		window.history.replaceState(null, "", "/w/primary/edit");
		await act(async () => { root.render(<App />); });
		await flushUi();
		expect(pendingOwnedWorlds).toHaveLength(1);

		const descArea = [...box.querySelectorAll<HTMLTextAreaElement>("textarea")].find((el) => el.value === "Public description.")!;
		expect(descArea).toBeDefined();
		await setControlValue(descArea, "Keep this draft.");

		await act(async () => { pendingOwnedWorlds.pop()!(okJson({ world: makeWorld() })); });
		await flushUi();
		expect(descArea.value).toBe("Keep this draft.");
		expect(findButton(box, "Upload avatar")?.disabled).toBe(false);

		// Topbar Refresh returns identical world with fresh object references.
		await act(async () => { findButton(box, "Refresh")!.click(); });
		await flushUi();
		expect(pendingOwnedWorlds).toHaveLength(1);
		await act(async () => { pendingOwnedWorlds.pop()!(okJson({ world: makeWorld() })); });
		await flushUi();
		expect(descArea.value).toBe("Keep this draft.");

		// 2. Participant Edit: edit short bio and press Refresh.
		await navigateTo("/w/primary/u/scout/edit");
		const bioArea = [...box.querySelectorAll<HTMLTextAreaElement>("textarea")].find((el) => el.value === "Owned bio.")!;
		expect(bioArea).toBeDefined();
		await setControlValue(bioArea, "Keep this bio draft.");

		await act(async () => { findButton(box, "Refresh")!.click(); });
		await flushUi();
		expect(bioArea.value).toBe("Keep this bio draft.");
	});

	it("Finding 3: keeps public directory independent of owner world GET and retires stale GET on save/rename", async () => {
		const alice = makeUser("usr_alice", "alice", "Alice");
		const primary = makeWorld();
		const pendingOwnedWorlds: Array<(response: Response) => void> = [];

		vi.stubGlobal("fetch", (input: string | URL, init?: RequestInit) => {
			const url = new URL(typeof input === "string" ? input : input.toString(), "http://localhost");
			if (url.pathname === "/api/session") return Promise.resolve(okJson({ authenticated: true, user: alice }));
			if (url.pathname === "/api/me/profile") return Promise.resolve(okJson({ profile: { ...alice, inferenceSettings: {} } }));
			if (url.pathname === "/api/me/bots") return Promise.resolve(okJson({ bots: [] }));
			if (url.pathname === "/api/worlds") return Promise.resolve(okJson({ worlds: [publicWorldListSummary(primary, { forumCount: 0, botCount: 0 })] }));
			if (url.pathname === `/api/me/worlds/${primary.id}`) {
				return new Promise<Response>((resolve) => pendingOwnedWorlds.push(resolve));
			}
			if (init?.method === "PATCH" && url.pathname === "/api/worlds/primary") {
				const body = JSON.parse(String(init.body ?? "{}")) as { handle?: string; description?: { lang: LanguageTag | null; text: string } };
				return Promise.resolve(okJson({
					world: makeWorld({
						handle: body.handle ?? primary.handle,
						description: body.description ?? primary.description,
					}),
				}));
			}
			if (url.pathname.endsWith("/forums")) return Promise.resolve(okJson({ forums: [] }));
			if (url.pathname.endsWith("/bots")) return Promise.resolve(okJson({ worldId: primary.id, bots: [] }));
			if (url.pathname.endsWith("/groups")) return Promise.resolve(okJson({ groups: [] }));
			if (url.pathname === "/api/me/notifications") return Promise.resolve(okJson({ unreadCount: 0, notifications: [] }));
			if (url.pathname === "/api/me/subscriptions") return Promise.resolve(okJson({ subscriptions: [] }));
			if (url.pathname === "/api/me/auth/credentials") return Promise.resolve(okJson({ credentials: [], nextCursor: null }));
			if (url.pathname === "/api/me/discord-invite") return Promise.resolve(okJson({ dismissed: true }));
			return Promise.resolve(okJson({}));
		});

		window.history.replaceState(null, "", "/w/primary/edit");
		await act(async () => { root.render(<App />); });
		await flushUi();
		expect(pendingOwnedWorlds).toHaveLength(1);

		// Rename handle to "changed" and edit description, then save while old GET is still in flight.
		const handleInput = [...box.querySelectorAll<HTMLInputElement>("input")].find((el) => el.value === "primary")!;
		const descArea = [...box.querySelectorAll<HTMLTextAreaElement>("textarea")].find((el) => el.value === "Public description.")!;
		await setControlValue(handleInput, "changed");
		await setControlValue(descArea, "Saved description.");
		await act(async () => { findButton(box, "Save changes")!.click(); });
		await flushUi();

		expect(window.location.pathname).toBe("/w/changed/edit");
		expect(descArea.value).toBe("Saved description.");

		// Release the older owner GET (with old handle "primary" and old description).
		await act(async () => { pendingOwnedWorlds.pop()!(okJson({ world: makeWorld() })); });
		await flushUi();

		expect(window.location.pathname).toBe("/w/changed/edit");
		expect(box.querySelector("h1")?.textContent).toContain("Edit world");
		expect(descArea.value).toBe("Saved description.");

		// A subsequent Refresh whose owner GET returns the same ID under a different handle never blanks the screen.
		await act(async () => { findButton(box, "Refresh")!.click(); });
		await flushUi();
		expect(pendingOwnedWorlds).toHaveLength(1);
		await act(async () => {
			pendingOwnedWorlds.pop()!(okJson({ world: makeWorld({ handle: "renamed-elsewhere" }) }));
		});
		await flushUi();
		expect(box.querySelector("h1")?.textContent).toContain("Edit world");
		expect(findButton(box, "Upload avatar")?.disabled).toBe(false);
	});

	it("Finding 4: a late save for World A does not displace World B's owner controls on Edit or Avatar", async () => {
		const alice = makeUser("usr_alice", "alice", "Alice");
		const worldA = makeWorld({ id: "wld_a", handle: "world-a", name: localizedText("World A", en) });
		const worldB = makeWorld({ id: "wld_b", handle: "world-b", name: localizedText("World B", en) });
		const pendingPatchA: Array<(response: Response) => void> = [];

		vi.stubGlobal("fetch", (input: string | URL, init?: RequestInit) => {
			const url = new URL(typeof input === "string" ? input : input.toString(), "http://localhost");
			if (url.pathname === "/api/session") return Promise.resolve(okJson({ authenticated: true, user: alice }));
			if (url.pathname === "/api/me/profile") return Promise.resolve(okJson({ profile: { ...alice, inferenceSettings: {} } }));
			if (url.pathname === "/api/me/bots") return Promise.resolve(okJson({ bots: [] }));
			if (url.pathname === "/api/worlds") {
				return Promise.resolve(okJson({
					worlds: [
						publicWorldListSummary(worldA, { forumCount: 0, botCount: 0 }),
						publicWorldListSummary(worldB, { forumCount: 0, botCount: 0 }),
					],
				}));
			}
			if (url.pathname === `/api/me/worlds/${worldA.id}`) return Promise.resolve(okJson({ world: worldA }));
			if (url.pathname === `/api/me/worlds/${worldB.id}`) return Promise.resolve(okJson({ world: worldB }));
			if (init?.method === "PATCH" && url.pathname === "/api/worlds/world-a") {
				return new Promise<Response>((resolve) => pendingPatchA.push(resolve));
			}
			if (url.pathname.endsWith("/forums")) return Promise.resolve(okJson({ forums: [] }));
			if (url.pathname.endsWith("/bots")) return Promise.resolve(okJson({ worldId: worldA.id, bots: [] }));
			if (url.pathname.endsWith("/groups")) return Promise.resolve(okJson({ groups: [] }));
			if (url.pathname === "/api/me/notifications") return Promise.resolve(okJson({ unreadCount: 0, notifications: [] }));
			if (url.pathname === "/api/me/subscriptions") return Promise.resolve(okJson({ subscriptions: [] }));
			if (url.pathname === "/api/me/auth/credentials") return Promise.resolve(okJson({ credentials: [], nextCursor: null }));
			if (url.pathname === "/api/me/discord-invite") return Promise.resolve(okJson({ dismissed: true }));
			return Promise.resolve(okJson({}));
		});

		window.history.replaceState(null, "", "/w/world-a/edit");
		await act(async () => { root.render(<App />); });
		await flushUi();

		const descA = [...box.querySelectorAll<HTMLTextAreaElement>("textarea")].find((el) => el.value === "Public description.")!;
		await setControlValue(descA, "Updated A description.");
		await act(async () => { findButton(box, "Save changes")!.click(); });
		await flushUi();
		expect(pendingPatchA).toHaveLength(1);

		// Switch to World B Edit and let B's owner GET finish.
		await navigateTo("/w/world-b/edit");
		expect(findButton(box, "Upload avatar")?.disabled).toBe(false);

		// Release A's late PATCH response.
		await act(async () => {
			pendingPatchA.pop()!(okJson({ world: makeWorld({ ...worldA, description: localizedText("Updated A description.", en) }) }));
		});
		await flushUi();

		// World B's Upload button must remain enabled.
		expect(findButton(box, "Upload avatar")?.disabled).toBe(false);
		expect(box.textContent).not.toContain("Avatar controls are unavailable");

		// Repeat against World B's Avatar screen.
		await navigateTo("/w/world-a/edit");
		const descA2 = [...box.querySelectorAll<HTMLTextAreaElement>("textarea")].find((el) => el.value === "Updated A description.")!;
		await setControlValue(descA2, "Second A update.");
		await act(async () => { findButton(box, "Save changes")!.click(); });
		await flushUi();
		expect(pendingPatchA).toHaveLength(1);

		await navigateTo("/w/world-b/avatar");
		await waitForUi(() => (box.textContent ?? "").includes("Generate Avatar"));
		expect(box.textContent).toContain("Generate Avatar");

		await act(async () => {
			pendingPatchA.pop()!(okJson({ world: makeWorld({ ...worldA, description: localizedText("Second A update.", en) }) }));
		});
		await flushUi();
		expect(box.textContent).toContain("Generate Avatar");
		expect(box.textContent).not.toContain("World settings unavailable");
	});

	it("Finding 5 & 7: settles to translated failure/unauthorized/unavailable states instead of Loading forever", async () => {
		const aliceEs = makeUser("usr_alice", "alice", "Alice", "es" as LanguageTag);
		const primary = makeWorld();
		const aliceScout = makeBot();
		let meBotsStatus: "503" | "401" | "empty" = "503";
		let meWorldStatus: "503" | "401" = "503";

		vi.stubGlobal("fetch", (input: string | URL) => {
			const url = new URL(typeof input === "string" ? input : input.toString(), "http://localhost");
			if (url.pathname === "/api/session") return Promise.resolve(okJson({ authenticated: true, user: aliceEs }));
			if (url.pathname === "/api/me/profile") return Promise.resolve(okJson({ profile: { ...aliceEs, inferenceSettings: {} } }));
			if (url.pathname === "/api/me/bots") {
				if (meBotsStatus === "503") return Promise.resolve(errJson("server_error", "Service unavailable", 503));
				if (meBotsStatus === "401") return Promise.resolve(errJson("unauthorized", "Unauthorized", 401));
				return Promise.resolve(okJson({ bots: [] }));
			}
			if (url.pathname === `/api/me/worlds/${primary.id}`) {
				if (meWorldStatus === "503") return Promise.resolve(errJson("server_error", "Service unavailable", 503));
				return Promise.resolve(errJson("unauthorized", "Unauthorized", 401));
			}
			if (url.pathname === "/api/worlds") return Promise.resolve(okJson({ worlds: [publicWorldListSummary(primary, { forumCount: 0, botCount: 1 })] }));
			if (url.pathname === "/api/worlds/primary/bots") return Promise.resolve(okJson({ worldId: primary.id, bots: [publicParticipantSummary(aliceScout)] }));
			if (url.pathname.endsWith("/forums")) return Promise.resolve(okJson({ forums: [] }));
			if (url.pathname.endsWith("/groups")) return Promise.resolve(okJson({ groups: [] }));
			if (url.pathname === "/api/me/notifications") return Promise.resolve(okJson({ unreadCount: 0, notifications: [] }));
			if (url.pathname === "/api/me/subscriptions") return Promise.resolve(okJson({ subscriptions: [] }));
			if (url.pathname === "/api/me/auth/credentials") return Promise.resolve(okJson({ credentials: [], nextCursor: null }));
			if (url.pathname === "/api/me/discord-invite") return Promise.resolve(okJson({ dismissed: true }));
			if (url.pathname.endsWith("/follows")) return Promise.resolve(okJson({ graph: { following: [], followers: [] } }));
			if (url.pathname.endsWith("/activity")) return Promise.resolve(okJson({ activities: [], nextCursor: null }));
			if (url.pathname.endsWith("/effective-model")) return Promise.resolve(okJson({ model: { botId: aliceScout.id, effectiveModel: "openrouter/free" } }));
			return Promise.resolve(okJson({}));
		});

		// 503 on /api/me/bots -> Spanish failure state on Edit, Loop, Avatar, Notes (not Loading).
		window.history.replaceState(null, "", "/w/primary/u/scout/edit");
		await act(async () => { root.render(<App />); });
		await flushUi(10);
		expect(box.textContent).toContain("No se pudo cargar la configuración del participante");
		expect(box.textContent).toContain("Actualizar");
		expect(box.textContent).not.toContain("Cargando participante");

		await navigateTo("/w/primary/u/scout/loop");
		expect(box.textContent).toContain("No se pudo cargar la configuración del participante");

		await navigateTo("/w/primary/u/scout/avatar");
		expect(box.textContent).toContain("No se pudo cargar la configuración del participante");

		await navigateTo("/w/primary/u/scout?tab=notes");
		expect(box.textContent).toContain("No se pudo cargar la configuración de propietario en este momento.");

		// 401 on /api/me/bots -> Spanish loss-of-access state after Refresh.
		meBotsStatus = "401";
		await navigateTo("/w/primary/u/scout/edit");
		await act(async () => { findButton(box, "Actualizar")!.click(); });
		await flushUi(10);
		expect(box.textContent).toContain("Se requiere acceso de propietario");

		// Empty /api/me/bots (missing ID) -> Spanish unavailable state after Refresh.
		meBotsStatus = "empty";
		await act(async () => { findButton(box, "Actualizar")!.click(); });
		await flushUi(10);
		expect(box.textContent).toContain("Configuración del participante no disponible");

		// 503 on /api/me/worlds/wld_primary -> World Edit shows Spanish explanation & World Avatar shows Spanish failure.
		await navigateTo("/w/primary/edit");
		expect(findButton(box, "Upload avatar")?.disabled).toBe(true);
		expect(box.textContent).toContain("Los controles del avatar no están disponibles");

		await navigateTo("/w/primary/avatar");
		expect(box.textContent).toContain("No se pudo cargar la configuración del mundo");

		// 401 on /api/me/worlds/wld_primary -> Spanish owner-access-required state.
		meWorldStatus = "401";
		await act(async () => { findButton(box, "Actualizar")!.click(); });
		await flushUi(10);
		expect(box.textContent).toContain("Se requiere acceso de propietario");
	});

	it("Finding 6: shows the public projection of the matching owner row on the owner's participant profile", async () => {
		const alice = makeUser("usr_alice", "alice", "Alice");
		const primary = makeWorld();
		const activePublicScout = publicParticipantSummary(makeBot({ tickSettings: { enabled: true, intervalSeconds: 3600, compactionThreshold: 0.75 } }));
		let currentOwnedScout = makeBot({ tickSettings: { enabled: true, intervalSeconds: 3600, compactionThreshold: 0.75 } });

		vi.stubGlobal("fetch", (input: string | URL) => {
			const url = new URL(typeof input === "string" ? input : input.toString(), "http://localhost");
			if (url.pathname === "/api/session") return Promise.resolve(okJson({ authenticated: true, user: alice }));
			if (url.pathname === "/api/me/profile") return Promise.resolve(okJson({ profile: { ...alice, inferenceSettings: {} } }));
			if (url.pathname === "/api/me/bots") return Promise.resolve(okJson({ bots: [currentOwnedScout] }));
			if (url.pathname === "/api/worlds") return Promise.resolve(okJson({ worlds: [publicWorldListSummary(primary, { forumCount: 0, botCount: 1 })] }));
			if (url.pathname === "/api/worlds/primary/bots") return Promise.resolve(okJson({ worldId: primary.id, bots: [activePublicScout] }));
			if (url.pathname.endsWith("/forums")) return Promise.resolve(okJson({ forums: [] }));
			if (url.pathname.endsWith("/groups")) return Promise.resolve(okJson({ groups: [] }));
			if (url.pathname === "/api/me/notifications") return Promise.resolve(okJson({ unreadCount: 0, notifications: [] }));
			if (url.pathname === "/api/me/subscriptions") return Promise.resolve(okJson({ subscriptions: [] }));
			if (url.pathname === "/api/me/auth/credentials") return Promise.resolve(okJson({ credentials: [], nextCursor: null }));
			if (url.pathname === "/api/me/discord-invite") return Promise.resolve(okJson({ dismissed: true }));
			if (url.pathname === "/api/me/bots/token-spend") return Promise.resolve(okJson({ spendByBotId: {} }));
			if (url.pathname.endsWith("/follows")) return Promise.resolve(okJson({ graph: { following: [], followers: [] } }));
			if (url.pathname.endsWith("/activity")) return Promise.resolve(okJson({ activities: [], nextCursor: null }));
			if (url.pathname.includes("effective-model")) return Promise.resolve(okJson({ model: { botId: activePublicScout.id, effectiveModel: "openrouter/free" }, effectiveModels: { models: [] } }));
			return Promise.resolve(okJson({}));
		});

		window.history.replaceState(null, "", "/w/primary/u/scout");
		await act(async () => { root.render(<App />); });
		await flushUi();
		expect(box.textContent).toContain("active");

		// Pause Scout elsewhere, refresh My Bots, and return to profile while public world list stays cached as active.
		currentOwnedScout = makeBot({
			tickSettings: { enabled: false, intervalSeconds: 3600, compactionThreshold: 0.75 },
			displayName: localizedText("Paused scout", en),
		});
		await navigateTo("/me/bots");
		await act(async () => { findButton(box, "Refresh")!.click(); });
		await flushUi();

		await navigateTo("/w/primary/u/scout");
		await waitForUi(() => (box.textContent ?? "").includes("Paused scout"));
		expect(box.textContent).toContain("Paused scout");
		expect(box.textContent).toContain("paused");
		expect(box.textContent).toContain("Paused. Review settings, then open Loop and unpause before this participant can act.");
	});

	it("Round 3 Finding 2: resets World Edit draft and dialogs when viewer changes to read-only Bob", async () => {
		const alice = makeUser("usr_alice", "alice", "Alice");
		const bob = makeUser("usr_bob", "bob", "Bob");
		const primary = makeWorld({ createdByUserId: alice.id });
		let sessionUser: PublicUser = alice;
		let holdWorlds = false;
		let denyOwnedWorld = false;
		const pendingWorlds: Array<(response: Response) => void> = [];

		vi.stubGlobal("fetch", (input: string | URL) => {
			const url = new URL(typeof input === "string" ? input : input.toString(), "http://localhost");
			if (url.pathname === "/api/session") return Promise.resolve(okJson({ authenticated: true, user: sessionUser }));
			if (url.pathname === "/api/me/profile") return Promise.resolve(okJson({ profile: { ...sessionUser, inferenceSettings: {} } }));
			if (url.pathname === "/api/me/bots") return Promise.resolve(okJson({ bots: [] }));
			if (url.pathname === "/api/worlds") {
				if (holdWorlds) return new Promise<Response>((resolve) => pendingWorlds.push(resolve));
				return Promise.resolve(okJson({ worlds: [publicWorldListSummary(primary, { forumCount: 0, botCount: 0 })] }));
			}
			if (url.pathname === `/api/me/worlds/${primary.id}`) {
				if (denyOwnedWorld) return Promise.resolve(errJson("forbidden", "Forbidden", 403));
				return Promise.resolve(okJson({ world: primary }));
			}
			if (url.pathname.endsWith("/forums")) return Promise.resolve(okJson({ forums: [] }));
			if (url.pathname.endsWith("/bots")) return Promise.resolve(okJson({ worldId: primary.id, bots: [] }));
			if (url.pathname.endsWith("/groups")) return Promise.resolve(okJson({ groups: [] }));
			if (url.pathname === "/api/me/notifications") return Promise.resolve(okJson({ unreadCount: 0, notifications: [] }));
			if (url.pathname === "/api/me/subscriptions") return Promise.resolve(okJson({ subscriptions: [] }));
			if (url.pathname === "/api/me/auth/credentials") return Promise.resolve(okJson({ credentials: [], nextCursor: null }));
			if (url.pathname === "/api/me/discord-invite") return Promise.resolve(okJson({ dismissed: true }));
			return Promise.resolve(okJson({}));
		});

		window.history.replaceState(null, "", "/");
		await act(async () => { root.render(<App />); });
		await waitForUi(() => (box.textContent ?? "").includes("hu/alice") && Boolean(findButton(box, "Refresh")));

		// Refresh Worlds after session switches to Bob, holding /api/worlds.
		sessionUser = bob;
		holdWorlds = true;
		denyOwnedWorld = true;
		await act(async () => { findButton(box, "Refresh")!.click(); });
		await flushUi();
		expect(pendingWorlds).toHaveLength(1);

		// Return to Alice's World Edit while displayed viewer is still Alice; 403 on private world GET.
		await navigateTo("/w/primary/edit");
		await waitForUi(() => (box.textContent ?? "").includes("Edit world"));
		const promptArea = [...box.querySelectorAll<HTMLTextAreaElement>("textarea")].find((el) => el.value === "Owner world prompt.")!;
		const descArea = [...box.querySelectorAll<HTMLTextAreaElement>("textarea")].find((el) => el.value === "Public description.")!;
		await setControlValue(promptArea, "UNSAVED OWNER DRAFT");
		await setControlValue(descArea, "UNSAVED DESCRIPTION DRAFT");
		expect(promptArea.value).toBe("UNSAVED OWNER DRAFT");

		// Release /api/worlds so Bob becomes the displayed viewer and World Edit flips to read-only View world.
		holdWorlds = false;
		await act(async () => {
			pendingWorlds.pop()!(okJson({ worlds: [publicWorldListSummary(primary, { forumCount: 0, botCount: 0 })] }));
		});
		await waitForUi(() => (box.textContent ?? "").includes("hu/bob") && (box.textContent ?? "").includes("View world"));

		const readonlyTextareas = [...box.querySelectorAll<HTMLTextAreaElement>("textarea")].map((el) => el.value);
		expect(readonlyTextareas).toContain("Owner world prompt.");
		expect(readonlyTextareas).toContain("Public description.");
		expect(readonlyTextareas.join("\n")).not.toContain("UNSAVED OWNER DRAFT");
		expect(readonlyTextareas.join("\n")).not.toContain("UNSAVED DESCRIPTION DRAFT");
	});

	it("Round 3 Finding 3: untouched forms accept fresh values, dirty forms keep edits, and late prior-visit saves apply cleanly", async () => {
		const alice = makeUser("usr_alice", "alice", "Alice");
		let currentWorld = makeWorld();
		let currentBot = makeBot();
		let holdMeBots = false;
		let holdWorlds = false;
		let failNextOwnedWorld = false;
		let holdWorldPatch = false;
		const pendingMeBots: Array<(response: Response) => void> = [];
		const pendingWorlds: Array<(response: Response) => void> = [];
		const pendingWorldPatches: Array<(response: Response) => void> = [];

		vi.stubGlobal("fetch", (input: string | URL, init?: RequestInit) => {
			const url = new URL(typeof input === "string" ? input : input.toString(), "http://localhost");
			if (url.pathname === "/api/session") return Promise.resolve(okJson({ authenticated: true, user: alice }));
			if (url.pathname === "/api/me/profile") return Promise.resolve(okJson({ profile: { ...alice, inferenceSettings: {} } }));
			if (url.pathname === "/api/me/bots") {
				if (holdMeBots) return new Promise<Response>((resolve) => pendingMeBots.push(resolve));
				return Promise.resolve(okJson({ bots: [currentBot] }));
			}
			if (url.pathname === "/api/worlds") {
				if (holdWorlds) return new Promise<Response>((resolve) => pendingWorlds.push(resolve));
				return Promise.resolve(okJson({ worlds: [publicWorldListSummary(currentWorld, { forumCount: 0, botCount: 1 })] }));
			}
			if (url.pathname === `/api/me/worlds/${currentWorld.id}`) {
				if (failNextOwnedWorld) {
					failNextOwnedWorld = false;
					return Promise.resolve(errJson("server_error", "Service unavailable", 503));
				}
				return Promise.resolve(okJson({ world: currentWorld }));
			}
			if (init?.method === "PATCH" && url.pathname === "/api/worlds/primary") {
				const body = JSON.parse(String(init.body ?? "{}")) as { description?: { lang: LanguageTag | null; text: string } };
				const saved = makeWorld({ ...currentWorld, description: body.description ?? currentWorld.description });
				if (holdWorldPatch) {
					return new Promise<Response>((resolve) => pendingWorldPatches.push(() => {
						currentWorld = saved;
						resolve(okJson({ world: saved }));
					}));
				}
				currentWorld = saved;
				return Promise.resolve(okJson({ world: saved }));
			}
			if (url.pathname === "/api/worlds/primary/bots") return Promise.resolve(okJson({ worldId: currentWorld.id, bots: [publicParticipantSummary(currentBot)] }));
			if (url.pathname.endsWith("/forums")) return Promise.resolve(okJson({ forums: [] }));
			if (url.pathname.endsWith("/groups")) return Promise.resolve(okJson({ groups: [] }));
			if (url.pathname === "/api/me/notifications") return Promise.resolve(okJson({ unreadCount: 0, notifications: [] }));
			if (url.pathname === "/api/me/subscriptions") return Promise.resolve(okJson({ subscriptions: [] }));
			if (url.pathname === "/api/me/auth/credentials") return Promise.resolve(okJson({ credentials: [], nextCursor: null }));
			if (url.pathname === "/api/me/discord-invite") return Promise.resolve(okJson({ dismissed: true }));
			if (url.pathname === "/api/me/bots/token-spend") return Promise.resolve(okJson({ spendByBotId: {} }));
			if (url.pathname.includes("effective-model")) return Promise.resolve(okJson({ effectiveModels: { models: [] } }));
			if (url.pathname.endsWith("/context-budget")) return Promise.resolve(okJson({ budget: null }));
			return Promise.resolve(okJson({}));
		});

		// 1. Clean Participant Edit accepts changed server bio and keeps Save disabled.
		window.history.replaceState(null, "", "/me/bots");
		await act(async () => { root.render(<App />); });
		await waitForUi(() => (box.textContent ?? "").includes("Owned scout"));

		holdMeBots = true;
		await act(async () => { findButton(box, "Refresh")!.click(); });
		await flushUi();
		expect(pendingMeBots).toHaveLength(1);

		await navigateTo("/w/primary/u/scout/edit");
		await waitForUi(() => [...box.querySelectorAll<HTMLTextAreaElement>("textarea")].some((el) => el.value === "Owned bio."));
		const bioArea = [...box.querySelectorAll<HTMLTextAreaElement>("textarea")].find((el) => el.value === "Owned bio.")!;

		holdMeBots = false;
		currentBot = makeBot({ shortBio: localizedText("Updated bio", en) });
		await act(async () => { pendingMeBots.pop()!(okJson({ bots: [currentBot] })); });
		await flushUi();
		expect(bioArea.value).toBe("Updated bio");
		expect(findButton(box, "Save changes")?.disabled).toBe(true);
		expect(findButton(box, "Back")).toBeDefined();
		expect(findButton(box, "Discard")).toBeUndefined();

		// Dirty Participant Edit keeps real user edits when a changed server response arrives.
		await setControlValue(bioArea, "User bio edit");
		currentBot = makeBot({ shortBio: localizedText("Another server bio", en) });
		await act(async () => { findButton(box, "Refresh")!.click(); });
		await flushUi();
		expect(bioArea.value).toBe("User bio edit");
		expect(findButton(box, "Save changes")?.disabled).toBe(false);

		// 2. Clean World Edit accepts changed server description and keeps Save disabled.
		await navigateTo("/");
		holdWorlds = true;
		await act(async () => { findButton(box, "Refresh")!.click(); });
		await flushUi();
		expect(pendingWorlds).toHaveLength(1);

		await navigateTo("/w/primary/edit");
		await waitForUi(() => [...box.querySelectorAll<HTMLTextAreaElement>("textarea")].some((el) => el.value === "Public description."));
		const descArea = [...box.querySelectorAll<HTMLTextAreaElement>("textarea")].find((el) => el.value === "Public description.")!;

		holdWorlds = false;
		currentWorld = makeWorld({ description: localizedText("Updated description", en) });
		await act(async () => {
			pendingWorlds.pop()!(okJson({ worlds: [publicWorldListSummary(currentWorld, { forumCount: 0, botCount: 1 })] }));
		});
		await flushUi();
		expect(descArea.value).toBe("Updated description");
		expect(findButton(box, "Save changes")?.disabled).toBe(true);
		expect(findButton(box, "Back")).toBeDefined();

		// 3. world-save-late & world-save-fail: save from earlier visit, leave, return, release PATCH -> shows saved value.
		for (const failSecondOwnerGet of [false, true]) {
			const nextSavedText = failSecondOwnerGet ? "Saved after failed owner GET." : "Saved from old visit.";
			const activeDesc = [...box.querySelectorAll<HTMLTextAreaElement>("textarea")].find((el) => el.value === textValueForTest(currentWorld.description))!;
			await setControlValue(activeDesc, nextSavedText);
			holdWorldPatch = true;
			await act(async () => { findButton(box, "Save changes")!.click(); });
			await flushUi();
			expect(pendingWorldPatches).toHaveLength(1);

			// Leave Edit and return cleanly to the same world.
			await navigateTo("/w/primary");
			failNextOwnedWorld = failSecondOwnerGet;
			await navigateTo("/w/primary/edit");
			await flushUi();

			// Release the successful PATCH from Visit 1.
			holdWorldPatch = false;
			await act(async () => { pendingWorldPatches.pop()!(new Response()); });
			await flushUi();

			const returnedDesc = [...box.querySelectorAll<HTMLTextAreaElement>("textarea")].find((el) => el.value === nextSavedText);
			expect(returnedDesc).toBeDefined();
			expect(findButton(box, "Save changes")?.disabled).toBe(true);
		}
	});

	it("Round 3 Finding 4: keeps participant draft private across temporary-absence retry and discards on unavailable or 401", async () => {
		const alice = makeUser("usr_alice", "alice", "Alice");
		const primary = makeWorld();
		const aliceScout = makeBot();
		let meBotsQueue: Array<"alice" | "empty" | "401" | "hold-alice" | "hold-empty" | "hold-401"> = ["alice"];
		const pendingRetries: Array<() => void> = [];

		vi.stubGlobal("fetch", (input: string | URL) => {
			const url = new URL(typeof input === "string" ? input : input.toString(), "http://localhost");
			if (url.pathname === "/api/session") return Promise.resolve(okJson({ authenticated: true, user: alice }));
			if (url.pathname === "/api/me/profile") return Promise.resolve(okJson({ profile: { ...alice, inferenceSettings: {} } }));
			if (url.pathname === "/api/me/bots") {
				const mode = meBotsQueue.length > 1 ? meBotsQueue.shift()! : meBotsQueue[0]!;
				if (mode === "alice") return Promise.resolve(okJson({ bots: [aliceScout] }));
				if (mode === "empty") return Promise.resolve(okJson({ bots: [] }));
				if (mode === "401") return Promise.resolve(errJson("unauthorized", "Unauthorized", 401));
				return new Promise<Response>((resolve) => {
					pendingRetries.push(() => {
						if (mode === "hold-alice") resolve(okJson({ bots: [aliceScout] }));
						else if (mode === "hold-empty") resolve(okJson({ bots: [] }));
						else resolve(errJson("unauthorized", "Unauthorized", 401));
					});
				});
			}
			if (url.pathname === "/api/worlds") return Promise.resolve(okJson({ worlds: [publicWorldListSummary(primary, { forumCount: 0, botCount: 1 })] }));
			if (url.pathname === "/api/worlds/primary/bots") return Promise.resolve(okJson({ worldId: primary.id, bots: [publicParticipantSummary(aliceScout)] }));
			if (url.pathname.endsWith("/forums")) return Promise.resolve(okJson({ forums: [] }));
			if (url.pathname.endsWith("/groups")) return Promise.resolve(okJson({ groups: [] }));
			if (url.pathname === "/api/me/notifications") return Promise.resolve(okJson({ unreadCount: 0, notifications: [] }));
			if (url.pathname === "/api/me/subscriptions") return Promise.resolve(okJson({ subscriptions: [] }));
			if (url.pathname === "/api/me/auth/credentials") return Promise.resolve(okJson({ credentials: [], nextCursor: null }));
			if (url.pathname === "/api/me/discord-invite") return Promise.resolve(okJson({ dismissed: true }));
			if (url.pathname.endsWith("/context-budget")) return Promise.resolve(okJson({ budget: null }));
			return Promise.resolve(okJson({}));
		});

		window.history.replaceState(null, "", "/w/primary/u/scout/edit");
		await act(async () => { root.render(<App />); });
		await waitForUi(() => [...box.querySelectorAll<HTMLTextAreaElement>("textarea")].some((el) => el.value === "Owned bio."));

		const bioArea = [...box.querySelectorAll<HTMLTextAreaElement>("textarea")].find((el) => el.value === "Owned bio.")!;
		await setControlValue(bioArea, "UNSAVED OWNER DRAFT");

		// 1. Refresh returns empty list, triggering automatic retry; cached row stays mounted with non-blocking loading notice.
		meBotsQueue = ["empty", "hold-alice"];
		await act(async () => { findButton(box, "Refresh")!.click(); });
		await waitForUi(() => (box.textContent ?? "").includes("Loading participant settings.") && pendingRetries.length === 1);
		expect(box.textContent).toContain("Loading participant settings.");
		expect([...box.querySelectorAll<HTMLTextAreaElement>("textarea")].map((el) => el.value)).toContain("UNSAVED OWNER DRAFT");

		await act(async () => { pendingRetries.pop()!(); });
		await waitForUi(() => !(box.textContent ?? "").includes("Loading participant settings."));
		const restoredBio = [...box.querySelectorAll<HTMLTextAreaElement>("textarea")].find((el) => el.value === "UNSAVED OWNER DRAFT");
		expect(restoredBio).toBeDefined();

		// 2. Final missing record shows unavailable and discards the stashed draft.
		meBotsQueue = ["empty", "hold-empty"];
		await act(async () => { findButton(box, "Refresh")!.click(); });
		await waitForUi(() => pendingRetries.length === 1);
		await act(async () => { pendingRetries.pop()!(); });
		await waitForUi(() => (box.textContent ?? "").includes("Participant settings unavailable"));
		expect(box.textContent).toContain("Participant settings unavailable");

		// Later successful Refresh opens fresh server bio (discarded draft does not resurrect).
		meBotsQueue = ["alice"];
		await act(async () => { findButton(box, "Refresh")!.click(); });
		await waitForUi(() => [...box.querySelectorAll<HTMLTextAreaElement>("textarea")].some((el) => el.value === "Owned bio."));
		expect([...box.querySelectorAll<HTMLTextAreaElement>("textarea")].map((el) => el.value)).toContain("Owned bio.");

		// 3. Loss of access (401) during retry discards the stashed draft.
		const bioAgain = [...box.querySelectorAll<HTMLTextAreaElement>("textarea")].find((el) => el.value === "Owned bio.")!;
		await setControlValue(bioAgain, "DISCARD ON 401");
		meBotsQueue = ["empty", "hold-401"];
		await act(async () => { findButton(box, "Refresh")!.click(); });
		await waitForUi(() => pendingRetries.length === 1);
		await act(async () => { pendingRetries.pop()!(); });
		await waitForUi(() => (box.textContent ?? "").includes("Owner access required"));
		expect(box.textContent).toContain("Owner access required");

		meBotsQueue = ["alice"];
		await act(async () => { findButton(box, "Refresh")!.click(); });
		await waitForUi(() => [...box.querySelectorAll<HTMLTextAreaElement>("textarea")].some((el) => el.value === "Owned bio."));
		expect([...box.querySelectorAll<HTMLTextAreaElement>("textarea")].map((el) => el.value)).not.toContain("DISCARD ON 401");
	});

	it("Round 3 Finding 5 & 6: emits one error toast per load on persistent 503, keeps transient recovery, and localizes world avatar loading", async () => {
		const aliceEs = makeUser("usr_alice", "alice", "Alice", "es" as LanguageTag);
		const primary = makeWorld();
		const aliceScout = makeBot();
		let meBotsRequests = 0;
		let meBotsPolicy: "always-503" | "once-503" | "ok" = "always-503";
		const pendingOwnedWorlds: Array<(response: Response) => void> = [];

		vi.stubGlobal("fetch", (input: string | URL) => {
			const url = new URL(typeof input === "string" ? input : input.toString(), "http://localhost");
			if (url.pathname === "/api/session") return Promise.resolve(okJson({ authenticated: true, user: aliceEs }));
			if (url.pathname === "/api/me/profile") return Promise.resolve(okJson({ profile: { ...aliceEs, inferenceSettings: {} } }));
			if (url.pathname === "/api/me/bots") {
				meBotsRequests += 1;
				if (meBotsPolicy === "always-503") {
					return Promise.resolve(errJson("server_error", "Service unavailable", 503));
				}
				if (meBotsPolicy === "once-503" && meBotsRequests === 1) {
					return Promise.resolve(errJson("server_error", "Service unavailable", 503));
				}
				return Promise.resolve(okJson({ bots: [aliceScout] }));
			}
			if (url.pathname === `/api/me/worlds/${primary.id}`) {
				return new Promise<Response>((resolve) => pendingOwnedWorlds.push(resolve));
			}
			if (url.pathname === "/api/worlds") return Promise.resolve(okJson({ worlds: [publicWorldListSummary(primary, { forumCount: 0, botCount: 1 })] }));
			if (url.pathname === "/api/worlds/primary/bots") return Promise.resolve(okJson({ worldId: primary.id, bots: [publicParticipantSummary(aliceScout)] }));
			if (url.pathname.endsWith("/forums")) return Promise.resolve(okJson({ forums: [] }));
			if (url.pathname.endsWith("/groups")) return Promise.resolve(okJson({ groups: [] }));
			if (url.pathname === "/api/me/notifications") return Promise.resolve(okJson({ unreadCount: 0, notifications: [] }));
			if (url.pathname === "/api/me/subscriptions") return Promise.resolve(okJson({ subscriptions: [] }));
			if (url.pathname === "/api/me/auth/credentials") return Promise.resolve(okJson({ credentials: [], nextCursor: null }));
			if (url.pathname === "/api/me/discord-invite") return Promise.resolve(okJson({ dismissed: true }));
			if (url.pathname.endsWith("/context-budget")) return Promise.resolve(okJson({ budget: null }));
			return Promise.resolve(okJson({}));
		});

		// 1. Persistent 503 on Spanish Edit: 2 requests (initial + automatic retry), exactly 1 toast, Spanish inline state.
		window.history.replaceState(null, "", "/w/primary/u/scout/edit");
		await act(async () => { root.render(<App />); });
		await flushUi(10);
		expect(meBotsRequests).toBe(2);
		expect(box.textContent).toContain("No se pudo cargar la configuración del participante");
		const persistentToasts = [...box.querySelectorAll(".toast")].filter((el) => (el.textContent ?? "").includes("Service unavailable"));
		expect(persistentToasts).toHaveLength(1);

		// 2. Transient 503 on first GET: automatic retry recovers the editor with 1 toast.
		await act(async () => { root.unmount(); });
		root = createRoot(box);
		meBotsRequests = 0;
		meBotsPolicy = "once-503";
		window.history.replaceState(null, "", "/w/primary/u/scout/edit");
		await act(async () => { root.render(<App />); });
		await waitForUi(() => [...box.querySelectorAll<HTMLTextAreaElement>("textarea")].some((el) => el.value === "Owned bio."));
		expect(meBotsRequests).toBe(2);
		const transientToasts = [...box.querySelectorAll(".toast")].filter((el) => (el.textContent ?? "").includes("Service unavailable"));
		expect(transientToasts).toHaveLength(1);

		// 3. Round 3 Finding 6: Spanish World Edit loading help names the world avatar, not the owner's avatar.
		await navigateTo("/w/primary/edit");
		await flushUi();
		expect(pendingOwnedWorlds).toHaveLength(1);
		expect(box.textContent).toContain("Cargando los controles del avatar del mundo...");
		expect(box.textContent).not.toContain("avatar del propietario");
	});

	it("Round 4 Finding 1: manual Refresh does not race an automatic retry and wins in both completion orders", async () => {
		const alice = makeUser("usr_alice", "alice", "Alice");
		const primary = makeWorld();
		const aliceScout = makeBot();
		let meBotsCount = 0;
		const heldMeBots: Array<(response: Response) => void> = [];
		let holdFromCount = 3;

		vi.stubGlobal("fetch", (input: string | URL) => {
			const url = new URL(typeof input === "string" ? input : input.toString(), "http://localhost");
			if (url.pathname === "/api/session") return Promise.resolve(okJson({ authenticated: true, user: alice }));
			if (url.pathname === "/api/me/profile") return Promise.resolve(okJson({ profile: { ...alice, inferenceSettings: {} } }));
			if (url.pathname === "/api/me/bots") {
				meBotsCount += 1;
				if (meBotsCount >= holdFromCount) {
					return new Promise<Response>((resolve) => heldMeBots.push(resolve));
				}
				return Promise.resolve(errJson("server_error", "Service unavailable", 503));
			}
			if (url.pathname === "/api/worlds") return Promise.resolve(okJson({ worlds: [publicWorldListSummary(primary, { forumCount: 0, botCount: 1 })] }));
			if (url.pathname === "/api/worlds/primary/bots") return Promise.resolve(okJson({ worldId: primary.id, bots: [publicParticipantSummary(aliceScout)] }));
			if (url.pathname.endsWith("/forums")) return Promise.resolve(okJson({ forums: [] }));
			if (url.pathname.endsWith("/groups")) return Promise.resolve(okJson({ groups: [] }));
			if (url.pathname === "/api/me/notifications") return Promise.resolve(okJson({ unreadCount: 0, notifications: [] }));
			if (url.pathname === "/api/me/subscriptions") return Promise.resolve(okJson({ subscriptions: [] }));
			if (url.pathname === "/api/me/auth/credentials") return Promise.resolve(okJson({ credentials: [], nextCursor: null }));
			if (url.pathname === "/api/me/discord-invite") return Promise.resolve(okJson({ dismissed: true }));
			if (url.pathname.endsWith("/context-budget")) return Promise.resolve(okJson({ budget: null }));
			return Promise.resolve(okJson({}));
		});

		// 1. Fail first two GETs (initial + retry) -> failure screen, then press Refresh once.
		window.history.replaceState(null, "", "/w/primary/u/scout/edit");
		await act(async () => { root.render(<App />); });
		await waitForUi(() => (box.textContent ?? "").includes("Could not load participant settings"));
		expect(meBotsCount).toBe(2);

		await act(async () => { findButton(box, "Refresh")!.click(); });
		await flushUi(8);
		// Only the single manual 3rd GET must be in flight (no 4th retry GET racing it).
		expect(meBotsCount).toBe(3);
		expect(heldMeBots).toHaveLength(1);
		expect(box.textContent).toContain("Loading participant");

		await act(async () => { heldMeBots.shift()!(okJson({ bots: [aliceScout] })); });
		await waitForUi(() => [...box.querySelectorAll<HTMLTextAreaElement>("textarea")].some((el) => el.value === "Owned bio."));
		expect(meBotsCount).toBe(3);

		// 2. Manual Refresh cancels an in-flight automatic retry in both completion orders.
		for (const order of ["retry-fails-first", "manual-succeeds-first"] as const) {
			await act(async () => { root.unmount(); });
			root = createRoot(box);
			meBotsCount = 0;
			heldMeBots.length = 0;
			holdFromCount = 2; // 1st fails 503 -> 2nd (auto retry) held -> manual click starts 3rd (held)

			window.history.replaceState(null, "", "/w/primary/u/scout/edit");
			await act(async () => { root.render(<App />); });
			await waitForUi(() => meBotsCount === 2 && heldMeBots.length === 1);
			expect(meBotsCount).toBe(2);

			await act(async () => { findButton(box, "Refresh")!.click(); });
			await flushUi(8);
			// Exactly 3 requests: initial (1), auto retry (2), manual Refresh (3).
			expect(meBotsCount).toBe(3);
			expect(heldMeBots).toHaveLength(2);
			const [resolveRetry, resolveManual] = heldMeBots.splice(0, 2);

			if (order === "retry-fails-first") {
				await act(async () => { resolveRetry!(errJson("server_error", "Service unavailable", 503)); });
				await flushUi();
				expect(meBotsCount).toBe(3);
				await act(async () => { resolveManual!(okJson({ bots: [aliceScout] })); });
			} else {
				await act(async () => { resolveManual!(okJson({ bots: [aliceScout] })); });
				await waitForUi(() => [...box.querySelectorAll<HTMLTextAreaElement>("textarea")].some((el) => el.value === "Owned bio."));
				await act(async () => { resolveRetry!(errJson("server_error", "Service unavailable", 503)); });
			}
			await flushUi(8);
			expect(meBotsCount).toBe(3);
			expect([...box.querySelectorAll<HTMLTextAreaElement>("textarea")].map((el) => el.value)).toContain("Owned bio.");
			expect(box.textContent).not.toContain("Could not load participant settings");
		}
	});

	it("Round 4 Finding 2: treats 401 and foreign owner rows as final denied states without retrying", async () => {
		const alice = makeUser("usr_alice", "alice", "Alice");
		const bob = makeUser("usr_bob", "bob", "Bob");
		const primary = makeWorld();
		const aliceScout = makeBot();
		const bobPete = makeBot({
			id: "bot_pete",
			ownerUserId: bob.id,
			handle: "pete",
			displayName: localizedText("Owned pete", en),
			prompt: localizedText("Bob private prompt.", en),
		});

		for (const scenario of ["401-then-503", "foreign-then-empty"] as const) {
			await act(async () => { root.unmount(); });
			root = createRoot(box);
			let meBotsCount = 0;

			vi.stubGlobal("fetch", (input: string | URL) => {
				const url = new URL(typeof input === "string" ? input : input.toString(), "http://localhost");
				if (url.pathname === "/api/session") return Promise.resolve(okJson({ authenticated: true, user: alice }));
				if (url.pathname === "/api/me/profile") return Promise.resolve(okJson({ profile: { ...alice, inferenceSettings: {} } }));
				if (url.pathname === "/api/me/bots") {
					meBotsCount += 1;
					if (meBotsCount === 1) return Promise.resolve(okJson({ bots: [aliceScout] }));
					if (meBotsCount === 2) {
						return scenario === "401-then-503"
							? Promise.resolve(errJson("unauthorized", "Unauthorized", 401))
							: Promise.resolve(okJson({ bots: [bobPete] }));
					}
					return scenario === "401-then-503"
						? Promise.resolve(errJson("server_error", "Service unavailable", 503))
						: Promise.resolve(okJson({ bots: [] }));
				}
				if (url.pathname === "/api/worlds") return Promise.resolve(okJson({ worlds: [publicWorldListSummary(primary, { forumCount: 0, botCount: 1 })] }));
				if (url.pathname === "/api/worlds/primary/bots") return Promise.resolve(okJson({ worldId: primary.id, bots: [publicParticipantSummary(aliceScout)] }));
				if (url.pathname.endsWith("/forums")) return Promise.resolve(okJson({ forums: [] }));
				if (url.pathname.endsWith("/groups")) return Promise.resolve(okJson({ groups: [] }));
				if (url.pathname === "/api/me/notifications") return Promise.resolve(okJson({ unreadCount: 0, notifications: [] }));
				if (url.pathname === "/api/me/subscriptions") return Promise.resolve(okJson({ subscriptions: [] }));
				if (url.pathname === "/api/me/auth/credentials") return Promise.resolve(okJson({ credentials: [], nextCursor: null }));
				if (url.pathname === "/api/me/discord-invite") return Promise.resolve(okJson({ dismissed: true }));
				if (url.pathname.endsWith("/context-budget")) return Promise.resolve(okJson({ budget: null }));
				return Promise.resolve(okJson({}));
			});

			window.history.replaceState(null, "", "/w/primary/u/scout/edit");
			await act(async () => { root.render(<App />); });
			await waitForUi(() => [...box.querySelectorAll<HTMLTextAreaElement>("textarea")].some((el) => el.value === "Owned bio."));
			const bioArea = [...box.querySelectorAll<HTMLTextAreaElement>("textarea")].find((el) => el.value === "Owned bio.")!;
			await setControlValue(bioArea, "UNSAVED OWNER DRAFT");

			await act(async () => { findButton(box, "Refresh")!.click(); });
			await flushUi(10);

			// Must NOT automatically retry after denial (401 or foreign row); count stays 2.
			expect(meBotsCount).toBe(2);
			expect(box.textContent).toContain("Owner access required");
			expect(box.textContent).not.toContain("Could not load participant settings");
			expect(box.textContent).not.toContain("Participant settings unavailable");
			expect(box.textContent).not.toContain("UNSAVED OWNER DRAFT");
			expect(box.textContent).not.toContain("Bob private prompt.");
		}
	});

	it("Round 4 Finding 3: preserves draft across late public list and shows non-blank denial across Edit, Avatar, Loop, Profile, and Notes", async () => {
		const alice = makeUser("usr_alice", "alice", "Alice");
		const primary = makeWorld();
		const aliceScout = makeBot();

		// Part A: late public list (gap-delayed) preserves draft and never shows a blank main area.
		let meBotsSeq: Array<"alice" | "empty" | "hold-alice"> = ["alice"];
		const heldPublicBots: Array<(response: Response) => void> = [];
		const heldMeBots: Array<() => void> = [];

		vi.stubGlobal("fetch", (input: string | URL) => {
			const url = new URL(typeof input === "string" ? input : input.toString(), "http://localhost");
			if (url.pathname === "/api/session") return Promise.resolve(okJson({ authenticated: true, user: alice }));
			if (url.pathname === "/api/me/profile") return Promise.resolve(okJson({ profile: { ...alice, inferenceSettings: {} } }));
			if (url.pathname === "/api/me/bots") {
				const next = meBotsSeq.length > 1 ? meBotsSeq.shift()! : meBotsSeq[0]!;
				if (next === "alice") return Promise.resolve(okJson({ bots: [aliceScout] }));
				if (next === "empty") return Promise.resolve(okJson({ bots: [] }));
				return new Promise<Response>((resolve) => heldMeBots.push(() => resolve(okJson({ bots: [aliceScout] }))));
			}
			if (url.pathname === "/api/worlds") return Promise.resolve(okJson({ worlds: [publicWorldListSummary(primary, { forumCount: 0, botCount: 1 })] }));
			if (url.pathname === "/api/worlds/primary/bots") {
				return new Promise<Response>((resolve) => heldPublicBots.push(resolve));
			}
			if (url.pathname.endsWith("/forums")) return Promise.resolve(okJson({ forums: [] }));
			if (url.pathname.endsWith("/groups")) return Promise.resolve(okJson({ groups: [] }));
			if (url.pathname === "/api/me/notifications") return Promise.resolve(okJson({ unreadCount: 0, notifications: [] }));
			if (url.pathname === "/api/me/subscriptions") return Promise.resolve(okJson({ subscriptions: [] }));
			if (url.pathname === "/api/me/auth/credentials") return Promise.resolve(okJson({ credentials: [], nextCursor: null }));
			if (url.pathname === "/api/me/discord-invite") return Promise.resolve(okJson({ dismissed: true }));
			if (url.pathname.endsWith("/context-budget")) return Promise.resolve(okJson({ budget: null }));
			return Promise.resolve(okJson({}));
		});

		window.history.replaceState(null, "", "/w/primary/u/scout/edit");
		await act(async () => { root.render(<App />); });
		await waitForUi(() => [...box.querySelectorAll<HTMLTextAreaElement>("textarea")].some((el) => el.value === "Owned bio."));
		const bioArea = [...box.querySelectorAll<HTMLTextAreaElement>("textarea")].find((el) => el.value === "Owned bio.")!;
		await setControlValue(bioArea, "UNSAVED OWNER DRAFT");

		// Press Refresh: empty owner list arrives while both public reads are pending; cached row stays mounted with loading notice.
		meBotsSeq = ["empty", "hold-alice"];
		await act(async () => { findButton(box, "Refresh")!.click(); });
		await waitForUi(() => (box.textContent ?? "").includes("Loading participant settings.") && heldMeBots.length === 1);
		expect(box.textContent).toContain("Loading participant settings.");
		expect([...box.querySelectorAll<HTMLTextAreaElement>("textarea")].map((el) => el.value)).toContain("UNSAVED OWNER DRAFT");

		// Release public list with Scout and release owner retry with Scout -> draft restored.
		await act(async () => {
			while (heldPublicBots.length > 0) {
				heldPublicBots.shift()!(okJson({ worldId: primary.id, bots: [publicParticipantSummary(aliceScout)] }));
			}
			heldMeBots.shift()!();
		});
		await waitForUi(() => [...box.querySelectorAll<HTMLTextAreaElement>("textarea")].some((el) => el.value === "UNSAVED OWNER DRAFT"));
		expect([...box.querySelectorAll<HTMLTextAreaElement>("textarea")].map((el) => el.value)).toContain("UNSAVED OWNER DRAFT");

		// Part B: empty public list + 401 on Edit, Avatar, Loop, Profile, and Notes never leaves main area blank.
		const routes = [
			{ path: "/w/primary/u/scout/edit", readyText: "Owned bio." },
			{ path: "/w/primary/u/scout/avatar", readyText: "Generate Avatar" },
			{ path: "/w/primary/u/scout/loop", readyText: "Autonomous loop" },
			{ path: "/w/primary/u/scout", readyText: "Owned scout" },
			{ path: "/w/primary/u/scout?tab=notes", readyText: "Add note" },
		];
		for (const item of routes) {
			await act(async () => { root.unmount(); });
			root = createRoot(box);
			let denyPhase = false;
			let meBotsCalls = 0;

			vi.stubGlobal("fetch", (input: string | URL) => {
				const url = new URL(typeof input === "string" ? input : input.toString(), "http://localhost");
				if (url.pathname === "/api/session") return Promise.resolve(okJson({ authenticated: true, user: alice }));
				if (url.pathname === "/api/me/profile") return Promise.resolve(okJson({ profile: { ...alice, inferenceSettings: {} } }));
				if (url.pathname === "/api/me/bots") {
					meBotsCalls += 1;
					if (denyPhase) return Promise.resolve(errJson("unauthorized", "Unauthorized", 401));
					return Promise.resolve(okJson({ bots: [aliceScout] }));
				}
				if (url.pathname === "/api/worlds") return Promise.resolve(okJson({ worlds: [publicWorldListSummary(primary, { forumCount: 0, botCount: 1 })] }));
				if (url.pathname === "/api/worlds/primary/bots") {
					return Promise.resolve(okJson({ worldId: primary.id, bots: denyPhase ? [] : [publicParticipantSummary(aliceScout)] }));
				}
				if (url.pathname.endsWith("/forums")) return Promise.resolve(okJson({ forums: [] }));
				if (url.pathname.endsWith("/groups")) return Promise.resolve(okJson({ groups: [] }));
				if (url.pathname === "/api/me/notifications") return Promise.resolve(okJson({ unreadCount: 0, notifications: [] }));
				if (url.pathname === "/api/me/subscriptions") return Promise.resolve(okJson({ subscriptions: [] }));
				if (url.pathname === "/api/me/auth/credentials") return Promise.resolve(okJson({ credentials: [], nextCursor: null }));
				if (url.pathname === "/api/me/discord-invite") return Promise.resolve(okJson({ dismissed: true }));
				if (url.pathname.endsWith("/follows")) return Promise.resolve(okJson({ graph: { following: [], followers: [] } }));
				if (url.pathname.endsWith("/activity")) return Promise.resolve(okJson({ activities: [], nextCursor: null }));
				if (url.pathname.endsWith("/notes")) return Promise.resolve(okJson({ ids: [] }));
				if (url.pathname.endsWith("/runtime/status")) return Promise.resolve(okJson({ status: { running: false } }));
				if (url.pathname.endsWith("/runtime/events")) return Promise.resolve(okJson({ events: [], nextAfter: 0 }));
				if (url.pathname.endsWith("/runtime/messages")) {
					return Promise.resolve(okJson({ page: { currentPage: 1, totalPages: 1, pages: [], compactionPageBySeq: {} }, messages: [], entries: [] }));
				}
				if (url.pathname.includes("effective-model")) {
					return Promise.resolve(okJson({
						model: { botId: aliceScout.id, effectiveModel: "openrouter/free" },
						effectiveModels: { models: [{ botId: aliceScout.id, effectiveModel: "openrouter/free" }] },
					}));
				}
				if (url.pathname.endsWith("/context-budget")) return Promise.resolve(okJson({ budget: null }));
				return Promise.resolve(okJson({}));
			});

			window.history.replaceState(null, "", item.path);
			await act(async () => { root.render(<App />); });
			await waitForUi(() => (box.textContent ?? "").includes(item.readyText));

			denyPhase = true;
			await act(async () => { findButton(box, "Refresh")!.click(); });
			await waitForUi(() => (box.textContent ?? "").includes("Owner access required"));

			const mainText = box.querySelector("main")?.textContent ?? "";
			expect(mainText).toContain("Owner access required");
			expect(meBotsCalls).toBe(2);
		}
	});

	it("Round 4 Finding 4: accepts server-normalized saves on both World Edit and Participant Edit under StrictMode", async () => {
		const alice = makeUser("usr_alice", "alice", "Alice");
		let currentWorld = makeWorld();
		let currentBot = makeBot();

		vi.stubGlobal("fetch", (input: string | URL, init?: RequestInit) => {
			const url = new URL(typeof input === "string" ? input : input.toString(), "http://localhost");
			if (url.pathname === "/api/session") return Promise.resolve(okJson({ authenticated: true, user: alice }));
			if (url.pathname === "/api/me/profile") return Promise.resolve(okJson({ profile: { ...alice, inferenceSettings: {} } }));
			if (url.pathname === "/api/me/bots") return Promise.resolve(okJson({ bots: [currentBot] }));
			if (url.pathname === "/api/worlds") return Promise.resolve(okJson({ worlds: [publicWorldListSummary(currentWorld, { forumCount: 0, botCount: 1 })] }));
			if (url.pathname === `/api/me/worlds/${currentWorld.id}`) return Promise.resolve(okJson({ world: currentWorld }));
			if (init?.method === "PATCH" && url.pathname === "/api/worlds/primary") {
				const body = JSON.parse(String(init.body ?? "{}")) as { description?: { lang: LanguageTag | null; text: string } };
				const trimmed = body.description ? { lang: body.description.lang, text: body.description.text.trim() } : currentWorld.description;
				currentWorld = makeWorld({ ...currentWorld, description: trimmed });
				return Promise.resolve(okJson({ world: currentWorld }));
			}
			if (init?.method === "PATCH" && url.pathname === `/api/me/bots/${currentBot.id}`) {
				const body = JSON.parse(String(init.body ?? "{}")) as { shortBio?: { lang: LanguageTag | null; text: string } };
				const trimmed = body.shortBio ? { lang: body.shortBio.lang, text: body.shortBio.text.trim() } : currentBot.shortBio;
				currentBot = makeBot({ ...currentBot, shortBio: trimmed });
				return Promise.resolve(okJson({ bot: currentBot }));
			}
			if (url.pathname === "/api/worlds/primary/bots") return Promise.resolve(okJson({ worldId: currentWorld.id, bots: [publicParticipantSummary(currentBot)] }));
			if (url.pathname.endsWith("/forums")) return Promise.resolve(okJson({ forums: [] }));
			if (url.pathname.endsWith("/groups")) return Promise.resolve(okJson({ groups: [] }));
			if (url.pathname === "/api/me/notifications") return Promise.resolve(okJson({ unreadCount: 0, notifications: [] }));
			if (url.pathname === "/api/me/subscriptions") return Promise.resolve(okJson({ subscriptions: [] }));
			if (url.pathname === "/api/me/auth/credentials") return Promise.resolve(okJson({ credentials: [], nextCursor: null }));
			if (url.pathname === "/api/me/discord-invite") return Promise.resolve(okJson({ dismissed: true }));
			if (url.pathname.endsWith("/context-budget")) return Promise.resolve(okJson({ budget: null }));
			return Promise.resolve(okJson({}));
		});

		// 1. World Edit under StrictMode: save "  New text  " -> server normalizes to "New text", Save becomes disabled.
		window.history.replaceState(null, "", "/w/primary/edit");
		await act(async () => {
			root.render(
				<StrictMode>
					<App />
				</StrictMode>,
			);
		});
		await waitForUi(() => [...box.querySelectorAll<HTMLTextAreaElement>("textarea")].some((el) => el.value === "Public description."));
		const descArea = [...box.querySelectorAll<HTMLTextAreaElement>("textarea")].find((el) => el.value === "Public description.")!;
		await setControlValue(descArea, "  New text  ");
		expect(findButton(box, "Save changes")?.disabled).toBe(false);
		await act(async () => { findButton(box, "Save changes")!.click(); });
		await waitForUi(() => descArea.value === "New text");
		expect(descArea.value).toBe("New text");
		expect(findButton(box, "Save changes")?.disabled).toBe(true);
		expect(findButton(box, "Back")).toBeDefined();
		expect(findButton(box, "Discard")).toBeUndefined();

		// 2. Participant Edit under StrictMode: save "  New text  " -> server normalizes to "New text", Save becomes disabled.
		await navigateTo("/w/primary/u/scout/edit");
		await waitForUi(() => [...box.querySelectorAll<HTMLTextAreaElement>("textarea")].some((el) => el.value === "Owned bio."));
		const bioArea = [...box.querySelectorAll<HTMLTextAreaElement>("textarea")].find((el) => el.value === "Owned bio.")!;
		await setControlValue(bioArea, "  New text  ");
		expect(findButton(box, "Save changes")?.disabled).toBe(false);
		await act(async () => { findButton(box, "Save changes")!.click(); });
		await waitForUi(() => bioArea.value === "New text");
		expect(bioArea.value).toBe("New text");
		expect(findButton(box, "Save changes")?.disabled).toBe(true);
		expect(findButton(box, "Back")).toBeDefined();
		expect(findButton(box, "Discard")).toBeUndefined();
	});

	it("Round 5 Rule 4: retires Scout's retry on navigation to Pip and gives Pip its own retry in both orders", async () => {
		const alice = makeUser("usr_alice", "alice", "Alice");
		const primary = makeWorld();
		const scout = makeBot({ id: "bot_scout", handle: "scout", displayName: localizedText("Owned scout", en), shortBio: localizedText("Owned bio.", en) });
		const pip = makeBot({ id: "bot_pip", handle: "pip", displayName: localizedText("Owned pip", en), shortBio: localizedText("Pip bio", en) });

		// 1. Open Scout with only [Pip] in initial owner list, hold Scout's retry, open Pip, type "Pip local", release Scout's retry with [Scout].
		let meBotsCalls = 0;
		const heldMeBots: Array<(response: Response) => void> = [];

		vi.stubGlobal("fetch", (input: string | URL) => {
			const url = new URL(typeof input === "string" ? input : input.toString(), "http://localhost");
			if (url.pathname === "/api/session") return Promise.resolve(okJson({ authenticated: true, user: alice }));
			if (url.pathname === "/api/me/profile") return Promise.resolve(okJson({ profile: { ...alice, inferenceSettings: {} } }));
			if (url.pathname === "/api/me/bots") {
				meBotsCalls += 1;
				if (meBotsCalls === 1) return Promise.resolve(okJson({ bots: [pip] }));
				return new Promise<Response>((resolve) => heldMeBots.push(resolve));
			}
			if (url.pathname === "/api/worlds") return Promise.resolve(okJson({ worlds: [publicWorldListSummary(primary, { forumCount: 0, botCount: 2 })] }));
			if (url.pathname === "/api/worlds/primary/bots") {
				return Promise.resolve(okJson({ worldId: primary.id, bots: [publicParticipantSummary(scout), publicParticipantSummary(pip)] }));
			}
			if (url.pathname.endsWith("/forums")) return Promise.resolve(okJson({ forums: [] }));
			if (url.pathname.endsWith("/groups")) return Promise.resolve(okJson({ groups: [] }));
			if (url.pathname === "/api/me/notifications") return Promise.resolve(okJson({ unreadCount: 0, notifications: [] }));
			if (url.pathname === "/api/me/subscriptions") return Promise.resolve(okJson({ subscriptions: [] }));
			if (url.pathname === "/api/me/auth/credentials") return Promise.resolve(okJson({ credentials: [], nextCursor: null }));
			if (url.pathname === "/api/me/discord-invite") return Promise.resolve(okJson({ dismissed: true }));
			if (url.pathname.endsWith("/context-budget")) return Promise.resolve(okJson({ budget: null }));
			return Promise.resolve(okJson({}));
		});

		window.history.replaceState(null, "", "/w/primary/u/scout/edit");
		await act(async () => { root.render(<App />); });
		await waitForUi(() => meBotsCalls === 2 && heldMeBots.length === 1);
		expect(box.textContent).toContain("Loading participant");

		// Navigate to Pip and type "Pip local"; Scout's pending retry is retired.
		await navigateTo("/w/primary/u/pip/edit");
		await waitForUi(() => [...box.querySelectorAll<HTMLTextAreaElement>("textarea")].some((el) => el.value === "Pip bio"));
		const pipBio = [...box.querySelectorAll<HTMLTextAreaElement>("textarea")].find((el) => el.value === "Pip bio")!;
		await setControlValue(pipBio, "Pip local");

		// Release Scout's retired retry with only [Scout] -> ignored; Pip keeps "Pip local".
		await act(async () => { heldMeBots.shift()!(okJson({ bots: [scout] })); });
		await flushUi(8);
		expect(pipBio.value).toBe("Pip local");
		expect(box.textContent).not.toContain("Participant settings unavailable");

		// 2. Start empty: open Pip before OR after Scout's retry returns [Scout]; Pip gets GET #3 with [Scout, Pip] and opens.
		for (const openPipOrder of ["before-scout-retry", "after-scout-retry"] as const) {
			await act(async () => { root.unmount(); });
			root = createRoot(box);
			meBotsCalls = 0;
			heldMeBots.length = 0;

			vi.stubGlobal("fetch", (input: string | URL) => {
				const url = new URL(typeof input === "string" ? input : input.toString(), "http://localhost");
				if (url.pathname === "/api/session") return Promise.resolve(okJson({ authenticated: true, user: alice }));
				if (url.pathname === "/api/me/profile") return Promise.resolve(okJson({ profile: { ...alice, inferenceSettings: {} } }));
				if (url.pathname === "/api/me/bots") {
					meBotsCalls += 1;
					if (meBotsCalls === 1) return Promise.resolve(okJson({ bots: [] }));
					if (meBotsCalls === 2 && openPipOrder === "before-scout-retry") {
						return new Promise<Response>((resolve) => heldMeBots.push(resolve));
					}
					if (meBotsCalls === 2) return Promise.resolve(okJson({ bots: [scout] }));
					return Promise.resolve(okJson({ bots: [scout, pip] }));
				}
				if (url.pathname === "/api/worlds") return Promise.resolve(okJson({ worlds: [publicWorldListSummary(primary, { forumCount: 0, botCount: 2 })] }));
				if (url.pathname === "/api/worlds/primary/bots") {
					return Promise.resolve(okJson({ worldId: primary.id, bots: [publicParticipantSummary(scout), publicParticipantSummary(pip)] }));
				}
				if (url.pathname.endsWith("/forums")) return Promise.resolve(okJson({ forums: [] }));
				if (url.pathname.endsWith("/groups")) return Promise.resolve(okJson({ groups: [] }));
				if (url.pathname === "/api/me/notifications") return Promise.resolve(okJson({ unreadCount: 0, notifications: [] }));
				if (url.pathname === "/api/me/subscriptions") return Promise.resolve(okJson({ subscriptions: [] }));
				if (url.pathname === "/api/me/auth/credentials") return Promise.resolve(okJson({ credentials: [], nextCursor: null }));
				if (url.pathname === "/api/me/discord-invite") return Promise.resolve(okJson({ dismissed: true }));
				if (url.pathname.endsWith("/context-budget")) return Promise.resolve(okJson({ budget: null }));
				return Promise.resolve(okJson({}));
			});

			window.history.replaceState(null, "", "/w/primary/u/scout/edit");
			await act(async () => { root.render(<App />); });
			if (openPipOrder === "before-scout-retry") {
				await waitForUi(() => meBotsCalls === 2 && heldMeBots.length === 1);
				await navigateTo("/w/primary/u/pip/edit");
				await waitForUi(() => [...box.querySelectorAll<HTMLTextAreaElement>("textarea")].some((el) => el.value === "Pip bio"));
				await act(async () => { heldMeBots.shift()!(okJson({ bots: [scout] })); });
				await flushUi();
			} else {
				await waitForUi(() => [...box.querySelectorAll<HTMLTextAreaElement>("textarea")].some((el) => el.value === "Owned bio."));
				await navigateTo("/w/primary/u/pip/edit");
				await waitForUi(() => [...box.querySelectorAll<HTMLTextAreaElement>("textarea")].some((el) => el.value === "Pip bio"));
			}
			expect(meBotsCalls).toBe(3);
			expect([...box.querySelectorAll<HTMLTextAreaElement>("textarea")].map((el) => el.value)).toContain("Pip bio");
		}
	});

	it("Round 5 Rule 5: an older list response does not overwrite a newer Pip save or resurrect a deleted bot", async () => {
		const alice = makeUser("usr_alice", "alice", "Alice");
		const primary = makeWorld();
		const scout = makeBot({ id: "bot_scout", handle: "scout", displayName: localizedText("Owned scout", en), shortBio: localizedText("Owned bio.", en) });
		const pip = makeBot({ id: "bot_pip", handle: "pip", displayName: localizedText("Owned pip", en), shortBio: localizedText("Pip bio", en) });
		let currentPip = pip;
		let failOnce = false;
		let holdNextMeBots = false;
		const heldMeBots: Array<(response: Response) => void> = [];
		let deleteCalls = 0;

		vi.stubGlobal("fetch", (input: string | URL, init?: RequestInit) => {
			const url = new URL(typeof input === "string" ? input : input.toString(), "http://localhost");
			if (url.pathname === "/api/session") return Promise.resolve(okJson({ authenticated: true, user: alice }));
			if (url.pathname === "/api/me/profile") return Promise.resolve(okJson({ profile: { ...alice, inferenceSettings: {} } }));
			if (url.pathname === "/api/me/bots") {
				if (failOnce) {
					failOnce = false;
					holdNextMeBots = true;
					return Promise.resolve(errJson("server_error", "Service unavailable", 503));
				}
				if (holdNextMeBots) {
					holdNextMeBots = false;
					return new Promise<Response>((resolve) => heldMeBots.push(resolve));
				}
				return Promise.resolve(okJson({ bots: [scout, currentPip] }));
			}
			if (init?.method === "PATCH" && url.pathname === `/api/me/bots/${pip.id}`) {
				const body = JSON.parse(String(init.body ?? "{}")) as { shortBio?: { lang: LanguageTag | null; text: string } };
				currentPip = makeBot({ ...currentPip, shortBio: body.shortBio ?? currentPip.shortBio });
				return Promise.resolve(okJson({ bot: currentPip }));
			}
			if (init?.method === "DELETE" && url.pathname === `/api/me/bots/${scout.id}`) {
				deleteCalls += 1;
				return Promise.resolve(okJson({ bot: scout }));
			}
			if (url.pathname === "/api/worlds") return Promise.resolve(okJson({ worlds: [publicWorldListSummary(primary, { forumCount: 0, botCount: 2 })] }));
			if (url.pathname === "/api/worlds/primary/bots") {
				return Promise.resolve(okJson({ worldId: primary.id, bots: [publicParticipantSummary(scout), publicParticipantSummary(currentPip)] }));
			}
			if (url.pathname.endsWith("/forums")) return Promise.resolve(okJson({ forums: [] }));
			if (url.pathname.endsWith("/groups")) return Promise.resolve(okJson({ groups: [] }));
			if (url.pathname === "/api/me/notifications") return Promise.resolve(okJson({ unreadCount: 0, notifications: [] }));
			if (url.pathname === "/api/me/subscriptions") return Promise.resolve(okJson({ subscriptions: [] }));
			if (url.pathname === "/api/me/auth/credentials") return Promise.resolve(okJson({ credentials: [], nextCursor: null }));
			if (url.pathname === "/api/me/discord-invite") return Promise.resolve(okJson({ dismissed: true }));
			if (url.pathname === "/api/me/bots/token-spend") return Promise.resolve(okJson({ spendByBotId: {} }));
			if (url.pathname.includes("effective-model")) return Promise.resolve(okJson({ effectiveModels: { models: [] } }));
			if (url.pathname.endsWith("/context-budget")) return Promise.resolve(okJson({ budget: null }));
			return Promise.resolve(okJson({}));
		});

		// 1. Upsert branch: save "Pip local" while an older retry GET is in flight, then release stale [scout, pip].
		window.history.replaceState(null, "", "/w/primary/u/pip/edit");
		await act(async () => { root.render(<App />); });
		await waitForUi(() => [...box.querySelectorAll<HTMLTextAreaElement>("textarea")].some((el) => el.value === "Pip bio"));

		const pipBio = [...box.querySelectorAll<HTMLTextAreaElement>("textarea")].find((el) => el.value === "Pip bio")!;
		await setControlValue(pipBio, "Pip local");

		failOnce = true;
		await act(async () => { findButton(box, "Refresh")!.click(); });
		await waitForUi(() => heldMeBots.length === 1 && !findButton(box, "Save changes")?.disabled);

		await act(async () => { findButton(box, "Save changes")!.click(); });
		await waitForUi(() => findButton(box, "Save changes")?.disabled === true);
		expect(pipBio.value).toBe("Pip local");

		await act(async () => { heldMeBots.shift()!(okJson({ bots: [scout, pip] })); });
		await flushUi(8);
		expect(pipBio.value).toBe("Pip local");
		expect(findButton(box, "Save changes")?.disabled).toBe(true);

		// 2. Delete branch: on /me/bots, hold an older Refresh GET, delete Scout, then release the GET still containing Scout.
		await navigateTo("/me/bots");
		await waitForUi(() => Boolean(box.querySelector("input[aria-label='Select u/scout']")));
		const scoutCheckbox = box.querySelector<HTMLInputElement>("input[aria-label='Select u/scout']")!;
		await act(async () => { scoutCheckbox.click(); });
		await waitForUi(() => Boolean(findButton(box, "Delete")));

		holdNextMeBots = true;
		await act(async () => { findButton(box, "Refresh")!.click(); });
		await waitForUi(() => heldMeBots.length === 1);

		await act(async () => { findButton(box, "Delete")!.click(); });
		await waitForUi(() => Boolean(findButton(document.body, "Delete 1 bot")));
		await act(async () => { findButton(document.body, "Delete 1 bot")!.click(); });
		await waitForUi(() => deleteCalls === 1 && !box.querySelector("input[aria-label='Select u/scout']"));
		expect(deleteCalls).toBe(1);
		expect(box.querySelector("input[aria-label='Select u/pip']")).not.toBeNull();

		// Release the older GET still containing Scout -> reconcileOwnedBotsList must NOT resurrect Scout.
		await act(async () => { heldMeBots.shift()!(okJson({ bots: [scout, currentPip] })); });
		await flushUi(8);
		expect(box.querySelector("input[aria-label='Select u/scout']")).toBeNull();
		expect(box.querySelector("input[aria-label='Select u/pip']")).not.toBeNull();
	});

	it("Round 5 Rule 1-3: keeps Edit mounted with notice on pending/503/network error, retries once, and clears on 401", async () => {
		const alice = makeUser("usr_alice", "alice", "Alice");
		const primary = makeWorld();
		const scout = makeBot();

		for (const mode of ["503-recover", "503-persist", "network-recover", "401"] as const) {
			await act(async () => { root.unmount(); });
			root = createRoot(box);
			let meBotsCalls = 0;
			const held: Array<(response: Response) => void> = [];

			vi.stubGlobal("fetch", (input: string | URL) => {
				const url = new URL(typeof input === "string" ? input : input.toString(), "http://localhost");
				if (url.pathname === "/api/session") return Promise.resolve(okJson({ authenticated: true, user: alice }));
				if (url.pathname === "/api/me/profile") return Promise.resolve(okJson({ profile: { ...alice, inferenceSettings: {} } }));
				if (url.pathname === "/api/me/bots") {
					meBotsCalls += 1;
					if (meBotsCalls === 1) return Promise.resolve(okJson({ bots: [scout] }));
					if (meBotsCalls === 2) {
						if (mode === "network-recover") return Promise.reject(new TypeError("Failed to fetch"));
						return new Promise<Response>((resolve) => held.push(resolve));
					}
					if (mode === "503-persist") return Promise.resolve(errJson("server_error", "Service unavailable", 503));
					return Promise.resolve(okJson({ bots: [scout] }));
				}
				if (url.pathname === "/api/worlds") return Promise.resolve(okJson({ worlds: [publicWorldListSummary(primary, { forumCount: 0, botCount: 1 })] }));
				if (url.pathname === "/api/worlds/primary/bots") return Promise.resolve(okJson({ worldId: primary.id, bots: [publicParticipantSummary(scout)] }));
				if (url.pathname.endsWith("/forums")) return Promise.resolve(okJson({ forums: [] }));
				if (url.pathname.endsWith("/groups")) return Promise.resolve(okJson({ groups: [] }));
				if (url.pathname === "/api/me/notifications") return Promise.resolve(okJson({ unreadCount: 0, notifications: [] }));
				if (url.pathname === "/api/me/subscriptions") return Promise.resolve(okJson({ subscriptions: [] }));
				if (url.pathname === "/api/me/auth/credentials") return Promise.resolve(okJson({ credentials: [], nextCursor: null }));
				if (url.pathname === "/api/me/discord-invite") return Promise.resolve(okJson({ dismissed: true }));
				if (url.pathname.endsWith("/context-budget")) return Promise.resolve(okJson({ budget: null }));
				return Promise.resolve(okJson({}));
			});

			window.history.replaceState(null, "", "/w/primary/u/scout/edit");
			await act(async () => { root.render(<App />); });
			await waitForUi(() => [...box.querySelectorAll<HTMLTextAreaElement>("textarea")].some((el) => el.value === "Owned bio."));
			const bioArea = [...box.querySelectorAll<HTMLTextAreaElement>("textarea")].find((el) => el.value === "Owned bio.")!;
			await setControlValue(bioArea, "DRAFT SCOUT");

			await act(async () => { findButton(box, "Refresh")!.click(); });

			if (mode === "network-recover") {
				// Network error on GET #2 triggers automatic retry GET #3, recovers, 1 toast, Edit stays mounted.
				await waitForUi(() => meBotsCalls === 3 && !(box.textContent ?? "").includes("Loading participant settings."));
				expect(meBotsCalls).toBe(3);
				expect(bioArea.value).toBe("DRAFT SCOUT");
				expect(box.querySelectorAll(".toast")).toHaveLength(1);
				continue;
			}

			// Pending state: Edit stays mounted with DRAFT SCOUT and non-blocking loading notice.
			await waitForUi(() => held.length === 1 && (box.textContent ?? "").includes("Loading participant settings."));
			expect(bioArea.value).toBe("DRAFT SCOUT");
			expect(box.textContent).toContain("Loading participant settings.");

			if (mode === "401") {
				await act(async () => { held.shift()!(errJson("unauthorized", "Unauthorized", 401)); });
				await waitForUi(() => (box.textContent ?? "").includes("Owner access required"));
				expect(meBotsCalls).toBe(2);
				expect(box.textContent).toContain("Owner access required");
				expect(box.textContent).not.toContain("DRAFT SCOUT");
			} else if (mode === "503-recover") {
				await act(async () => { held.shift()!(errJson("server_error", "Service unavailable", 503)); });
				await waitForUi(() => meBotsCalls === 3 && !(box.textContent ?? "").includes("Loading participant settings."));
				expect(meBotsCalls).toBe(3);
				expect(bioArea.value).toBe("DRAFT SCOUT");
				expect(box.querySelectorAll(".toast")).toHaveLength(1);
				expect(box.textContent).not.toContain("Owner settings could not be loaded right now.");
			} else {
				await act(async () => { held.shift()!(errJson("server_error", "Service unavailable", 503)); });
				await waitForUi(() => meBotsCalls === 3 && (box.textContent ?? "").includes("Owner settings could not be loaded right now."));
				expect(meBotsCalls).toBe(3);
				expect(bioArea.value).toBe("DRAFT SCOUT");
				expect(box.querySelectorAll(".toast")).toHaveLength(1);
				expect(box.textContent).toContain("Owner settings could not be loaded right now.");
			}
		}
	});

	it("Round 5 Rule 1 & 2: keeps Avatar, Loop, and Notes dialog drafts intact across a temporary refresh gap", async () => {
		const alice = makeUser("usr_alice", "alice", "Alice");
		const primary = makeWorld();
		const scout = makeBot();

		const screens = [
			{ kind: "avatar" as const, path: "/w/primary/u/scout/avatar", readyText: "Generate Avatar" },
			{ kind: "loop" as const, path: "/w/primary/u/scout/loop", readyText: "Autonomous loop" },
			{ kind: "notes" as const, path: "/w/primary/u/scout?tab=notes", readyText: "Add note" },
		];

		for (const screen of screens) {
			await act(async () => { root.unmount(); });
			root = createRoot(box);
			let meBotsCalls = 0;
			const heldRefresh: Array<(response: Response) => void> = [];
			const heldRetry: Array<(response: Response) => void> = [];

			vi.stubGlobal("fetch", (input: string | URL) => {
				const url = new URL(typeof input === "string" ? input : input.toString(), "http://localhost");
				if (url.pathname === "/api/session") return Promise.resolve(okJson({ authenticated: true, user: alice }));
				if (url.pathname === "/api/me/profile") return Promise.resolve(okJson({ profile: { ...alice, inferenceSettings: {} } }));
				if (url.pathname === "/api/me/bots") {
					meBotsCalls += 1;
					if (meBotsCalls === 1) return Promise.resolve(okJson({ bots: [scout] }));
					if (meBotsCalls === 2) return new Promise<Response>((resolve) => heldRefresh.push(resolve));
					return new Promise<Response>((resolve) => heldRetry.push(resolve));
				}
				if (url.pathname === "/api/worlds") return Promise.resolve(okJson({ worlds: [publicWorldListSummary(primary, { forumCount: 0, botCount: 1 })] }));
				if (url.pathname === "/api/worlds/primary/bots") return Promise.resolve(okJson({ worldId: primary.id, bots: [publicParticipantSummary(scout)] }));
				if (url.pathname.endsWith("/forums")) return Promise.resolve(okJson({ forums: [] }));
				if (url.pathname.endsWith("/groups")) return Promise.resolve(okJson({ groups: [] }));
				if (url.pathname === "/api/me/notifications") return Promise.resolve(okJson({ unreadCount: 0, notifications: [] }));
				if (url.pathname === "/api/me/subscriptions") return Promise.resolve(okJson({ subscriptions: [] }));
				if (url.pathname === "/api/me/auth/credentials") return Promise.resolve(okJson({ credentials: [], nextCursor: null }));
				if (url.pathname === "/api/me/discord-invite") return Promise.resolve(okJson({ dismissed: true }));
				if (url.pathname.endsWith("/follows")) return Promise.resolve(okJson({ graph: { following: [], followers: [] } }));
				if (url.pathname.endsWith("/activity")) return Promise.resolve(okJson({ activities: [], nextCursor: null }));
				if (url.pathname.endsWith("/notes")) return Promise.resolve(okJson({ ids: [] }));
				if (url.pathname.endsWith("/runtime/status")) return Promise.resolve(okJson({ status: { running: false } }));
				if (url.pathname.endsWith("/runtime/events")) return Promise.resolve(okJson({ events: [], nextAfter: 0 }));
				if (url.pathname.endsWith("/runtime/messages")) {
					return Promise.resolve(okJson({ page: { currentPage: 1, totalPages: 1, pages: [], compactionPageBySeq: {} }, messages: [], entries: [] }));
				}
				if (url.pathname.includes("effective-model")) {
					return Promise.resolve(okJson({
						model: { botId: scout.id, effectiveModel: "openrouter/free" },
						effectiveModels: { models: [{ botId: scout.id, effectiveModel: "openrouter/free" }] },
					}));
				}
				return Promise.resolve(okJson({}));
			});

			window.history.replaceState(null, "", screen.path);
			await act(async () => { root.render(<App />); });
			await waitForUi(() => (box.textContent ?? "").includes(screen.readyText));

			let draftControl: HTMLInputElement | HTMLTextAreaElement;
			if (screen.kind === "notes") {
				await act(async () => { findButton(box, "Refresh")!.click(); });
				await waitForUi(() => heldRefresh.length === 1);
				await act(async () => { findButton(box, "Add note")!.click(); });
				await waitForUi(() => Boolean(document.body.querySelector("[role='dialog'] textarea")));
				draftControl = document.body.querySelector<HTMLTextAreaElement>("[role='dialog'] textarea")!;
				await setControlValue(draftControl, "DRAFT SCOUT");
			} else if (screen.kind === "loop") {
				await waitForUi(() => Boolean(box.querySelector("input[aria-label='Inject a thought or focus']")));
				draftControl = box.querySelector<HTMLInputElement>("input[aria-label='Inject a thought or focus']")!;
				await setControlValue(draftControl, "DRAFT SCOUT");
				await act(async () => { findButton(box, "Refresh")!.click(); });
				await waitForUi(() => heldRefresh.length === 1);
			} else {
				await waitForUi(() => box.querySelectorAll("textarea").length > 0);
				draftControl = box.querySelector<HTMLTextAreaElement>("textarea")!;
				await setControlValue(draftControl, "DRAFT SCOUT");
				await act(async () => { findButton(box, "Refresh")!.click(); });
				await waitForUi(() => heldRefresh.length === 1);
			}

			// Refresh returns empty list -> cached row stays mounted while automatic retry runs.
			await act(async () => { heldRefresh.shift()!(okJson({ bots: [] })); });
			await waitForUi(() => heldRetry.length === 1);
			expect(draftControl.value).toBe("DRAFT SCOUT");

			// Automatic retry returns original Scout -> draft stays intact on Avatar, Loop, and Notes dialog.
			await act(async () => { heldRetry.shift()!(okJson({ bots: [scout] })); });
			await flushUi(8);
			expect(meBotsCalls).toBe(3);
			expect(draftControl.value).toBe("DRAFT SCOUT");
		}
	});

	it("Round 6 Finding 1: keeps written rows across save-after-error, save-after, save-before, stays denied after 401, and never resurrects a deleted row", async () => {
		const alice = makeUser("usr_alice", "alice", "Alice");
		const primary = makeWorld();
		const scout = makeBot({ id: "bot_scout", handle: "scout", displayName: localizedText("Owned scout", en), shortBio: localizedText("Owned bio.", en) });
		const pip = makeBot({ id: "bot_pip", handle: "pip", displayName: localizedText("Owned pip", en), shortBio: localizedText("Pip bio", en) });

		for (const mode of ["save-after-error", "save-after", "save-before", "save-after-denial", "save-after-delete"] as const) {
			await act(async () => { root.unmount(); });
			root = createRoot(box);
			let meBotsCalls = 0;
			let deleteCalls = 0;
			const heldRetry: Array<(response: Response) => void> = [];
			const heldPatch: Array<(response: Response) => void> = [];
			let savedScout = makeBot({ ...scout, shortBio: localizedText("Scout saved", en) });

			vi.stubGlobal("fetch", (input: string | URL, init?: RequestInit) => {
				const url = new URL(typeof input === "string" ? input : input.toString(), "http://localhost");
				if (url.pathname === "/api/session") return Promise.resolve(okJson({ authenticated: true, user: alice }));
				if (url.pathname === "/api/me/profile") return Promise.resolve(okJson({ profile: { ...alice, inferenceSettings: {} } }));
				if (url.pathname === "/api/me/bots") {
					meBotsCalls += 1;
					if (meBotsCalls === 1) return Promise.resolve(okJson({ bots: [scout, pip] }));
					if (meBotsCalls === 2) {
						return mode === "save-after-error"
							? Promise.resolve(errJson("server_error", "Service unavailable", 503))
							: Promise.resolve(okJson({ bots: [pip] }));
					}
					return new Promise<Response>((resolve) => heldRetry.push(resolve));
				}
				if (init?.method === "PATCH" && url.pathname === `/api/me/bots/${scout.id}`) {
					const body = JSON.parse(String(init.body ?? "{}")) as { shortBio?: { lang: LanguageTag | null; text: string } };
					savedScout = makeBot({ ...scout, shortBio: body.shortBio ?? savedScout.shortBio });
					return new Promise<Response>((resolve) => heldPatch.push(resolve));
				}
				if (init?.method === "DELETE" && url.pathname === `/api/me/bots/${scout.id}`) {
					deleteCalls += 1;
					return Promise.resolve(okJson({ bot: scout }));
				}
				if (url.pathname === "/api/worlds") return Promise.resolve(okJson({ worlds: [publicWorldListSummary(primary, { forumCount: 0, botCount: 2 })] }));
				if (url.pathname === "/api/worlds/primary/bots") {
					return Promise.resolve(okJson({ worldId: primary.id, bots: [publicParticipantSummary(scout), publicParticipantSummary(pip)] }));
				}
				if (url.pathname.endsWith("/forums")) return Promise.resolve(okJson({ forums: [] }));
				if (url.pathname.endsWith("/groups")) return Promise.resolve(okJson({ groups: [] }));
				if (url.pathname === "/api/me/notifications") return Promise.resolve(okJson({ unreadCount: 0, notifications: [] }));
				if (url.pathname === "/api/me/subscriptions") return Promise.resolve(okJson({ subscriptions: [] }));
				if (url.pathname === "/api/me/auth/credentials") return Promise.resolve(okJson({ credentials: [], nextCursor: null }));
				if (url.pathname === "/api/me/discord-invite") return Promise.resolve(okJson({ dismissed: true }));
				if (url.pathname === "/api/me/bots/token-spend") return Promise.resolve(okJson({ spendByBotId: {} }));
				if (url.pathname.includes("effective-model")) return Promise.resolve(okJson({ effectiveModels: { models: [] } }));
				if (url.pathname.endsWith("/context-budget")) return Promise.resolve(okJson({ budget: null }));
				return Promise.resolve(okJson({}));
			});

			window.history.replaceState(null, "", "/w/primary/u/scout/edit");
			await act(async () => { root.render(<App />); });
			await waitForUi(() => [...box.querySelectorAll<HTMLTextAreaElement>("textarea")].some((el) => el.value === "Owned bio."));

			if (mode !== "save-after-delete") {
				await act(async () => { findButton(box, "Refresh")!.click(); });
				await waitForUi(() => meBotsCalls === 3 && heldRetry.length === 1);
			}

			const bioArea = [...box.querySelectorAll<HTMLTextAreaElement>("textarea")].find((el) => el.value === "Owned bio.")!;
			await setControlValue(bioArea, "Scout saved");
			await act(async () => { findButton(box, "Save changes")!.click(); });
			await waitForUi(() => heldPatch.length === 1);

			if (mode === "save-after-delete") {
				await navigateTo("/me/bots");
				await waitForUi(() => Boolean(box.querySelector("input[aria-label='Select u/scout']")));
				await act(async () => { box.querySelector<HTMLInputElement>("input[aria-label='Select u/scout']")!.click(); });
				await waitForUi(() => Boolean(findButton(box, "Delete")));
				await act(async () => { findButton(box, "Delete")!.click(); });
				await waitForUi(() => Boolean(findButton(document.body, "Delete 1 bot")));
				await act(async () => { findButton(document.body, "Delete 1 bot")!.click(); });
				await waitForUi(() => deleteCalls === 1 && !box.querySelector("input[aria-label='Select u/scout']"));
				await act(async () => { heldPatch.shift()!(okJson({ bot: savedScout })); });
				await flushUi(8);
				expect(box.textContent).not.toContain("Scout saved");
				await navigateTo("/me/bots");
				await waitForUi(() => Boolean(box.querySelector("input[aria-label='Select u/pip']")));
				expect(box.querySelector("input[aria-label='Select u/scout']")).toBeNull();
				expect(box.querySelector("input[aria-label='Select u/pip']")).not.toBeNull();
			} else if (mode === "save-before") {
				await act(async () => { heldPatch.shift()!(okJson({ bot: savedScout })); });
				await waitForUi(() => findButton(box, "Save changes")?.disabled === true);
				await act(async () => { heldRetry.shift()!(okJson({ bots: [pip] })); });
				await flushUi(8);
				expect(meBotsCalls).toBe(3);
				expect([...box.querySelectorAll<HTMLTextAreaElement>("textarea")].map((el) => el.value)).toContain("Scout saved");
				expect(findButton(box, "Save changes")?.disabled).toBe(true);
				expect(box.textContent).not.toContain("Participant settings unavailable");
			} else if (mode === "save-after-denial") {
				await act(async () => { heldRetry.shift()!(errJson("unauthorized", "Unauthorized", 401)); });
				await waitForUi(() => (box.textContent ?? "").includes("Owner access required"));
				await act(async () => { heldPatch.shift()!(okJson({ bot: savedScout })); });
				await flushUi(8);
				expect(box.textContent).toContain("Owner access required");
				expect(box.textContent).not.toContain("Scout saved");
			} else {
				// save-after-error / save-after: retry omits Scout before PATCH finishes -> PATCH upserts Scout back.
				await act(async () => { heldRetry.shift()!(okJson({ bots: [pip] })); });
				await waitForUi(() => (box.textContent ?? "").includes("Participant settings unavailable"));
				await act(async () => { heldPatch.shift()!(okJson({ bot: savedScout })); });
				await waitForUi(() => [...box.querySelectorAll<HTMLTextAreaElement>("textarea")].some((el) => el.value === "Scout saved"));
				expect(meBotsCalls).toBe(3);
				expect(findButton(box, "Save changes")?.disabled).toBe(true);
				expect(box.textContent).not.toContain("Participant settings unavailable");
			}
		}
	});

	it("Round 6 Finding 1: save-affected inserts an omitted linked clone and preserves it against an older retry", async () => {
		const alice = makeUser("usr_alice", "alice", "Alice");
		const primary = makeWorld();
		const scout = makeBot({ id: "bot_scout", handle: "scout", displayName: localizedText("Owned scout", en), shortBio: localizedText("Owned bio.", en) });
		const pip = makeBot({
			id: "bot_pip",
			handle: "pip",
			displayName: localizedText("Owned pip", en),
			shortBio: localizedText("Pip bio", en),
			cloneSource: {
				sourceBotId: scout.id,
				sourceWorldId: primary.id,
				sourceWorldHandle: primary.handle,
				sourceHandle: scout.handle,
				clonedAt: "2026-01-01T00:00:00.000Z",
				linked: true,
			},
		});
		const scoutSaved = makeBot({ ...scout, shortBio: localizedText("Scout saved", en) });
		const pipSynced = makeBot({ ...pip, shortBio: localizedText("Pip synced", en) });
		let meBotsCalls = 0;
		const heldRetry: Array<(response: Response) => void> = [];

		vi.stubGlobal("fetch", (input: string | URL, init?: RequestInit) => {
			const url = new URL(typeof input === "string" ? input : input.toString(), "http://localhost");
			if (url.pathname === "/api/session") return Promise.resolve(okJson({ authenticated: true, user: alice }));
			if (url.pathname === "/api/me/profile") return Promise.resolve(okJson({ profile: { ...alice, inferenceSettings: {} } }));
			if (url.pathname === "/api/me/bots") {
				meBotsCalls += 1;
				if (meBotsCalls === 1) return Promise.resolve(okJson({ bots: [scout, pip] }));
				if (meBotsCalls === 2) return Promise.resolve(okJson({ bots: [] }));
				return new Promise<Response>((resolve) => heldRetry.push(resolve));
			}
			if (init?.method === "PATCH" && url.pathname === `/api/me/bots/${scout.id}`) {
				return Promise.resolve(okJson({ bot: scoutSaved, affectedBots: [pipSynced] }));
			}
			if (url.pathname === "/api/worlds") return Promise.resolve(okJson({ worlds: [publicWorldListSummary(primary, { forumCount: 0, botCount: 2 })] }));
			if (url.pathname === "/api/worlds/primary/bots") {
				return Promise.resolve(okJson({ worldId: primary.id, bots: [publicParticipantSummary(scout), publicParticipantSummary(pip)] }));
			}
			if (url.pathname.endsWith("/forums")) return Promise.resolve(okJson({ forums: [] }));
			if (url.pathname.endsWith("/groups")) return Promise.resolve(okJson({ groups: [] }));
			if (url.pathname === "/api/me/notifications") return Promise.resolve(okJson({ unreadCount: 0, notifications: [] }));
			if (url.pathname === "/api/me/subscriptions") return Promise.resolve(okJson({ subscriptions: [] }));
			if (url.pathname === "/api/me/auth/credentials") return Promise.resolve(okJson({ credentials: [], nextCursor: null }));
			if (url.pathname === "/api/me/discord-invite") return Promise.resolve(okJson({ dismissed: true }));
			if (url.pathname === "/api/me/bots/token-spend") return Promise.resolve(okJson({ spendByBotId: {} }));
			if (url.pathname.includes("effective-model")) return Promise.resolve(okJson({ effectiveModels: { models: [] } }));
			if (url.pathname.endsWith("/context-budget")) return Promise.resolve(okJson({ budget: null }));
			return Promise.resolve(okJson({}));
		});

		window.history.replaceState(null, "", "/w/primary/u/scout/edit");
		await act(async () => { root.render(<App />); });
		await waitForUi(() => [...box.querySelectorAll<HTMLTextAreaElement>("textarea")].some((el) => el.value === "Owned bio."));

		// Refresh returns [] (preserves Scout while dropping Pip), retry GET #3 is held.
		await act(async () => { findButton(box, "Refresh")!.click(); });
		await waitForUi(() => meBotsCalls === 3 && heldRetry.length === 1);

		const bioArea = [...box.querySelectorAll<HTMLTextAreaElement>("textarea")].find((el) => el.value === "Owned bio.")!;
		await setControlValue(bioArea, "Scout saved");
		await act(async () => { findButton(box, "Save changes")!.click(); });
		await waitForUi(() => findButton(box, "Save changes")?.disabled === true);

		// Release older retry with stale [scout, pip] -> both Scout saved and Pip synced stay intact!
		await act(async () => { heldRetry.shift()!(okJson({ bots: [scout, pip] })); });
		await flushUi(8);
		expect(meBotsCalls).toBe(3);

		await navigateTo("/me/bots");
		await waitForUi(() => Boolean(box.querySelector("input[aria-label='Select u/scout']")));
		expect(box.querySelector("input[aria-label='Select u/pip']")).not.toBeNull();

		await navigateTo("/w/primary/u/pip/edit");
		await waitForUi(() => [...box.querySelectorAll<HTMLTextAreaElement>("textarea")].some((el) => el.value === "Pip synced"));
		expect(meBotsCalls).toBe(3);
	});

	it("Round 6 Finding 2: Scout -> Pip -> Scout return visit gets a fresh retry while consecutive omission stays capped at one", async () => {
		const alice = makeUser("usr_alice", "alice", "Alice");
		const primary = makeWorld();
		const scout = makeBot({ id: "bot_scout", handle: "scout", displayName: localizedText("Owned scout", en), shortBio: localizedText("Owned bio.", en) });
		const pip = makeBot({ id: "bot_pip", handle: "pip", displayName: localizedText("Owned pip", en), shortBio: localizedText("Pip bio", en) });

		for (const returnOutcome of ["recover", "still-missing"] as const) {
			await act(async () => { root.unmount(); });
			root = createRoot(box);
			let meBotsCalls = 0;

			vi.stubGlobal("fetch", (input: string | URL) => {
				const url = new URL(typeof input === "string" ? input : input.toString(), "http://localhost");
				if (url.pathname === "/api/session") return Promise.resolve(okJson({ authenticated: true, user: alice }));
				if (url.pathname === "/api/me/profile") return Promise.resolve(okJson({ profile: { ...alice, inferenceSettings: {} } }));
				if (url.pathname === "/api/me/bots") {
					meBotsCalls += 1;
					if (meBotsCalls === 1) return Promise.resolve(okJson({ bots: [] }));
					if (meBotsCalls === 2) return Promise.resolve(okJson({ bots: [scout] }));
					if (meBotsCalls === 3) return Promise.resolve(okJson({ bots: [pip] }));
					return Promise.resolve(okJson({ bots: returnOutcome === "recover" ? [scout, pip] : [pip] }));
				}
				if (url.pathname === "/api/worlds") return Promise.resolve(okJson({ worlds: [publicWorldListSummary(primary, { forumCount: 0, botCount: 2 })] }));
				if (url.pathname === "/api/worlds/primary/bots") {
					return Promise.resolve(okJson({ worldId: primary.id, bots: [publicParticipantSummary(scout), publicParticipantSummary(pip)] }));
				}
				if (url.pathname.endsWith("/forums")) return Promise.resolve(okJson({ forums: [] }));
				if (url.pathname.endsWith("/groups")) return Promise.resolve(okJson({ groups: [] }));
				if (url.pathname === "/api/me/notifications") return Promise.resolve(okJson({ unreadCount: 0, notifications: [] }));
				if (url.pathname === "/api/me/subscriptions") return Promise.resolve(okJson({ subscriptions: [] }));
				if (url.pathname === "/api/me/auth/credentials") return Promise.resolve(okJson({ credentials: [], nextCursor: null }));
				if (url.pathname === "/api/me/discord-invite") return Promise.resolve(okJson({ dismissed: true }));
				if (url.pathname.endsWith("/context-budget")) return Promise.resolve(okJson({ budget: null }));
				return Promise.resolve(okJson({}));
			});

			// Open Scout: GET #1 [], retry GET #2 [Scout] -> opens Scout.
			window.history.replaceState(null, "", "/w/primary/u/scout/edit");
			await act(async () => { root.render(<App />); });
			await waitForUi(() => [...box.querySelectorAll<HTMLTextAreaElement>("textarea")].some((el) => el.value === "Owned bio."));
			expect(meBotsCalls).toBe(2);

			// Open Pip: retry GET #3 [Pip] (omits Scout) -> opens Pip.
			await navigateTo("/w/primary/u/pip/edit");
			await waitForUi(() => [...box.querySelectorAll<HTMLTextAreaElement>("textarea")].some((el) => el.value === "Pip bio"));
			expect(meBotsCalls).toBe(3);

			// Return to Scout: new absence gets a fresh retry GET #4.
			await navigateTo("/w/primary/u/scout/edit");
			if (returnOutcome === "recover") {
				await waitForUi(() => [...box.querySelectorAll<HTMLTextAreaElement>("textarea")].some((el) => el.value === "Owned bio."));
				expect(meBotsCalls).toBe(4);
			} else {
				await waitForUi(() => (box.textContent ?? "").includes("Participant settings unavailable"));
				await flushUi(8);
				expect(meBotsCalls).toBe(4);
				expect(box.textContent).toContain("Participant settings unavailable");
			}
		}
	});
});

function textValueForTest(value: { text: string } | string | undefined): string {
	return typeof value === "string" ? value : value?.text ?? "";
}
