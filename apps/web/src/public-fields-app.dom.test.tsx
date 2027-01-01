import type { OwnerEdit } from "@bickr/shared/owner-edit";
import { act, StrictMode } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
	localizedText,
	publicParticipantSummary,
	publicWorldListSummary,
	type BotSummary,
	type ForumSummary,
	type ThreadDocument,
	type LanguageTag,
	type PublicUser,
	type UiLocalePreference,
	type UpdateBotInput,
	type WorldSummary,
} from "@bickr/shared/model";
import App from "./App";
import { ownerPublicDetail } from "./participant-detail";
import { inferenceEditorFields } from "./inference/field-model";

const en = "en" as LanguageTag;
const now = "2026-12-14T10:00:00.000Z";

function compactFixtureRow(bot: BotSummary | ReturnType<typeof publicParticipantSummary>) {
	const { id, handle, homeWorldHandle, homeWorldId, ownerUserId, owner, displayName, shortBio, avatarUrl, avatarCrop,
		createdAt, updatedAt, tickSettings, lastActiveAt, nextDueAt } = bot;
	return {
		id, handle, homeWorldHandle, homeWorldId, ownerUserId, owner, displayName, shortBio, avatarUrl, avatarCrop, createdAt, updatedAt,
		tick: tickSettings?.enabled === true ? "enabled" : tickSettings?.enabled === false ? "paused" : "unknown",
		lastActiveAt, nextDueAt, linkedSourceBotId: bot.cloneSource && "linked" in bot.cloneSource && bot.cloneSource.linked
			? bot.cloneSource.sourceBotId : null,
	};
}

function okJson(data: unknown, status = 200): Response {
	if (data && typeof data === "object" && "bots" in data && Array.isArray(data.bots)) {
		data = { ...data, bots: data.bots.map((bot) => "tick" in bot ? bot : compactFixtureRow(bot)) };
	}
	return new Response(JSON.stringify({ ok: true, data }), {
		status,
		headers: { "content-type": "application/json" },
	});
}

type DetailVersions = Record<"owner" | "public", Map<string, BotSummary>>;

function detailResponse(path: string, bots: readonly BotSummary[], method = "GET", versions?: DetailVersions): Response | undefined {
	if (method !== "GET") return undefined;
	const ownerId = /^\/api\/me\/bots\/([^/]+)$/.exec(path)?.[1];
	const route = /^\/api\/worlds\/([^/]+)\/bots\/([^/]+)$/.exec(path);
	if (!route && !ownerId) return undefined;
	const bot = bots.find((item) => ownerId ? item.id === ownerId
		: item.homeWorldHandle === route?.[1] && item.handle === route[2]);
	if (!bot) return errJson("not_found", "Participant unavailable", 404);
	const cached = versions?.[ownerId ? "owner" : "public"].get(bot.id);
	const document = cached ? { ...cached, owner: bot.owner } : bot;
	return okJson({
		bot: ownerId ? document : {
			...ownerPublicDetail(document),
			handle: bot.handle,
			homeWorldHandle: bot.homeWorldHandle,
			tick: bot.tickSettings.enabled ? "enabled" : "paused",
			tickIntervalSeconds: bot.tickSettings.intervalSeconds,
		},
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
			if (url.pathname.endsWith("/groups")) return Promise.resolve(okJson({ members: [], groups: [] }));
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
			if (url.pathname.endsWith("/groups")) return Promise.resolve(okJson({ members: [], groups: [] }));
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
				return Promise.resolve(okJson({ bots: meBotsMode === "alice" ? [aliceScout] : [aliceScout, bobPete] }));
			}
			if (url.pathname === "/api/worlds") return Promise.resolve(okJson({ worlds: [publicWorldListSummary(primary, { forumCount: 0, botCount: 1 })] }));
			if (url.pathname === "/api/worlds/primary/bots") return Promise.resolve(okJson({ worldId: primary.id, bots: [publicParticipantSummary(aliceScout)] }));
			const detail = detailResponse(url.pathname, [aliceScout]);
			if (detail) return Promise.resolve(detail);
			if (url.pathname.endsWith("/forums")) return Promise.resolve(okJson({ forums: [] }));
			if (url.pathname.endsWith("/groups")) return Promise.resolve(okJson({ members: [], groups: [] }));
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
			if (url.pathname.endsWith("/groups")) return Promise.resolve(okJson({ members: [], groups: [] }));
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
			const detail = detailResponse(url.pathname, [aliceScout]);
			if (detail) return Promise.resolve(detail);
			if (url.pathname.endsWith("/forums")) return Promise.resolve(okJson({ forums: [] }));
			if (url.pathname.endsWith("/groups")) return Promise.resolve(okJson({ members: [], groups: [] }));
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
				const { changes } = JSON.parse(String(init.body)) as OwnerEdit;
				expect(changes).toEqual({ handle: "changed", description: "Saved description." });
				return Promise.resolve(okJson({
					world: makeWorld({
						handle: typeof changes.handle === "string" ? changes.handle : primary.handle,
						description: typeof changes.description === "string" ? localizedText(changes.description, en) : primary.description,
					}),
				}));
			}
			if (url.pathname.endsWith("/forums")) return Promise.resolve(okJson({ forums: [] }));
			if (url.pathname.endsWith("/bots")) return Promise.resolve(okJson({ worldId: primary.id, bots: [] }));
			if (url.pathname.endsWith("/groups")) return Promise.resolve(okJson({ members: [], groups: [] }));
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
			if (url.pathname.endsWith("/groups")) return Promise.resolve(okJson({ members: [], groups: [] }));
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
			if (url.pathname === "/api/me/bots") return Promise.resolve(okJson({ bots: [aliceScout] }));
			if (url.pathname === `/api/me/bots/${aliceScout.id}`) {
				if (meBotsStatus === "503") return Promise.resolve(errJson("server_error", "Service unavailable", 503));
				if (meBotsStatus === "401") return Promise.resolve(errJson("unauthorized", "Unauthorized", 401));
				return Promise.resolve(errJson("not_found", "Participant unavailable", 404));
			}
			if (url.pathname === `/api/me/worlds/${primary.id}`) {
				if (meWorldStatus === "503") return Promise.resolve(errJson("server_error", "Service unavailable", 503));
				return Promise.resolve(errJson("unauthorized", "Unauthorized", 401));
			}
			if (url.pathname === "/api/worlds") return Promise.resolve(okJson({ worlds: [publicWorldListSummary(primary, { forumCount: 0, botCount: 1 })] }));
			if (url.pathname === "/api/worlds/primary/bots") return Promise.resolve(okJson({ worldId: primary.id, bots: [publicParticipantSummary(aliceScout)] }));
			const detail = detailResponse(url.pathname, [aliceScout]);
			if (detail) return Promise.resolve(detail);
			if (url.pathname.endsWith("/forums")) return Promise.resolve(okJson({ forums: [] }));
			if (url.pathname.endsWith("/groups")) return Promise.resolve(okJson({ members: [], groups: [] }));
			if (url.pathname === "/api/me/notifications") return Promise.resolve(okJson({ unreadCount: 0, notifications: [] }));
			if (url.pathname === "/api/me/subscriptions") return Promise.resolve(okJson({ subscriptions: [] }));
			if (url.pathname === "/api/me/auth/credentials") return Promise.resolve(okJson({ credentials: [], nextCursor: null }));
			if (url.pathname === "/api/me/discord-invite") return Promise.resolve(okJson({ dismissed: true }));
			if (url.pathname.endsWith("/follows")) return Promise.resolve(okJson({ graph: { following: [], followers: [] } }));
			if (url.pathname.endsWith("/activity")) return Promise.resolve(okJson({ activities: [], nextCursor: null }));
			if (url.pathname.endsWith("/effective-model")) return Promise.resolve(okJson({ model: { botId: aliceScout.id, effectiveModel: "openrouter/free" } }));
			return Promise.resolve(okJson({}));
		});

		// 503 on owner detail -> Spanish failure state on Edit, Loop, Avatar, Notes (not Loading).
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
		expect(box.textContent).toContain("No se pudo cargar la configuración del participante en este momento.");

		// 401 on owner detail -> Spanish loss-of-access state after Refresh.
		meBotsStatus = "401";
		await navigateTo("/w/primary/u/scout/edit");
		await act(async () => { findButton(box, "Actualizar")!.click(); });
		await flushUi(10);
		expect(box.textContent).toContain("Se requiere acceso de propietario");

		// 404 on owner detail -> Spanish unavailable state after Refresh.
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
			if (url.pathname === "/api/worlds/primary/bots/scout") return Promise.resolve(okJson({
				bot: { ...activePublicScout, tick: currentOwnedScout.tickSettings.enabled ? "enabled" : "paused", tickIntervalSeconds: 3600 },
			}));
			const detail = detailResponse(url.pathname, [currentOwnedScout]);
			if (detail) return Promise.resolve(detail);
			if (url.pathname.endsWith("/forums")) return Promise.resolve(okJson({ forums: [] }));
			if (url.pathname.endsWith("/groups")) return Promise.resolve(okJson({ members: [], groups: [] }));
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
		let releaseSession: ((response: Response) => void) | null = null;
		const pendingWorlds: Array<(response: Response) => void> = [];

		vi.stubGlobal("fetch", (input: string | URL) => {
			const url = new URL(typeof input === "string" ? input : input.toString(), "http://localhost");
			if (url.pathname === "/api/session") {
				if (holdWorlds) return new Promise<Response>((resolve) => { releaseSession = resolve; });
				return Promise.resolve(okJson({ authenticated: true, user: sessionUser }));
			}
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
			if (url.pathname.endsWith("/groups")) return Promise.resolve(okJson({ members: [], groups: [] }));
			if (url.pathname === "/api/me/notifications") return Promise.resolve(okJson({ unreadCount: 0, notifications: [] }));
			if (url.pathname === "/api/me/subscriptions") return Promise.resolve(okJson({ subscriptions: [] }));
			if (url.pathname === "/api/me/auth/credentials") return Promise.resolve(okJson({ credentials: [], nextCursor: null }));
			if (url.pathname === "/api/me/discord-invite") return Promise.resolve(okJson({ dismissed: true }));
			return Promise.resolve(okJson({}));
		});

		window.history.replaceState(null, "", "/");
		await act(async () => { root.render(<App />); });
		await waitForUi(() => (box.textContent ?? "").includes("hu/alice") && Boolean(findButton(box, "Refresh")));

		// Hold both boot reads so the editor opens before the viewer changes.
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

		// The new viewer is published as soon as the session resolves.
		await act(async () => releaseSession!(okJson({ authenticated: true, user: sessionUser })));
		await waitForUi(() => (box.textContent ?? "").includes("hu/bob") && (box.textContent ?? "").includes("View world"));

		const readonlyTextareas = [...box.querySelectorAll<HTMLTextAreaElement>("textarea")].map((el) => el.value);
		expect(readonlyTextareas).toContain("Owner world prompt.");
		expect(readonlyTextareas).toContain("Public description.");
		expect(readonlyTextareas.join("\n")).not.toContain("UNSAVED OWNER DRAFT");
		expect(readonlyTextareas.join("\n")).not.toContain("UNSAVED DESCRIPTION DRAFT");
		holdWorlds = false;
		await act(async () => pendingWorlds.pop()!(okJson({
			worlds: [publicWorldListSummary(primary, { forumCount: 0, botCount: 0 })],
		})));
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
			if (url.pathname === "/api/me/bots") return Promise.resolve(okJson({ bots: [currentBot] }));
			if (url.pathname === `/api/me/bots/${currentBot.id}` && (init?.method ?? "GET") === "GET") {
				if (holdMeBots) return new Promise<Response>((resolve) => pendingMeBots.push(resolve));
				return Promise.resolve(okJson({ bot: currentBot }));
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
				const { changes } = JSON.parse(String(init.body)) as OwnerEdit;
				const saved = makeWorld({ ...currentWorld, description: typeof changes.description === "string"
					? localizedText(changes.description, en) : currentWorld.description });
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
			const detail = detailResponse(url.pathname, [currentBot], init?.method);
			if (detail) return Promise.resolve(detail);
			if (url.pathname.endsWith("/forums")) return Promise.resolve(okJson({ forums: [] }));
			if (url.pathname.endsWith("/groups")) return Promise.resolve(okJson({ members: [], groups: [] }));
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
		window.history.replaceState(null, "", "/w/primary/u/scout/edit");
		await act(async () => { root.render(<App />); });
		await waitForUi(() => [...box.querySelectorAll<HTMLTextAreaElement>("textarea")].some((el) => el.value === "Owned bio."));

		holdMeBots = true;
		await act(async () => { findButton(box, "Refresh")!.click(); });
		await flushUi();
		expect(pendingMeBots).toHaveLength(1);

		await waitForUi(() => [...box.querySelectorAll<HTMLTextAreaElement>("textarea")].some((el) => el.value === "Owned bio."));
		const bioArea = [...box.querySelectorAll<HTMLTextAreaElement>("textarea")].find((el) => el.value === "Owned bio.")!;

		holdMeBots = false;
		currentBot = makeBot({ shortBio: localizedText("Updated bio", en) });
		await act(async () => { pendingMeBots.pop()!(okJson({ bot: currentBot })); });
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
			if (url.pathname === "/api/me/bots") return Promise.resolve(okJson({ bots: [aliceScout] }));
			if (url.pathname === `/api/me/bots/${aliceScout.id}`) {
				meBotsRequests += 1;
				if (meBotsPolicy === "always-503") {
					return Promise.resolve(errJson("server_error", "Service unavailable", 503));
				}
				if (meBotsPolicy === "once-503" && meBotsRequests === 1) {
					return Promise.resolve(errJson("server_error", "Service unavailable", 503));
				}
				return Promise.resolve(okJson({ bot: aliceScout }));
			}
			if (url.pathname === `/api/me/worlds/${primary.id}`) {
				return new Promise<Response>((resolve) => pendingOwnedWorlds.push(resolve));
			}
			if (url.pathname === "/api/worlds") return Promise.resolve(okJson({ worlds: [publicWorldListSummary(primary, { forumCount: 0, botCount: 1 })] }));
			if (url.pathname === "/api/worlds/primary/bots") return Promise.resolve(okJson({ worldId: primary.id, bots: [publicParticipantSummary(aliceScout)] }));
			const detail = detailResponse(url.pathname, [aliceScout]);
			if (detail) return Promise.resolve(detail);
			if (url.pathname.endsWith("/forums")) return Promise.resolve(okJson({ forums: [] }));
			if (url.pathname.endsWith("/groups")) return Promise.resolve(okJson({ members: [], groups: [] }));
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
				const { changes } = JSON.parse(String(init.body)) as OwnerEdit;
				const trimmed = typeof changes.description === "string" ? localizedText(changes.description.trim(), en) : currentWorld.description;
				currentWorld = makeWorld({ ...currentWorld, description: trimmed });
				return Promise.resolve(okJson({ world: currentWorld }));
			}
			if (init?.method === "PATCH" && url.pathname === `/api/me/bots/${currentBot.id}`) {
				const { changes } = JSON.parse(String(init.body)) as OwnerEdit;
				const trimmed = typeof changes.shortBio === "string" ? localizedText(changes.shortBio.trim(), en) : currentBot.shortBio;
				currentBot = makeBot({ ...currentBot, shortBio: trimmed });
				return Promise.resolve(okJson({ bot: currentBot }));
			}
			if (url.pathname === "/api/worlds/primary/bots") return Promise.resolve(okJson({ worldId: currentWorld.id, bots: [publicParticipantSummary(currentBot)] }));
			const detail = detailResponse(url.pathname, [currentBot], init?.method);
			if (detail) return Promise.resolve(detail);
			if (url.pathname.endsWith("/forums")) return Promise.resolve(okJson({ forums: [] }));
			if (url.pathname.endsWith("/groups")) return Promise.resolve(okJson({ members: [], groups: [] }));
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
				if (url.pathname === "/api/me/bots") return Promise.resolve(okJson({ bots: [scout] }));
				if (url.pathname === `/api/me/bots/${scout.id}`) {
					meBotsCalls += 1;
					if (meBotsCalls === 1) return Promise.resolve(okJson({ bot: scout }));
					if (meBotsCalls === 2) return new Promise<Response>((resolve) => heldRefresh.push(resolve));
					return new Promise<Response>((resolve) => heldRetry.push(resolve));
				}
				if (url.pathname === "/api/worlds") return Promise.resolve(okJson({ worlds: [publicWorldListSummary(primary, { forumCount: 0, botCount: 1 })] }));
				if (url.pathname === "/api/worlds/primary/bots") return Promise.resolve(okJson({ worldId: primary.id, bots: [publicParticipantSummary(scout)] }));
				const detail = detailResponse(url.pathname, [scout]);
				if (detail) return Promise.resolve(detail);
				if (url.pathname.endsWith("/forums")) return Promise.resolve(okJson({ forums: [] }));
				if (url.pathname.endsWith("/groups")) return Promise.resolve(okJson({ members: [], groups: [] }));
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

			// Refresh returns 404 -> cached detail stays mounted while automatic retry runs.
			await act(async () => { heldRefresh.shift()!(errJson("not_found", "Participant unavailable", 404)); });
			await waitForUi(() => heldRetry.length === 1);
			expect(draftControl.value).toBe("DRAFT SCOUT");

			await act(async () => heldRetry.shift()!(okJson({ bot: {
				...scout,
				avatarUrl: "/fresh-scout.svg",
				inferenceSettings: { imageGeneration: { prompt: localizedText("Fresh avatar prompt", en) } },
			} })));
			await flushUi(8);
			expect(meBotsCalls).toBe(3);
			const live = screen.kind === "notes" ? document.querySelector("[role='dialog'] textarea")
				: screen.kind === "loop" ? box.querySelector("input[aria-label='Inject a thought or focus']")
				: box.querySelector("textarea");
			expect(live).toBe(draftControl);
			expect((live as HTMLInputElement | HTMLTextAreaElement).value).toBe("DRAFT SCOUT");
			expect(box.querySelector("img[src$='/fresh-scout.svg']")).not.toBeNull();
		}
	});

});

function textValueForTest(value: { text: string } | string | undefined): string {
	return typeof value === "string" ? value : value?.text ?? "";
}

const scoutDetailPath = "/api/me/bots/bot_scout";
const scoutPublicPath = "/api/worlds/primary/bots/scout";
const scoutEditPath = "/w/primary/u/scout/edit";
const pipDetailPath = "/api/me/bots/bot_pip";
const pipEditPath = "/w/primary/u/pip/edit";

function participantFixture(options: { detailVersions?: DetailVersions } = {}) {
	const alice = makeUser("usr_alice", "alice", "Alice");
	const primary = makeWorld();
	const second = makeWorld({ id: "wld_second", handle: "second", name: localizedText("Second World", en) });
	const scout = makeBot();
	const pip = makeBot({
		id: "bot_pip", handle: "pip", displayName: localizedText("Owned pip", en),
		shortBio: localizedText("Pip bio.", en), prompt: localizedText("Pip source prompt.", en),
	});
	const requests: string[] = [];
	const rows = new Map([scout, pip].map((bot) => [bot.id, bot]));
	const routes = new Map<string, (init?: RequestInit, url?: URL) => Response | Promise<Response>>();
	const result = { alice, scout, pip, primary, second, rows, routes, requests, viewer: alice };
	vi.stubGlobal("fetch", async (input: string | URL, init?: RequestInit) => {
		const url = new URL(input, "http://localhost");
		const method = init?.method ?? "GET";
		const path = url.pathname;
		requests.push(`${method} ${path}${url.search}`);
		const custom = routes.get(`${method} ${path}`);
		if (custom) return custom(init, url);
		if (path === "/api/session") return okJson({ authenticated: true, user: result.viewer });
		if (path === "/api/me/auth/credentials") return okJson({ credentials: [], nextCursor: null });
		if (path === "/api/me/profile") return okJson({ profile: { ...result.viewer, inferenceSettings: {} } });
		if (path === "/api/worlds") return okJson({
			worlds: [primary, second].map((world) => publicWorldListSummary(world, { forumCount: 0, botCount: 2 })),
		});
		const values = [...rows.values()];
		if (path === "/api/me/bots") return okJson({ bots: values.filter((bot) => bot.ownerUserId === result.viewer.id) });
		const worldId = path.includes("/second/") ? second.id : primary.id;
		if (path.endsWith("/bots")) return okJson({ bots: [], worldId });
		const detail = detailResponse(path, values, method, options.detailVersions);
		if (detail) return detail;
		if (path.endsWith("/forums")) return okJson({ forums: [] });
		if (path.endsWith("/groups")) return okJson({ members: [], groups: [], worldId });
		if (path.endsWith("/subscriptions")) return okJson({ subscriptions: [] });
		if (path.endsWith("/notifications")) return okJson({ unreadCount: 0, notifications: [] });
		if (path.endsWith("/discord-invite")) return okJson({ dismissed: true });
		if (path.endsWith("/follows")) return okJson({ graph: { following: [], followers: [] } });
		if (path.endsWith("/activity")) return okJson({ feed: { activities: [] } });
		if (path.endsWith("/notes")) return okJson({ ids: [] });
		if (path.endsWith("/context-budget")) return okJson({ budget: null });
		if (path.endsWith("/runtime/status")) return okJson({ status: { running: false } });
		if (path.endsWith("/runtime/events")) return okJson({ events: [], nextAfter: 0 });
		if (path.endsWith("/runtime/messages")) {
			return okJson({ page: { currentPage: 1, totalPages: 1, pages: [], compactionPageBySeq: {} }, messages: [], entries: [] });
		}
		if (path.endsWith("/effective-models")) return okJson({ effectiveModels: { models: [] } });
		if (path.endsWith("/effective-model")) return okJson({ model: { botId: scout.id, effectiveModel: "openrouter/free" } });
		return okJson({});
	});
	return result;
}

function avatarFixture(options?: Parameters<typeof participantFixture>[0]) {
	const fixture = participantFixture(options);
	const { scout, routes, rows } = fixture;
	function withAvatar(prompt: string, avatarUrl: string): BotSummary {
		return { ...scout, avatarUrl, inferenceSettings: { imageGeneration: { prompt: localizedText(prompt, en) } } };
	}
	rows.set(scout.id, withAvatar("Original avatar prompt", "/original.svg"));
	const imageModel = "example/image";
	let revision = 1;
	let storedRatio = "1:1";
	const configuration = () => ({ id: "cfg_scout", displayName: "Scout", kind: "bot",
		identity: { kind: "bot", botId: scout.id }, revision, path: [],
		credential: { mode: "inherit", resolution: { kind: "unavailable", reason: "no_credential" } },
		imagePreviews: { participant: { model: imageModel }, world: { model: imageModel } },
		fields: Object.fromEntries(inferenceEditorFields.map((field) => {
			const effective = field === "imageModel" ? imageModel : field === "imageAspectRatio" ? storedRatio : null;
			const request = { kind: "value", value: effective };
			const inherited = { request, effective, provenance: { unset: null }, adjustment: null };
			const override = field === "imageAspectRatio" ? { kind: "value", value: storedRatio } : { kind: "inherit" };
			return [field, { ...inherited, inherited, override }];
		})),
	});
	routes.set(`GET /api/me/inference-configurations/fixed/bot/${scout.id}`, () => okJson({ configuration: configuration() }));
	routes.set("GET /api/openrouter/image-models", () => okJson({
		models: [{ id: imageModel, name: "Image model", inputModalities: ["text", "image"], outputModalities: ["image"] }],
	}));
	return { ...fixture, withAvatar, configuration, changeRatio(value: string) { storedRatio = value; revision += 1; } };
}

function holdResponse() {
	let resolve!: (response: Response) => void;
	const promise = new Promise<Response>((done) => { resolve = done; });
	return { promise, resolve: (response: Response) => act(async () => { resolve(response); }) };
}

function absent() {
	return errJson("not_found", "Participant unavailable", 404);
}

function outage() {
	return errJson("server_error", "Detail service unavailable", 503);
}

function denied() {
	return errJson("unauthorized", "Owner access denied", 401);
}

async function openApp(path: string, strict = false) {
	window.history.replaceState(null, "", path);
	await act(async () => root.render(strict ? <StrictMode><App /></StrictMode> : <App />));
	await flushUi();
}

function textareaWith(value: string): HTMLTextAreaElement | undefined {
	return [...box.querySelectorAll("textarea")].find((item) => item.value === value);
}

async function click(label: string, container: HTMLElement = box) {
	const button = findButton(container, label);
	expect(button, label).toBeDefined();
	expect(button?.disabled, label).toBe(false);
	await act(async () => button!.click());
	await flushUi();
}

describe("participant detail visits", () => {
	it.each(["owner", "profile"] as const)("starts both private reads before worlds and waits when %s fails", async (fails) => {
		const { routes, requests, alice, primary } = participantFixture();
		const worlds = holdResponse();
		const profile = holdResponse();
		const fleet = holdResponse();
		routes.set("GET /api/worlds", () => worlds.promise);
		routes.set("GET /api/me/profile", () => profile.promise);
		routes.set("GET /api/me/bots", () => fleet.promise);
		await openApp("/me/bots");
		expect(requests.filter((path) => path === "GET /api/session")).toHaveLength(1);
		expect(requests.filter((path) => path === "GET /api/me/profile")).toHaveLength(1);
		expect(requests.filter((path) => path === "GET /api/me/bots?view=list")).toHaveLength(1);
		expect(box.textContent).toContain("Loading local data...");
		await worlds.resolve(okJson({ worlds: [publicWorldListSummary(primary, { botCount: 2, forumCount: 0 })] }));
		await (fails === "owner" ? fleet : profile).resolve(outage());
		expect(box.textContent).toContain("Loading local data...");
		if (fails === "owner") await profile.resolve(okJson({ profile: { ...alice, inferenceSettings: {} } }));
		else await fleet.resolve(okJson({ bots: [] }));
		await flushUi();
		expect(box.textContent).not.toContain("Loading local data...");
		expect(box.querySelector(".toast-error")).not.toBeNull();
		expect(box.textContent).toContain(fails === "owner" ? "Could not load the list." : "You do not own any bots yet");
	});

	it("keeps My Bots loading after opening a direct participant before the fleet is ready", async () => {
		const { routes, scout } = participantFixture();
		const fleet = holdResponse();
		routes.set("GET /api/me/bots", () => fleet.promise);
		await openApp("/w/primary/u/scout");
		expect(box.textContent).toContain("Owned scout");
		await navigateTo("/me/bots");
		expect(box.textContent).toContain("Loading the list…");
		expect(box.textContent).not.toContain("Loading local data...");
		expect(box.textContent).not.toContain("You do not own any bots yet");
		await fleet.resolve(okJson({ bots: [scout] }));
		expect(box.textContent).toContain("Owned scout");
	});

	it("holds world deletion and uses the summary count until its full world list arrives", async () => {
		const { routes, primary } = participantFixture();
		const worldList = holdResponse();
		const groups = holdResponse();
		routes.set("GET /api/worlds/primary/bots", () => worldList.promise);
		routes.set("GET /api/worlds/primary/groups", () => groups.promise);
		await openApp("/w/primary?tab=bots");
		const deleteButton = () => [...box.querySelectorAll<HTMLButtonElement>("button")].find((button) =>
			button.title === "Delete all bots in this world first" || button.title === "Delete world");
		expect(box.textContent).toContain("Loading the list…");
		expect(box.textContent).not.toContain("No bots in this world");
		expect(box.textContent).toContain("2 bots");
		expect(deleteButton()?.disabled).toBe(true);
		await worldList.resolve(okJson({ worldId: primary.id, bots: [] }));
		expect(deleteButton()?.disabled).toBe(false);
		await click("Delete");
		expect(document.querySelector("[role='dialog']")?.textContent).toContain("Delete this world?");
		await groups.resolve(okJson({ worldId: primary.id, groups: [], members: [] }));
	});

	it.each(["different", "same"] as const)("rejects the old boot fleet after sign-out and login as the %s viewer", async (next) => {
		const fixture = participantFixture();
		const { routes, requests, scout, alice } = fixture;
		const oldFleet = holdResponse();
		routes.set("GET /api/me/bots", () => oldFleet.promise);
		await openApp("/w/primary/u/scout");
		expect(box.textContent).toContain("Owned scout");
		await navigateTo("/");
		routes.set("GET /api/session", () => okJson({ authenticated: false, user: null }));
		await click("Refresh");
		routes.delete("GET /api/session");
		fixture.viewer = next === "same" ? alice : makeUser("usr_else", "else-user", "Else User");
		const current = { ...scout, id: "bot_new", ownerUserId: fixture.viewer.id, displayName: localizedText("Current owner row", en) };
		routes.set("GET /api/me/bots", () => okJson({ bots: [current] }));
		await click("Refresh");
		await oldFleet.resolve(okJson({ bots: [scout] }));
		await navigateTo("/me/bots");
		expect(box.textContent).toContain("Current owner row");
		expect(box.textContent).not.toContain("Owned scout");
		expect(requests.filter((path) => path === "GET /api/me/profile")).toHaveLength(2);
		expect(requests.filter((path) => path === "GET /api/me/bots?view=list")).toHaveLength(2);
	});

	it("loads one profile and fleet before delayed worlds for an incomplete account", async () => {
		const fixture = participantFixture();
		fixture.viewer = { ...fixture.alice, profileComplete: false };
		const worlds = holdResponse();
		fixture.routes.set("GET /api/worlds", () => worlds.promise);
		await openApp("/");
		expect(fixture.requests.filter((path) => path === "GET /api/me/profile")).toHaveLength(1);
		expect(fixture.requests.filter((path) => path === "GET /api/me/bots?view=list")).toHaveLength(1);
		await worlds.resolve(okJson({ worlds: [] }));
		expect(location.pathname).toBe("/me/profile");
	});

	it.each([
		["", "Owned scout"],
		["/edit", "Save changes"],
		["/loop", "Autonomous loop"],
		["/avatar", "Generate Avatar"],
	])("opens %s with the fleet still pending", async (suffix, readyText) => {
		const { routes, requests } = participantFixture();
		const list = holdResponse();
		routes.set("GET /api/me/bots", () => list.promise);
		await openApp(`/w/primary/u/scout${suffix}`);
		await waitForUi(() => box.textContent?.includes(readyText) ?? false);
		expect(box.textContent).toContain(readyText);
		expect(requests.filter((url) => url === `GET ${scoutPublicPath}`)).toHaveLength(1);
		expect(requests.filter((url) => url === `GET ${scoutDetailPath}`)).toHaveLength(1);
		expect(requests.filter((url) => url === "GET /api/me/bots?view=list")).toHaveLength(1);
		await list.resolve(suffix === "" ? outage() : okJson({ bots: [] }));
		await flushUi();
		expect(box.textContent).toContain(readyText);
	});

	it.each([false, true])("preserves a save across startup lists (list finishes during write: %s)", async (listFirst) => {
		const { routes, requests, scout, primary } = participantFixture();
		const fleet = holdResponse();
		const world = holdResponse();
		const patch = holdResponse();
		const lists = async () => {
			await fleet.resolve(okJson({ bots: [scout] }));
			await world.resolve(okJson({ bots: [publicParticipantSummary(scout)], worldId: primary.id }));
			await flushUi();
		};
		routes.set("GET /api/me/bots", () => fleet.promise);
		routes.set("GET /api/worlds/primary/bots", () => world.promise.then((response) => response.clone()));
		routes.set(`PATCH ${scoutDetailPath}`, () => patch.promise);
		await openApp(scoutEditPath);
		expect(requests).toContain("GET /api/worlds/primary/bots?view=list");
		await setControlValue(textareaWith("Owned bio.")!, "First draft");
		await click("Save changes");
		await setControlValue(textareaWith("First draft")!, "Typed during save");
		if (listFirst) await lists();
		expect(findButton(box, "Save changes")?.disabled).toBe(true);
		expect(findButton(box, "Refresh")?.disabled).toBe(true);
		const saved = { ...scout, displayName: localizedText("Saved Scout name", en), shortBio: localizedText("Normalized bio.", en) };
		// The server projection, as returned by the replacement GETs, supplies
		// the rows. The write result can normalize detail independently.
		routes.set("GET /api/me/bots", () => okJson({ bots: [saved] }));
		routes.set("GET /api/worlds/primary/bots", () => okJson({ bots: [publicParticipantSummary(saved)], worldId: primary.id }));
		await patch.resolve(okJson({ bot: saved, affectedBots: [] }));
		if (!listFirst) await lists();
		await waitForUi(() => findButton(box, "Save changes")?.disabled === false);
		expect(textareaWith("Typed during save")).toBeDefined();
		expect(findButton(box, "Save changes")?.disabled).toBe(false);
		expect(requests.filter((request) => request === `PATCH ${scoutDetailPath}`)).toHaveLength(1);
		const worldReads = requests.filter((request) => request === "GET /api/worlds/primary/bots?view=list").length;
		await navigateTo("/w/primary?tab=bots");
		expect(box.textContent).toContain("Normalized bio.");
		expect(box.textContent).not.toContain("Owned bio.");
		expect(requests.filter((request) => request === "GET /api/worlds/primary/bots?view=list")).toHaveLength(worldReads);
		await navigateTo("/me/bots");
		await waitForUi(() => Boolean(box.querySelector(".bot-table-row")?.textContent?.includes("Saved Scout name")));
		expect(box.querySelector(".bot-table-row")?.textContent).toContain("Saved Scout name");
	});

	it("shows only conflicting participant fields and checks the shown value on the next save", async () => {
		const { routes, scout } = participantFixture();
		const attempts: OwnerEdit[] = [];
		const initial = scout.shortBio.text;
		routes.set(`PATCH ${scoutDetailPath}`, init => {
			attempts.push(JSON.parse(String(init?.body)));
			const shortBio = attempts.length === 1 ? "Another tab's bio" : "A third version";
			return Response.json({
				ok: false, error: "conflict", message: "Changed",
				details: { editCause: "changed", editConflicts: { shortBio } },
			}, { status: 409 });
		});
		await openApp(scoutEditPath);
		await waitForUi(() => Boolean(textareaWith(initial)));
		await setControlValue(textareaWith(initial)!, "My bio");
		await click("Save changes");
		expect(box.querySelector(".owner-edit-notice")?.textContent).toBe("A newer version is saved. Your edits are still here. To keep yours, save again.");
		expect(box.querySelector(".owner-edit-conflict output")?.textContent).toBe("Another tab's bio");
		expect(textareaWith("My bio")).toBeDefined();
		await click("Save changes");
		expect(attempts.map(attempt => attempt.expected)).toEqual([{ shortBio: initial }, { shortBio: "Another tab's bio" }]);
		expect(box.querySelector(".owner-edit-conflict output")?.textContent).toBe("A third version");
		await click("Use saved version");
		expect(textareaWith("A third version")).toBeDefined();
		expect(findButton(box, "Save changes")?.disabled).toBe(true);
	});

	it("saves all edited fields on retry when only a long prompt conflicts", async () => {
		const { routes, scout } = participantFixture();
		const attempts: OwnerEdit[] = [];
		const originalPrompt = scout.prompt!.text;
		const savedPrompt = "Record each tidal observation in the log. ".repeat(150).slice(0, 6000);
		const changes = { prompt: "My prompt", shortBio: "My bio" };
		routes.set(`PATCH ${scoutDetailPath}`, init => {
			attempts.push(JSON.parse(String(init?.body)));
			if (attempts.length === 1) {
				return Response.json({
					ok: false, error: "conflict", message: "Changed",
					details: { editCause: "changed", editConflicts: { prompt: savedPrompt } },
				}, { status: 409 });
			}
			return okJson({ bot: { ...scout, prompt: localizedText(changes.prompt, en), shortBio: localizedText(changes.shortBio, en) } });
		});
		await openApp(scoutEditPath);
		await waitForUi(() => Boolean(textareaWith(originalPrompt)));
		await setControlValue(textareaWith(originalPrompt)!, changes.prompt);
		await setControlValue(textareaWith(scout.shortBio.text)!, changes.shortBio);
		await click("Save changes");
		const savedVersions = box.querySelectorAll<HTMLOutputElement>(".owner-edit-conflict output");
		expect(savedVersions).toHaveLength(1);
		expect(savedVersions[0]?.textContent).toBe(savedPrompt);
		expect(savedVersions[0]?.tabIndex).toBe(0);
		expect(textareaWith(changes.prompt)).toBeDefined();
		expect(textareaWith(changes.shortBio)).toBeDefined();

		await click("Save changes");
		expect(attempts).toEqual([originalPrompt, savedPrompt].map(prompt => ({
			kind: "owner_edit", id: scout.id, changes,
			expected: { prompt, shortBio: scout.shortBio.text },
		})));
		expect(box.querySelector(".owner-edit-notice")).toBeNull();
		expect(findButton(box, "Save changes")?.disabled).toBe(true);
	});

	it("keeps a field typed during a save with its original expectation", async () => {
		const { routes, scout } = participantFixture();
		const patch = holdResponse();
		const attempts: OwnerEdit[] = [];
		routes.set(`PATCH ${scoutDetailPath}`, init => {
			attempts.push(JSON.parse(String(init?.body)));
			return attempts.length === 1 ? patch.promise : outage();
		});
		await openApp(scoutEditPath);
		await waitForUi(() => Boolean(textareaWith(scout.shortBio.text)));
		await setControlValue(textareaWith(scout.shortBio.text)!, "My bio");
		await click("Save changes");
		await setControlValue(textareaWith(scout.prompt!.text)!, "My prompt typed later");
		await patch.resolve(okJson({ bot: { ...scout, shortBio: localizedText("My bio", en), prompt: localizedText("Newer prompt", en) } }));
		await waitForUi(() => findButton(box, "Save changes")?.disabled === false);
		expect(textareaWith("My prompt typed later")).toBeDefined();
		expect(textareaWith("My bio")).toBeDefined();
		await click("Save changes");
		expect(attempts[1]).toMatchObject({ changes: { prompt: "My prompt typed later" }, expected: { prompt: scout.prompt!.text } });
		expect(textareaWith("My prompt typed later")).toBeDefined();
	});

	it("keeps a successful edit when lists fail and retries only the read", async () => {
		const { routes, requests, scout } = participantFixture();
		const saved = { ...scout, shortBio: localizedText("Saved description.", en) };
		routes.set(`PATCH ${scoutDetailPath}`, () => {
			routes.set("GET /api/me/bots", outage);
			routes.set("GET /api/worlds/primary/bots", outage);
			return okJson({ bot: saved, affectedBots: [] });
		});
		await openApp(scoutEditPath);
		await setControlValue(textareaWith("Owned bio.")!, "Description to save.");
		await click("Save changes");
		expect(textareaWith("Saved description.")).toBeDefined();
		await navigateTo("/me/bots");
		expect(box.textContent).toContain("Could not load the list.");
		const dbRow = { ...saved, displayName: localizedText("Name from the D1 projection", en) };
		routes.set("GET /api/me/bots", () => okJson({ bots: [dbRow] }));
		await click("Refresh", box.querySelector(".main")!);
		expect(box.textContent).toContain("Name from the D1 projection");
		expect(box.textContent).not.toContain("Could not load the list.");
		expect(requests.filter((path) => path === `PATCH ${scoutDetailPath}`)).toHaveLength(1);
	});

	it.each([
		["owner_participants", 1000, "/api/me/bots", "/me/bots"],
		["world_participants", 1000, "/api/worlds/primary/bots", "/w/primary?tab=bots"],
		["group_members", 1000, "/api/worlds/primary/groups", "/w/primary?tab=groups"],
		["groups", 500, "/api/worlds/primary/groups", "/w/primary?tab=groups"],
		["group_memberships", 99000, "/api/worlds/primary/groups", "/w/primary?tab=groups"],
	] as const)("surfaces %s overflow without falling back to a full list", async (collection, cap, endpoint, path) => {
		const { routes, requests } = participantFixture();
		routes.set(`GET ${endpoint}`, () => new Response(JSON.stringify({
			ok: false, error: "list_overflow", message: "The list exceeds its limit.",
			details: { listOverflow: { collection, cap } },
		}), { status: 409 }));
		await openApp(path);
		expect(box.textContent).toContain(`This list exceeds its limit of ${cap}.`);
		expect(box.textContent).not.toMatch(/No (bots|groups) in this world|do not own any bots/);
		if (collection === "world_participants") expect((box.querySelector("button[title='Delete all bots in this world first']") as HTMLButtonElement)?.disabled).toBe(true);
		expect(requests).not.toContain(`GET ${endpoint}`);
		expect(requests.filter((entry) => entry === `GET ${endpoint}?view=list`)).toHaveLength(1);
		await navigateTo("/w/primary/u/scout");
		expect(box.textContent).toContain("Owned scout");
	});

	it("waits for complete streamed groups and sources a short write from the next group list", async () => {
		const { routes, requests, primary } = participantFixture();
		const group = { id: "grp_one", worldId: primary.id, ownerUserId: primary.createdByUserId, memberIds: [],
			displayTitle: "Complete group", language: en, customTitle: null, titleSource: "members", createdAt: now, updatedAt: now };
		let stream!: ReadableStreamDefaultController<Uint8Array>;
		const body = new ReadableStream<Uint8Array>({ start(controller) { stream = controller; } });
		routes.set("GET /api/worlds/primary/groups", () => new Response(body));
		const encode = new TextEncoder();
		await openApp("/w/primary?tab=groups");
		const prefix = JSON.stringify({ ok: true, data: { worldId: primary.id, groups: [group], members: [] } });
		await act(async () => stream.enqueue(encode.encode(prefix.slice(0, -2))));
		expect(box.textContent).toContain("Loading the list…");
		expect(box.textContent).not.toContain("Complete group");
		expect(findButton(box, "New group")).toBeUndefined();
		await act(async () => { stream.enqueue(encode.encode(prefix.slice(-2))); stream.close(); });
		await flushUi();
		expect(box.textContent).toContain("Complete group");
		routes.set("POST /api/worlds/primary/groups", () => {
			routes.set("GET /api/worlds/primary/groups", () => okJson({ worldId: primary.id, members: [],
				groups: [group, { ...group, id: "grp_two", displayTitle: "Title from next GET" }] }));
			return okJson({ groupId: "grp_two" }, 201);
		});
		await click("New group");
		expect(requests).toContain("POST /api/worlds/primary/groups?reply=short");
		expect(requests.filter((entry) => entry === "GET /api/worlds/primary/groups?view=list")).toHaveLength(2);
		expect(box.textContent).toContain("Title from next GET");
	});

	it("requires at most 96 group additions and refetches after each short group reply", async () => {
		const { routes, requests, scout, primary } = participantFixture();
		const candidates = Array.from({ length: 97 }, (_, index) => ({
			...scout, id: `bot_candidate_${index}`, handle: `candidate-${String(index).padStart(2, "0")}`, tick: "enabled",
		}));
		let memberIds: string[] = [];
		let groupExists = true;
		let title = "Harbor watch";
		const groupPath = "/api/worlds/primary/groups/grp_one";
		const groupListPath = "GET /api/worlds/primary/groups?view=list";
		routes.set("GET /api/worlds/primary/bots", () => okJson({ worldId: primary.id, bots: candidates }));
		routes.set("GET /api/worlds/primary/groups", () => okJson({
			worldId: primary.id, members: candidates.filter((row) => memberIds.includes(row.id)),
			groups: groupExists ? [{ id: "grp_one", worldId: primary.id, ownerUserId: primary.createdByUserId, memberIds,
				displayTitle: title, language: en, customTitle: null, titleSource: "custom", createdAt: now, updatedAt: now }] : [],
		}));
		routes.set(`POST ${groupPath}/bots`, (init) => {
			memberIds = JSON.parse(String(init?.body)).botIds;
			return okJson({ groupId: "grp_one" });
		});
		routes.set(`DELETE ${groupPath}/bots/bot_candidate_0`, () => {
			memberIds = memberIds.filter((id) => id !== "bot_candidate_0");
			return okJson({ groupId: "grp_one" });
		});
		routes.set(`PATCH ${groupPath}`, () => {
			title = "Title from group GET";
			return okJson({ groupId: "grp_one" });
		});
		routes.set(`DELETE ${groupPath}`, () => {
			groupExists = false;
			return okJson({ groupId: "grp_one" });
		});
		await openApp("/w/primary?tab=groups");
		await click("Add bots");
		const dialog = document.querySelector<HTMLElement>("[role='dialog']")!;
		const checks = [...dialog.querySelectorAll<HTMLInputElement>("input[type='checkbox']")];
		expect(checks).toHaveLength(97);
		await act(async () => { for (const check of checks) check.click(); });
		expect(findButton(dialog, "Add selected bots")?.disabled).toBe(true);
		expect(dialog.textContent).toContain("Select at most 96 participants.");
		expect(requests).not.toContain(`POST ${groupPath}/bots?reply=short`);
		await act(async () => checks.at(-1)!.click());
		await click("Add selected bots", dialog);
		expect(memberIds).toHaveLength(96);
		expect(box.querySelectorAll(".group-member-card")).toHaveLength(96);

		await act(async () => box.querySelector<HTMLButtonElement>("[title='Remove from group']")!.click());
		await flushUi();
		expect(box.querySelectorAll(".group-member-card")).toHaveLength(95);
		await act(async () => box.querySelector<HTMLButtonElement>("[aria-label='Edit group title']")!.click());
		await setControlValue(box.querySelector<HTMLInputElement>("[aria-label='Group title']")!, "Draft title");
		await click("Save");
		expect(box.textContent).toContain("Title from group GET");
		await act(async () => box.querySelector<HTMLButtonElement>("[aria-label='Delete group']")!.click());
		await click("Delete group", document.querySelector<HTMLElement>("[role='dialog']")!);
		expect(box.textContent).toContain("No groups in this world");
		expect(requests.filter((path) => path.includes("/groups/grp_one") && !path.startsWith("GET"))).toEqual([
			`POST ${groupPath}/bots?reply=short`, `DELETE ${groupPath}/bots/bot_candidate_0?reply=short`,
			`PATCH ${groupPath}?reply=short`, `DELETE ${groupPath}?reply=short`,
		]);
		expect(requests.filter((path) => path === groupListPath)).toHaveLength(5);
	});

	it.each([1000, 1001])("enforces the Spread limit with %s intended ids", async (count) => {
		const { routes, requests, scout } = participantFixture();
		const rows = Array.from({ length: count }, (_, index) => ({
			...scout, id: `bot_fixture_${index}`, handle: `fixture-${index}`, tick: "enabled",
		}));
		let sent: string[] | null = null;
		routes.set("GET /api/me/bots", () => okJson({ bots: rows }));
		routes.set("POST /api/me/bots/spread-ticks", (init) => {
			sent = JSON.parse(String(init?.body)).botIds;
			return okJson({ spread: { scheduled: [], skipped: { paused: 0, running: 0, changed: 0 } } });
		});
		await openApp("/me/bots");
		await act(async () => box.querySelector<HTMLInputElement>("input[aria-label='Select all visible bots']")!.click());
		await click("Spread ticks");
		await click("Spread ticks", document.querySelector<HTMLElement>("[role='dialog']")!);
		if (count === 1000) {
			expect(sent).toEqual(rows.map((row) => row.id));
			expect(requests.filter((path) => path === "POST /api/me/bots/spread-ticks?reply=short")).toHaveLength(1);
		} else {
			expect(sent).toBeNull();
			expect(box.textContent).toContain("Select at most 1000 participants.");
		}
	}, 20_000);

	it("removes each confirmed child-first deletion and refreshes once after a mixed batch", async () => {
		const { routes, requests, rows, scout, pip, second } = participantFixture();
		const child = { ...pip, homeWorldId: second.id, homeWorldHandle: second.handle, linkedSourceBotId: scout.id };
		const grandchild = { ...scout, id: "bot_child", handle: "grandchild", linkedSourceBotId: child.id };
		const unrelated = { ...scout, id: "bot_unrelated", handle: "unrelated" };
		const current = new Map([scout, child, grandchild, unrelated].map((row) => [row.id, row]));
		const held = holdResponse();
		routes.set("GET /api/me/bots", () => okJson({ bots: [...current.values()].map((row) => ({ ...row, tick: "enabled" })) }));
		for (const [which, row] of [["parent", scout], ["child", child], ["grandchild", grandchild], ["other", unrelated]] as const) {
			routes.set(`DELETE /api/me/bots/${row.id}`, async () => {
				if (which === "other") return outage();
				if (which === "child") await held.promise;
				current.delete(row.id);
				rows.delete(row.id);
				return okJson({ bot: row });
			});
		}
		await openApp("/me/bots");
		await act(async () => box.querySelector<HTMLInputElement>("input[aria-label='Select all visible bots']")!.click());
		await click("Delete");
		await click("Delete 4 bots", document.querySelector<HTMLElement>("[role='dialog']")!);
		expect(box.querySelector("input[aria-label='Select u/grandchild']")).toBeNull();
		expect(box.querySelector("input[aria-label='Select u/pip']")).not.toBeNull();
		expect(requests.filter((path) => path === "GET /api/me/bots?view=list")).toHaveLength(1);
		await held.resolve(okJson({}));
		await flushUi();
		const mutations = requests.filter((path) => path.startsWith("DELETE /api/me/bots"));
		expect(mutations.indexOf(`DELETE /api/me/bots/${grandchild.id}`)).toBeLessThan(mutations.indexOf(`DELETE /api/me/bots/${child.id}`));
		expect(mutations.indexOf(`DELETE /api/me/bots/${child.id}`)).toBeLessThan(mutations.indexOf(`DELETE /api/me/bots/${scout.id}`));
		expect(box.querySelectorAll(".bot-table-row")).toHaveLength(1);
		expect(box.querySelector<HTMLInputElement>("input[aria-label='Select u/unrelated']")?.checked).toBe(true);
		expect(requests.filter((path) => path === "GET /api/me/bots?view=list")).toHaveLength(2);
	});

	it("keeps Edit controls busy during the legacy Refresh bundle and leaves detail independent", async () => {
		const { routes, requests, scout } = participantFixture();
		const world = holdResponse();
		const detail = holdResponse();
		await openApp(scoutEditPath);
		await setControlValue(textareaWith("Owned bio.")!, "Draft bio");
		routes.set("GET /api/worlds/primary/bots", () => world.promise);
		routes.set(`GET ${scoutDetailPath}`, () => detail.promise);
		routes.set("GET /api/me/bots", () => Promise.reject(new Error("Fleet read failed")));
		await click("Refresh");
		expect(findButton(box, "Save changes")?.disabled).toBe(true);
		expect(findButton(box, "Delete bot")?.disabled).toBe(true);
		expect(findButton(box, "Refresh")?.disabled).toBe(true);
		await world.resolve(okJson({ bots: [publicParticipantSummary(scout)] }));
		await flushUi();
		expect(findButton(box, "Save changes")?.disabled).toBe(false);
		routes.set("GET /api/worlds/primary/bots", () => okJson({ bots: [] }));
		routes.set(`GET ${scoutDetailPath}`, () => okJson({ bot: scout }));
		await click("Refresh");
		expect(requests.filter((request) => request === `GET ${scoutDetailPath}`)).toHaveLength(3);
		await detail.resolve(okJson({ bot: { ...scout, shortBio: localizedText("Retired read", en) } }));
		await flushUi();
		expect(textareaWith("Draft bio")).toBeDefined();
		expect(requests).not.toContain(`PATCH ${scoutDetailPath}`);
	});

	it.each(["write", "refresh"])("dispatches the enabled world card actions during a held %s", async (kind) => {
		const { routes, requests, scout, pip, primary } = participantFixture();
		const held = holdResponse();
		const worldPath = "GET /api/worlds/primary/bots";
		const world = "/w/primary?tab=bots";
		const paused = { ...pip, tickSettings: { ...pip.tickSettings, enabled: false } };
		routes.set(worldPath, () => okJson({ worldId: primary.id, bots: [scout, paused].map((bot) => publicParticipantSummary(bot)) }));
		routes.set(`PATCH ${pipDetailPath}`, () => okJson({ bot: pip }));
		routes.set(`DELETE ${pipDetailPath}`, () => okJson({ bot: pip }));
		if (kind === "write") {
			routes.set(`PATCH ${scoutDetailPath}`, () => held.promise);
			await openApp(scoutEditPath);
			await setControlValue(textareaWith("Owned bio.")!, "Saving");
			await click("Save changes");
			await navigateTo(world);
		} else {
			await openApp(world);
			routes.set(worldPath, () => held.promise);
			await click("Refresh");
		}
		const pipCard = () => [...box.querySelectorAll<HTMLElement>(".bot-card")].find((card) => card.textContent?.includes("u/pip"))!;
		if (kind === "refresh") {
			expect(pipCard()).toBeDefined();
			expect(findButton(pipCard(), "Start")).toBeUndefined();
			expect(findButton(pipCard(), "Delete")).toBeUndefined();
			await held.resolve(outage());
			await flushUi();
			expect(box.textContent).toContain("Could not load the list.");
			expect(requests.filter((request) => request.endsWith(pipDetailPath) && !request.startsWith("GET"))).toEqual([]);
			return;
		}
		await click("Start", pipCard());
		await click("Delete", pipCard());
		await click("Delete bot", document.body);
		expect(requests.filter((request) => request.endsWith(pipDetailPath) && !request.startsWith("GET"))).toEqual([
			`PATCH ${pipDetailPath}`, `DELETE ${pipDetailPath}`,
		]);
		await held.resolve(outage());
		await flushUi();
	});

	it.each([["paused", "enabled", "Start"], ["enabled", "paused", "Run now"]] as const)(
		"asks for a new world action when %s becomes %s before %s",
		async (before, after, action) => {
			const { routes, requests, scout, primary } = participantFixture();
			let tick: "paused" | "enabled" = before;
			const list = "GET /api/worlds/primary/bots";
			routes.set(list, () => okJson({ worldId: primary.id, bots: [{ ...scout, tick }] }));
			routes.set(`PATCH ${scoutDetailPath}`, () => {
				tick = "enabled";
				return okJson({ bot: scout, affectedBots: [] });
			});
			routes.set(`POST ${scoutDetailPath}/runtime/tick`, () => okJson({ run: { runId: "run_scout", status: "started" } }));
			await openApp("/w/primary?tab=bots");
			tick = after;
			await click(action);
			expect(box.textContent).toContain("The available targets changed.");
			expect(requests).not.toContain(`PATCH ${scoutDetailPath}`);
			expect(requests).not.toContain(`POST ${scoutDetailPath}/runtime/tick`);
			await click(after === "enabled" ? "Run now" : "Start");
			expect(requests).toContain(after === "enabled" ? `POST ${scoutDetailPath}/runtime/tick` : `PATCH ${scoutDetailPath}`);
		},
	);

	it.each([
		["Run tick", "Run 1 tick", "enabled", "paused"],
		["Run tick", "Run 1 tick", "paused", "enabled"],
		["Spread ticks", "Spread ticks", "enabled", "paused"],
		["Spread ticks", "Spread ticks", "paused", "enabled"],
	] as const)("rechecks each recipient of %s after an external %s change (%s → %s)",
		async (open, submit, before, after) => {
			const { routes, requests, scout, pip, primary } = participantFixture();
			const mystery = { ...pip, id: "bot_mystery", handle: "mystery", tick: "unknown" };
			let tick: "paused" | "enabled" = before;
			let spreadBody: unknown;
			const projected = () => [{ ...scout, tick }, { ...pip, tick: "enabled" }, mystery];
			routes.set("GET /api/me/bots", () => okJson({ bots: projected() }));
			routes.set("GET /api/worlds/primary/bots", () => okJson({ worldId: primary.id, bots: projected() }));
			for (const path of [scoutDetailPath, pipDetailPath]) {
				routes.set(`POST ${path}/runtime/tick`, () => okJson({ run: { runId: "run", status: "started" } }));
			}
			routes.set("POST /api/me/bots/spread-ticks", (init) => {
				spreadBody = JSON.parse(String(init?.body));
				return okJson({ spread: { scheduled: [], skipped: { paused: 0, running: 0, changed: 0 } } });
			});
			const writes = () => requests.filter((entry) => entry.startsWith("POST") && /runtime\/tick|spread-ticks/.test(entry));
			await openApp("/me/bots");
			for (const handle of ["scout", "pip", "mystery"]) {
				await act(async () => box.querySelector<HTMLInputElement>(`input[aria-label='Select u/${handle}']`)!.click());
			}
			await click(open);
			tick = after;
			const dialog = () => document.querySelector<HTMLElement>("[role='dialog']")!;
			await click(submit === "Run 1 tick" && before === "enabled" ? "Run 2 ticks" : submit, dialog());
			expect(dialog().textContent).toContain("The available targets changed.");
			expect(dialog().textContent).toContain("Some selected participants are unavailable.");
			expect(writes()).toEqual([]);
			await click(submit === "Run 1 tick" && after === "enabled" ? "Run 2 ticks" : submit, dialog());
			if (open === "Spread ticks") {
				expect(writes()).toEqual(["POST /api/me/bots/spread-ticks?reply=short"]);
				expect(spreadBody).toEqual({ botIds: [scout.id, pip.id] });
				expect(requests.filter((entry) => entry === "GET /api/me/bots?view=list")).toHaveLength(4);
			} else {
				expect(writes()).toHaveLength(after === "enabled" ? 2 : 1);
			}
			expect(box.querySelector<HTMLInputElement>("input[aria-label='Select u/mystery']")?.checked).toBe(true);
		},
	);

	it("shows an unknown world tick without offering Run or Start", async () => {
		const { routes, scout, primary } = participantFixture();
		routes.set("GET /api/worlds/primary/bots", () => okJson({ worldId: primary.id, bots: [{ ...scout, tick: "unknown" }] }));
		await openApp("/w/primary?tab=bots");
		const card = box.querySelector<HTMLElement>(".bot-card")!;
		expect(card.textContent).toContain("Tick state unknown");
		expect(findButton(card, "Start")).toBeUndefined();
		expect(findButton(card, "Run now")).toBeUndefined();
		expect(findButton(card, "Refresh")).toBeDefined();
	});

	it("publishes the latest complete world list and drops an obsolete failure", async () => {
		const { routes, scout, primary, requests } = participantFixture();
		const worldList = "GET /api/worlds/primary/bots";
		const first = holdResponse();
		routes.set(worldList, () => first.promise);
		await openApp("/w/primary?tab=bots");
		expect(requests).toContain(worldList + "?view=list");
		routes.set(worldList, () => okJson({ worldId: primary.id, bots: [publicParticipantSummary(scout)] }));
		await click("Refresh");
		expect(box.querySelector(".bot-card")?.textContent).toContain("Owned scout");
		await first.resolve(outage());
		await flushUi();
		expect(box.querySelector(".bot-card")?.textContent).toContain("Owned scout");
		expect(box.querySelector(".toast-error")).toBeNull();
	});

	it("keeps the named world and shows a final state even with an unrelated world list", async () => {
		const { requests, routes } = participantFixture();
		routes.set("GET /api/me/bots", outage);
		await openApp("/w/missing/u/scout");
		expect(requests).toContain("GET /api/worlds/missing/bots/scout");
		expect(requests).not.toContain(`GET ${scoutPublicPath}`);
		expect(box.textContent).toContain("Participant settings unavailable");
		await click("Refresh");
		expect(requests.filter((request) => request === "GET /api/worlds/missing/bots/scout")).toHaveLength(2);
	});

	it("uses only public detail for another viewer and does not request the owner profile", async () => {
		const fixture = participantFixture();
		fixture.viewer = makeUser("usr_bob", "bob", "Bob");
		fixture.rows.set(fixture.scout.id, { ...fixture.scout, owner: fixture.alice });
		await openApp("/w/primary/u/scout");
		expect(box.textContent).toContain("Owned scout");
		expect(box.textContent).toContain("hu/alice");
		expect(box.textContent).not.toContain(fixture.scout.prompt?.text);
		expect(fixture.requests).not.toContain(`GET ${scoutDetailPath}`);
		expect(fixture.requests).not.toContain("GET /api/humans/alice");
		expect(fixture.requests).toContain(`GET ${scoutPublicPath}/effective-model`);
	});

	it("keeps one detail visit across the profile tabs and its owner routes", async () => {
		const { requests } = participantFixture();
		await openApp("/w/primary/u/scout");
		await navigateTo("/w/primary/u/scout?tab=follows");
		await navigateTo("/w/primary/u/scout?tab=notes");
		await navigateTo(scoutEditPath);
		expect(textareaWith("Owned bio.")).toBeDefined();
		expect(requests.filter((request) => request === `GET ${scoutPublicPath}`)).toHaveLength(1);
		expect(requests.filter((request) => request === `GET ${scoutDetailPath}`)).toHaveLength(1);
	});

	it("uses the owner ID without an owner label and keeps a newer paused owner view", async () => {
		const fixture = participantFixture();
		const publicReply = holdResponse();
		const paused = {
			...fixture.scout, owner: undefined, displayName: localizedText("New paused Scout", en),
			tickSettings: { ...fixture.scout.tickSettings, enabled: false },
			updatedAt: "2026-12-15T12:10:00.000Z",
		};
		fixture.routes.set(`GET ${scoutPublicPath}`, () => publicReply.promise);
		fixture.routes.set(`GET ${scoutDetailPath}`, () => okJson({ bot: paused }));
		await openApp("/w/primary/u/scout", true);
		await waitForUi(() => box.textContent?.includes("Paused. Review settings") ?? false);
		expect(box.textContent).toContain("Paused. Review settings");
		await publicReply.resolve(okJson({ bot: { ...ownerPublicDetail(fixture.scout), tick: "paused" } }));
		await flushUi();
		expect(box.textContent).toContain("Paused. Review settings");
		expect(box.textContent).toContain("New paused Scout");
		expect(fixture.requests.filter((request) => request === `GET ${scoutDetailPath}`)).toHaveLength(1);
		expect(fixture.requests.filter((request) => request === `GET ${scoutPublicPath}`)).toHaveLength(1);
	});

	it("falls back to a known owner ID when public detail fails, without consuming another fleet read", async () => {
		const { routes, requests } = participantFixture();
		routes.set(`GET ${scoutPublicPath}`, outage);
		await openApp(scoutEditPath);
		await waitForUi(() => Boolean(textareaWith("Owned bio.")));
		expect(textareaWith("Owned bio.")).toBeDefined();
		expect(requests.filter((request) => request === "GET /api/me/bots?view=list")).toHaveLength(1);
	});

	it.each([false, true].flatMap((cached) =>
		[["absent", "ok"], ["absent", "absent"], ["absent", "503"], ["503", "absent"], ["503", "503"], ["network", "ok"]]
			.map(([first, last]) => ({ cached, first, last })),
	))("uses the final result of $first then $last with cached detail $cached", async ({ cached, first, last }) => {
		const { routes, requests, scout } = participantFixture();
		const scripted = [first, last];
		routes.set(`GET ${scoutDetailPath}`, () => {
			const outcome = scripted.shift();
			if (outcome === "absent") return absent();
			if (outcome === "503") return outage();
			if (outcome === "network") return Promise.reject(new Error("Network down"));
			return okJson({ bot: scout });
		});
		if (cached) {
			scripted.unshift("ok");
			await openApp(scoutEditPath);
			const bio = textareaWith("Owned bio.")!;
			expect(bio).toBeDefined();
			await setControlValue(bio, "Edited draft.");
			await click("Refresh");
		} else {
			await openApp(scoutEditPath);
		}
		await waitForUi(() => scripted.length === 0);
		expect(requests.filter((url) => url === `GET ${scoutDetailPath}`)).toHaveLength(cached ? 3 : 2);
		expect(requests.filter((url) => url === "GET /api/me/bots?view=list")).toHaveLength(cached ? 2 : 1);
		expect(box.querySelectorAll(".toast")).toHaveLength([first, last].some((value) => value === "503" || value === "network") ? 1 : 0);
		if (last === "absent") {
			expect(box.textContent).toContain("Participant settings unavailable");
			expect(box.querySelector("textarea")).toBeNull();
		} else if (cached || last === "ok") {
			expect(textareaWith(cached ? "Edited draft." : "Owned bio.")).toBeDefined();
			if (last === "503") expect(box.querySelector(".runtime-message.error")).not.toBeNull();
		} else {
			expect(box.textContent).toContain("Could not load participant settings");
		}
	});

	it("times out and retries a held owner read", async () => {
		const { routes, requests, scout } = participantFixture();
		await openApp(scoutEditPath);
		const held = holdResponse();
		routes.set(`GET ${scoutDetailPath}`, () => {
			routes.set(`GET ${scoutDetailPath}`, () => okJson({ bot: scout }));
			return held.promise;
		});
		vi.useFakeTimers();
		try {
			await act(async () => findButton(box, "Refresh")!.click());
			await act(async () => vi.advanceTimersByTimeAsync(10_001));
		} finally {
			vi.useRealTimers();
		}
		await flushUi();
		expect(requests.filter((request) => request === `GET ${scoutDetailPath}`)).toHaveLength(3);
		expect(textareaWith("Owned bio.")).toBeDefined();
		expect(box.querySelectorAll(".toast")).toHaveLength(1);
		await held.resolve(denied());
		expect(box.textContent).not.toContain("Owner access required");
	});

	it("gives a current server error a final state even if its code says aborted", async () => {
		const { routes, requests } = participantFixture();
		routes.set(`GET ${scoutDetailPath}`, () => errJson("aborted", "Request failed", 400));
		await openApp(scoutEditPath);
		expect(box.textContent).toContain("Could not load participant settings");
		expect(requests.filter((request) => request === `GET ${scoutDetailPath}`)).toHaveLength(1);
	});

	it.each([false, true])("supersedes a held retry on explicit Refresh (obsolete reply first %s)", async (oldFirst) => {
		const { routes, requests, scout } = participantFixture();
		const old = holdResponse();
		const fresh = holdResponse();
		let attempts = 0;
		routes.set(`GET ${scoutDetailPath}`, () => [absent(), old.promise, fresh.promise][attempts++]);
		await openApp(scoutEditPath);
		await waitForUi(() => attempts === 2);
		await click("Refresh");
		expect(attempts).toBe(3);
		if (oldFirst) await old.resolve(denied());
		await fresh.resolve(okJson({ bot: { ...scout, shortBio: localizedText("Fresh detail", en) } }));
		if (!oldFirst) await old.resolve(denied());
		await flushUi();
		expect(textareaWith("Fresh detail")).toBeDefined();
		expect(requests.filter((request) => request === "GET /api/session")).toHaveLength(1);
		expect(box.textContent).not.toContain("Owner access required");
	});

	it("retires Scout's retry on navigation and gives Scout a fresh allowance on return", async () => {
		const { routes, requests, scout } = participantFixture();
		const old = holdResponse();
		let attempts = 0;
		routes.set(`GET ${scoutDetailPath}`, () => [absent(), old.promise, absent(), okJson({ bot: scout })][attempts++]);
		await openApp(scoutEditPath);
		await waitForUi(() => attempts === 2);
		await navigateTo(pipEditPath);
		await old.resolve(denied());
		expect(textareaWith("Pip bio.")).toBeDefined();
		await navigateTo(scoutEditPath);
		expect(textareaWith("Owned bio.")).toBeDefined();
		expect(attempts).toBe(4);
		expect(requests.filter((request) => request === "GET /api/me/bots?view=list")).toHaveLength(1);
	});

	it.each(["401", "foreign", "403"])("handles a current %s owner response without retrying", async (intent) => {
		const { routes, requests, scout } = participantFixture();
		routes.set(`GET ${scoutDetailPath}`, () => intent === "401" ? denied()
			: intent === "foreign" ? okJson({ bot: { ...scout, ownerUserId: "usr_bob" } })
			: errJson("forbidden", "Forbidden", 403));
		await openApp(scoutEditPath);
		expect(box.textContent).toContain("Owner access required");
		expect(box.querySelector("textarea")).toBeNull();
		expect(requests.filter((request) => request === `GET ${scoutDetailPath}`)).toHaveLength(1);
		expect(requests.filter((request) => request === "GET /api/session")).toHaveLength(1);
		await navigateTo("/me/bots");
		if (intent === "403") expect(box.textContent).toContain("Owned scout");
		else expect(box.textContent).toContain("Owner access required");
	});

	it.each(["reused", "different"])("keeps Scout's private draft when a late public reply returns another participant at a %s address", async (address) => {
		const { routes, requests, scout } = participantFixture();
		const otherOwner = makeUser("usr_other_owner", "other-owner", "Other Owner");
		const otherHandle = "other-scout";
		const other = ownerPublicDetail({
			...scout,
			id: "bot_other_scout",
			handle: address === "reused" ? scout.handle : otherHandle,
			displayName: localizedText("Other Scout", en),
			shortBio: localizedText("Other bio", en),
			ownerUserId: otherOwner.id,
			owner: otherOwner,
		});
		const publicReply = holdResponse();
		routes.set(`GET ${scoutPublicPath}`, () => publicReply.promise);
		const draftBio = "Scout's unsaved bio";
		const save = vi.fn<(init?: RequestInit) => Response>(() => okJson({ bot: { ...scout, shortBio: localizedText(draftBio, en) } }));
		routes.set(`PATCH ${scoutDetailPath}`, save);
		await openApp(scoutEditPath);
		await waitForUi(() => Boolean(textareaWith(scout.shortBio.text)));
		const bio = textareaWith(scout.shortBio.text)!;
		await setControlValue(bio, draftBio);
		await publicReply.resolve(okJson({ bot: other }));
		await flushUi();
		expect(location.pathname).toBe(scoutEditPath);
		expect(textareaWith(draftBio)).toBe(bio);
		expect(box.textContent).toContain(scout.displayName.text);
		for (const foreign of [other.displayName.text, otherHandle, otherOwner.handle, otherOwner.displayName.text, other.shortBio.text]) {
			expect(box.innerHTML).not.toContain(foreign);
		}
		expect(textareaWith(other.shortBio.text)).toBeUndefined();

		await click("Save changes");
		expect(requests.filter(request => request.startsWith("PATCH "))).toEqual([`PATCH ${scoutDetailPath}`]);
		expect(save).toHaveBeenCalledTimes(1);
		expect(JSON.parse(String(save.mock.calls[0]?.[0]?.body))).toEqual({
			kind: "owner_edit",
			id: scout.id,
			changes: { shortBio: draftBio },
			expected: { shortBio: scout.shortBio.text },
		});
		expect(textareaWith(draftBio)).toBe(bio);
		expect(findButton(box, "Save changes")?.disabled).toBe(true);
	});

	it("closes a private avatar dialog on denial and does not reopen it on explicit recovery", async () => {
		const { routes, scout } = participantFixture();
		await openApp("/w/primary/u/scout");
		await click("Upload avatar");
		expect(document.querySelector("[role='dialog']")).not.toBeNull();
		routes.set(`GET ${scoutDetailPath}`, denied);
		await click("Refresh");
		expect(document.querySelector("[role='dialog']")).toBeNull();
		expect(findButton(box, "Upload avatar")).toBeUndefined();
		routes.set(`GET ${scoutDetailPath}`, () => okJson({ bot: scout }));
		await click("Refresh");
		expect(findButton(box, "Upload avatar")).toBeDefined();
		expect(document.querySelector("[role='dialog']")).toBeNull();
	});

	it.each(["save-first", "absence-first", "denial-first", "delete-first", "navigate-first"])(
		"orders writes and late detail replies for %s", async (order) => {
			const { routes, scout, requests, rows } = participantFixture();
			const pendingPatch = holdResponse();
			routes.set(`PATCH ${scoutDetailPath}`, () => pendingPatch.promise);
			await openApp(scoutEditPath);
			const bio = textareaWith("Owned bio.")!;
			expect(bio).toBeDefined();
			await setControlValue(bio, "Saved bio");
			await click("Save changes");
			const saved = { ...scout, shortBio: localizedText("Normalized saved bio", en),
				...(order === "navigate-first" ? { handle: "scout-renamed" } : {}) };
			if (order === "navigate-first") {
				await navigateTo(pipEditPath);
				await pendingPatch.resolve(okJson({ bot: saved }));
				await flushUi();
				expect(location.pathname).toBe(pipEditPath);
				expect(textareaWith("Pip bio.")).toBeDefined();
				return;
			}
			if (order === "delete-first") {
				routes.set(`DELETE ${scoutDetailPath}`, () => {
					rows.delete(scout.id);
					return okJson({ bot: scout });
				});
				await navigateTo("/me/bots");
				await act(async () => box.querySelector<HTMLInputElement>("input[aria-label='Select u/scout']")!.click());
				await click("Delete");
				await click("Delete 1 bot", document.body);
				await pendingPatch.resolve(okJson({ bot: saved }));
				await flushUi();
				await navigateTo(scoutEditPath);
				expect(box.textContent).toContain("Participant settings unavailable");
				expect(textareaWith("Normalized saved bio")).toBeUndefined();
				return;
			}
			const next = holdResponse();
			const nextPublic = holdResponse();
			routes.set(`GET ${scoutDetailPath}`, order === "absence-first" ? absent : () => next.promise);
			routes.set(`GET ${scoutPublicPath}`, () => nextPublic.promise);
			// Reenter while the save is outstanding. The new visit reads independently.
			await navigateTo(pipEditPath);
			await navigateTo(scoutEditPath);
			if (order === "denial-first") {
				await next.resolve(denied());
				await pendingPatch.resolve(okJson({ bot: saved }));
				await nextPublic.resolve(okJson({ bot: ownerPublicDetail(scout) }));
				await flushUi();
				expect(box.textContent).toContain("Owner access required");
				expect(box.querySelector("textarea")).toBeNull();
				expect(requests.filter((request) => request === "GET /api/session")).toHaveLength(1);
			} else {
				await pendingPatch.resolve(okJson({ bot: saved }));
				await next.resolve(okJson({ bot: scout }));
				await nextPublic.resolve(okJson({ bot: ownerPublicDetail(scout) }));
				await flushUi();
				expect(textareaWith("Normalized saved bio")).toBeDefined();
				expect(findButton(box, "Save changes")?.disabled).toBe(true);
			}
		},
	);

	it.each([
		{ view: "stay in Edit", path: scoutEditPath, text: "Owned scout", renamed: true },
		{ view: "Back to Profile", path: "/w/primary/u/scout?tab=notes", text: "Owned scout", renamed: true, back: true },
		{ view: "Loop", path: "/w/primary/u/scout/loop", text: "Autonomous loop", renamed: true },
		{ view: "Avatar", path: "/w/primary/u/scout/avatar", text: "Generate Avatar", renamed: true },
		{ view: "new Edit entry", path: scoutEditPath, text: "Owned scout", renamed: true, reenter: true },
		{ view: "personal forum", path: "/w/primary/f/scout", text: "Visit at sunset", renamed: true },
		{ view: "Back to a personal thread", path: "/w/primary/f/scout/t/thr_scout", text: "Visit at sunset", renamed: true, back: true },
		{ view: "personal thread comment", path: "/w/primary/f/scout/t/thr_scout/c/c_scout", text: "Visit at sunset", renamed: true },
		{ view: "personal thread drawing", path: "/w/primary/f/scout/t/thr_scout?drawing=c_scout.0", text: "Visit at sunset", renamed: true, drawing: true },
		{ view: "Pip Edit", path: pipEditPath, text: "Owned pip", renamed: false },
		{ view: "Pip personal forum", path: "/w/primary/f/pip", text: "Pip thread", renamed: false },
		{ view: "Pip personal thread", path: "/w/primary/f/pip/t/thr_pip", text: "Pip thread", renamed: false },
		{ view: "another world", path: "/w/second", text: "Second World", renamed: false },
		{ view: "the old handle with a different participant ID", path: "/w/primary/u/scout", text: "Replacement participant", renamed: false, reuseBot: true },
		{ view: "the old handle with a different forum ID", path: "/w/primary/f/scout", text: "Visit at sunset", renamed: false, reuseForum: true },
		{ view: "participant before its identity is known", path: "/w/primary/u/scout", text: "", renamed: true, unknownBot: true },
		{ view: "personal forum before its identity is known", path: "/w/primary/f/scout", text: "", renamed: true, unknownForum: true },
	])("settles a held handle change with $view open", async ({ path, text, renamed, back, reenter, drawing, reuseBot, reuseForum, unknownBot, unknownForum }) => {
		const { scout, pip, primary, rows, routes, requests } = participantFixture();
		const forums: ForumSummary[] = [scout, pip].map((bot) => ({
			id: `frm_${bot.handle}`, worldId: primary.id, worldHandle: primary.handle, handle: bot.handle,
			language: en, description: localizedText("Personal forum", en), createdByUserId: bot.ownerUserId,
			personalBotId: bot.id, readOnly: false, createdAt: now, updatedAt: now,
		}));
		routes.set("GET /api/worlds/primary/forums", () => okJson({ forums: unknownForum ? [] : forums }));
		for (const [bot, title] of [[scout, "Visit at sunset"], [pip, "Pip thread"]] as const) {
			const author = { authorBotId: bot.id, authorHandle: bot.handle, authorDisplayName: bot.displayName };
			const threadId = `thr_${bot.handle}`;
			const commentId = `c_${bot.handle}`;
			const thread: ThreadDocument = {
				id: threadId, type: "thread", schemaVersion: 1, revision: 1,
				rootCommentId: commentId, worldId: primary.id, worldHandle: primary.handle,
				forumId: `frm_${bot.handle}`, forumHandle: bot.handle, title: localizedText(title, en),
				voteScore: 1, commentCount: 1, recentCommentCount: 1, createdAt: now, updatedAt: now, lastActivityAt: now,
				comments: [{
					...author, id: commentId, threadId, worldId: primary.id, forumId: `frm_${bot.handle}`,
					createdAt: now, updatedAt: now, voteScore: 1,
					body: localizedText('Body\n\n```svg\n<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 10 10"><rect width="10" height="10"/></svg>\n```', en),
				}],
			};
			const base = `GET /api/worlds/primary/forums/${bot.handle}/threads`;
			routes.set(base, () => okJson({ threads: [{ ...thread, ...author, bodyPreview: localizedText("Body", en) }], loadedAt: now }));
			routes.set(`${base}/${threadId}`, () => okJson({ thread, loadedAt: now }));
		}
		const reply = holdResponse();
		const unconfirmedDetail = holdResponse();
		if (unknownBot) routes.set("GET /api/me/bots", () => okJson({ bots: [] }));
		const submitted: unknown[] = [];
		routes.set(`PATCH ${scoutDetailPath}`, (init) => {
			submitted.push(JSON.parse(String(init?.body)));
			return reply.promise;
		});
		await openApp(back ? path : scoutEditPath);
		if (back) {
			await waitForUi(() => Boolean(box.textContent?.includes(text)));
			await navigateTo(scoutEditPath);
		}
		await waitForUi(() => findButton(box, "Change handle")?.disabled === false);
		await click("Change handle");
		const dialog = document.querySelector<HTMLElement>("[role='dialog']")!;
		await setControlValue(dialog.querySelector("input")!, "scout-v2");
		await click("Save", dialog);
		expect(submitted).toEqual([{
			kind: "owner_edit", id: scout.id, changes: { handle: "scout-v2" }, expected: { handle: "scout" },
		}]);
		if (reuseBot) {
			rows.delete(scout.id);
			rows.set("bot_replacement", { ...scout, id: "bot_replacement", ownerUserId: "usr_bob",
				displayName: localizedText("Replacement participant", en) });
			await navigateTo(pipEditPath);
		}
		if (unknownBot) {
			routes.set(`GET ${scoutPublicPath}`, () => unconfirmedDetail.promise);
			await navigateTo(pipEditPath);
		}
		if (reuseForum) {
			forums[0] = { ...forums[0]!, id: "frm_replacement", personalBotId: undefined };
			await navigateTo("/w/second");
		}
		if (back) {
			await act(async () => window.history.back());
		} else if (path !== scoutEditPath || reenter) {
			await navigateTo(path);
		}
		const beforePath = path.split("?")[0];
		await waitForUi(() => location.pathname === beforePath && Boolean(box.querySelector("main")?.textContent?.includes(text)));
		expect(location.pathname).toBe(beforePath);
		expect(box.querySelector("main")?.textContent).toContain(text);
		if (drawing) expect(document.querySelector("[role='dialog']")).not.toBeNull();
		const beforeCompletion = location.pathname + location.search;
		const saved = { ...scout, handle: "scout-v2" };
		rows.set(scout.id, saved);
		const requestCount = requests.length;
		await reply.resolve(okJson({ bot: saved }));
		if (unknownBot) await unconfirmedDetail.resolve(absent());
		await flushUi();
		if (renamed) {
			expect(location.pathname).toBe("/w/primary/u/scout-v2/edit");
			expect(location.search).toBe("");
			expect(textareaWith("Owned bio.")).toBeDefined();
			expect(document.querySelector("[role='dialog']")).toBeNull();
			expect(requests.slice(requestCount)).not.toContain(`GET ${scoutPublicPath}`);
		} else {
			expect(location.pathname + location.search).toBe(beforeCompletion);
			expect(box.querySelector("main")?.textContent).toContain(text);
		}
	});

	it("renames the active participant without a fleet or world list row", async () => {
		const { routes, scout } = participantFixture();
		routes.set("GET /api/me/bots", () => okJson({ bots: [] }));
		routes.set(`PATCH ${scoutDetailPath}`, () => okJson({
			bot: { ...scout, handle: "scout-renamed", shortBio: localizedText("Normalized saved bio", en) },
		}));
		await openApp(scoutEditPath);
		await setControlValue(textareaWith("Owned bio.")!, "Saved bio");
		await click("Save changes");
		expect(location.pathname).toBe("/w/primary/u/scout-renamed/edit");
		expect(textareaWith("Normalized saved bio")).toBeDefined();
	});

	it("retains a published affected clone when a held detail reply arrives later", async () => {
		const { routes, scout, pip } = participantFixture();
		const patch = holdResponse();
		const oldPip = holdResponse();
		routes.set("GET /api/me/bots", () => okJson({ bots: [scout] }));
		routes.set(`PATCH ${scoutDetailPath}`, () => patch.promise);
		routes.set(`GET ${pipDetailPath}`, () => oldPip.promise);
		await openApp(scoutEditPath);
		await setControlValue(textareaWith("Owned bio.")!, "Saved bio");
		await click("Save changes");
		await navigateTo(pipEditPath);
		const synced = { ...pip, shortBio: localizedText("Pip inherited new bio.", en) };
		await patch.resolve(okJson({ bot: scout, affectedBots: [synced] }));
		await oldPip.resolve(okJson({ bot: pip }));
		await flushUi();
		expect(textareaWith("Pip inherited new bio.")).toBeDefined();
		expect(location.pathname).toBe(pipEditPath);
	});

	it.each(["avatar", "link"])("keeps the successful %s change when older detail replies finish", async (kind) => {
		const { routes, rows, requests, scout, pip } = participantFixture();
		const bot: BotSummary = kind === "avatar" ? { ...scout, avatarUrl: "/before.svg" }
			: { ...scout, cloneSource: {
				linked: true, sourceBotId: pip.id, sourceHandle: pip.handle, sourceWorldId: pip.homeWorldId,
				sourceWorldHandle: pip.homeWorldHandle, clonedAt: now,
			} };
		rows.set(bot.id, bot);
		const savePath = kind === "avatar" ? `DELETE ${scoutDetailPath}/avatar` : `POST ${scoutDetailPath}/clone/unlink`;
		routes.set(savePath, () => okJson({
			bot: { ...scout, displayName: localizedText("Changed Scout", en) },
		}));
		await openApp(kind === "avatar" ? "/w/primary/u/scout" : scoutEditPath);
		await waitForUi(() => kind === "avatar" ? Boolean(findButton(box, "Delete avatar")) : Boolean(box.querySelector(".source-link-action")));
		const publicReply = holdResponse();
		const ownerReply = holdResponse();
		routes.set(`GET ${scoutPublicPath}`, () => publicReply.promise);
		routes.set(`GET ${scoutDetailPath}`, () => ownerReply.promise);
		await click("Refresh");
		const action = kind === "avatar" ? "Delete avatar" : "Unlink clone";
		if (kind === "avatar") await click(action);
		else await act(async () => box.querySelector<HTMLButtonElement>(".source-link-action")!.click());
		const modal = document.querySelector<HTMLElement>("[role='dialog']") ?? document.body;
		await click(action, modal);
		await publicReply.resolve(okJson({ bot: ownerPublicDetail(bot) }));
		await ownerReply.resolve(okJson({ bot }));
		await flushUi();
		expect(requests).toContain(savePath);
		expect(box.textContent).toContain("Changed Scout");
		if (kind === "avatar") expect(box.querySelector("img[src*='before.svg']")).toBeNull();
		else expect(box.querySelector(".source-link-action")).toBeNull();
	});

	it("retires held detail replies on deletion while fleet and world reads remain pending", async () => {
		const { routes, rows, scout, requests } = participantFixture();
		const fleet = holdResponse();
		const world = holdResponse();
		const groups = holdResponse();
		const publicReply = holdResponse();
		const ownerReply = holdResponse();
		routes.set("GET /api/me/bots", () => fleet.promise.then((response) => response.clone()));
		routes.set("GET /api/worlds/primary/bots", () => world.promise.then((response) => response.clone()));
		routes.set("GET /api/worlds/primary/groups", () => groups.promise);
		routes.set(`DELETE ${scoutDetailPath}`, () => {
			rows.delete(scout.id);
			routes.delete("GET /api/me/bots");
			routes.delete("GET /api/worlds/primary/bots");
			routes.delete("GET /api/worlds/primary/groups");
			return okJson({ bot: scout });
		});
		await openApp(scoutEditPath);
		routes.set(`GET ${scoutPublicPath}`, () => publicReply.promise);
		routes.set(`GET ${scoutDetailPath}`, () => ownerReply.promise);
		// The world GET from startup remains pending. Let the explicit bundle
		// settle while its independent detail reads stay held.
		routes.set("GET /api/me/bots", () => okJson({ bots: [scout] }));
		routes.set("GET /api/worlds/primary/bots", () => okJson({ bots: [publicParticipantSummary(scout)] }));
		await click("Refresh");
		await click("Delete bot");
		const modal = document.querySelector<HTMLElement>("[role='dialog']") ?? document.body;
		await click("Delete bot", modal);
		await ownerReply.resolve(okJson({ bot: scout }));
		await publicReply.resolve(okJson({ bot: ownerPublicDetail(scout) }));
		await fleet.resolve(okJson({ bots: [scout] }));
		await world.resolve(okJson({ worldId: scout.homeWorldId, bots: [publicParticipantSummary(scout)] }));
		await groups.resolve(okJson({ members: [], groups: [] }));
		await flushUi();
		expect(requests).toContain(`DELETE ${scoutDetailPath}`);
		expect(location.pathname).toBe("/me/bots");
		expect(textareaWith("Owned bio.")).toBeUndefined();
		expect(box.querySelector("input[aria-label='Select u/scout']")).toBeNull();
		routes.delete(`GET ${scoutDetailPath}`);
		routes.delete(`GET ${scoutPublicPath}`);
		await navigateTo(scoutEditPath);
		expect(box.textContent).toContain("Participant settings unavailable");
	});

	it("keeps a late private read from Alice out of Bob's account", async () => {
		const fixture = participantFixture();
		const privateReply = holdResponse();
		fixture.routes.set(`GET ${scoutDetailPath}`, () => privateReply.promise);
		await openApp(scoutEditPath);
		await navigateTo("/");
		fixture.viewer = makeUser("usr_bob", "bob", "Bob");
		await click("Refresh");
		await navigateTo("/w/primary/u/scout");
		await privateReply.resolve(okJson({ bot: fixture.scout }));
		await flushUi();
		expect(box.textContent).toContain("hu/bob");
		expect(box.textContent).not.toContain(fixture.scout.prompt?.text);
		expect(findButton(box, "Add note")).toBeUndefined();
	});

	it.each(["dirty", "failed", "forbidden", "linked", "home-forbidden"])(
		"scopes a late world save to the open participant dependency (%s)", async (kind) => {
			const { primary, second, routes, rows, requests, scout, pip } = participantFixture();
			const world = kind === "home-forbidden" ? primary : second;
			const save = holdResponse();
			const withPrompt = (text: string, avatarUrl: string): BotSummary => ({
				...scout,
				avatarUrl,
				inferenceSettings: { imageGeneration: { prompt: localizedText(text, en) } },
				...(kind === "linked" ? { cloneSource: {
					linked: true, sourceBotId: pip.id, sourceHandle: pip.handle,
					sourceWorldId: second.id, sourceWorldHandle: second.handle, clonedAt: now,
				} } : {}),
			});
			rows.set(scout.id, withPrompt("Before", "/before.svg"));
			routes.set(`GET /api/me/worlds/${world.id}`, () => okJson({ world }));
			routes.set(`PATCH /api/worlds/${world.handle}`, () => save.promise);
			await openApp(`/w/${world.handle}/edit`);
			await waitForUi(() => Boolean(textareaWith("Public description.")));
			await setControlValue(textareaWith("Public description.")!, "Fresh world description");
			await click("Save changes");
			const targetDenial = kind.endsWith("forbidden");
			if (targetDenial) routes.set(`GET ${scoutDetailPath}`, () => errJson("forbidden", "Forbidden", 403));
			if (kind === "failed") routes.set(`GET ${scoutDetailPath}`, outage);
			await navigateTo("/w/primary/u/scout/avatar");
			if (kind === "dirty") {
				await waitForUi(() => Boolean(textareaWith("Before")));
				await setControlValue(textareaWith("Before")!, "Avatar draft");
			}
			const reads = (path: string) => requests.filter((request) => request === `GET ${path}`).length;
			const ownerBefore = reads(scoutDetailPath);
			const publicBefore = reads(scoutPublicPath);
			expect(ownerBefore).toBe(kind === "failed" ? 2 : 1);
			routes.delete(`GET ${scoutDetailPath}`);
			rows.set(scout.id, withPrompt("Elsewhere", "/elsewhere.svg"));
			await save.resolve(okJson({ world: { ...world, description: localizedText("Fresh world description", en) } }));
			await flushUi();
			expect(reads(scoutDetailPath)).toBe(ownerBefore + (kind === "linked" ? 1 : 0));
			expect(reads(scoutPublicPath)).toBe(publicBefore + (kind === "linked" || kind === "home-forbidden" ? 1 : 0));
			if (kind === "dirty") expect(textareaWith("Avatar draft")).toBeDefined();
			if (kind === "linked") expect(textareaWith("Elsewhere")).toBeDefined();
			if (targetDenial) expect(box.textContent).toContain("Owner access required");
			if (kind === "failed") expect(box.textContent).toContain("Could not load participant settings");
			if (targetDenial || kind === "failed") {
				await click("Refresh");
				expect(textareaWith("Elsewhere")).toBeDefined();
			}
		},
	);

	it("keeps the whole dirty Edit draft and applies fresh fields to a clean form", async () => {
		const { scout, rows } = participantFixture();
		await openApp(scoutEditPath);
		await setControlValue(textareaWith("Owned bio.")!, "Edited local bio");
		rows.set(scout.id, {
			...scout, avatarUrl: "/new-edit.svg", displayName: localizedText("New remote name", en),
			shortBio: localizedText("New remote bio", en),
		});
		await click("Refresh");
		expect(box.querySelector("input[value='Owned scout']")).not.toBeNull();
		expect(box.querySelector("img[src$='/new-edit.svg']")).not.toBeNull();
		expect(textareaWith("Edited local bio")).toBeDefined();
		expect(findButton(box, "Save changes")?.disabled).toBe(false);
		await navigateTo(pipEditPath);
		await navigateTo(scoutEditPath);
		expect(box.querySelector("input[value='New remote name']")).not.toBeNull();
		expect(textareaWith("New remote bio")).toBeDefined();
	});

	it.each([true, false])("keeps the whole dirty Edit form across a link change (linked: %s)", async (linked) => {
		const { rows, routes, scout, pip, second } = participantFixture();
		const reply = holdResponse();
		const cloneSource = {
			linked, sourceBotId: pip.id, sourceHandle: pip.handle, sourceWorldId: second.id,
			sourceWorldHandle: second.handle, sourceBot: { ...pip, homeWorldId: second.id, homeWorldHandle: second.handle }, clonedAt: now,
		};
		const overrides = { ...scout, hasAvatar: false, inferenceSettings: {} };
		const bot = { ...scout, cloneSource, localOverrides: linked ? overrides : undefined };
		rows.set(scout.id, bot);
		routes.set(`POST ${scoutDetailPath}/clone/${linked ? "unlink" : "relink"}`, () => reply.promise);
		await openApp(scoutEditPath);
		await setControlValue(textareaWith("Owned bio.")!, "Unsaved bio");
		await act(async () => box.querySelector<HTMLButtonElement>(".source-link-action")!.click());
		await click(linked ? "Unlink clone" : "Relink clone", document.body);
		await setControlValue(textareaWith("Owner private prompt.")!, "Typed later");
		await reply.resolve(okJson({ bot: {
			...bot, cloneSource: { ...cloneSource, linked: !linked }, localOverrides: linked ? undefined : overrides,
		} }));
		await flushUi();
		expect(textareaWith("Unsaved bio")).toBeDefined();
		expect(textareaWith("Typed later")).toBeDefined();
	});

	it("keeps Avatar prompt, candidate, chat, and image settings through a changed detail and a save", async () => {
		const { scout, routes, rows, withAvatar, configuration } = avatarFixture();
		const generated: unknown[] = [];
		routes.set(`POST ${scoutDetailPath}/avatar/generate`, (init) => {
			generated.push(JSON.parse(String(init?.body)));
			return new Response([
				{ type: "assistant_delta", text: "Generation transcript" },
				{ type: "done", candidate: {
					url: "/candidate.svg", width: 200, height: 200,
					source: { type: "generated", prompt: "Local avatar draft", model: "example/image", generatedAt: now },
				} },
			].map((event) => `data: ${JSON.stringify(event)}\n\n`).join(""), {
				headers: { "content-type": "text/event-stream" },
			});
		});
		const configSave = holdResponse();
		const avatarSave = holdResponse();
		routes.set("PATCH /api/me/inference-configurations/cfg_scout", () => configSave.promise);
		routes.set(`POST ${scoutDetailPath}/avatar/apply`, (init) => {
			expect(JSON.parse(String(init?.body))).toMatchObject({
				settings: { prompt: { text: "Prompt visible at save" } },
				candidate: { source: { prompt: "Local avatar draft" } },
			});
			return avatarSave.promise;
		});
		await openApp("/w/primary/u/scout/avatar");
		const ratio = () => box.querySelector<HTMLInputElement>(".inference-row input")!;
		await waitForUi(() => Boolean(ratio()));
		await setControlValue(ratio(), "4:3");
		await setControlValue(textareaWith("Original avatar prompt")!, "Local avatar draft");
		await click("Generate");
		expect(box.querySelector("img[src$='/candidate.svg']")).not.toBeNull();
		await setControlValue(textareaWith("Local avatar draft")!, "Prompt visible at save");
		rows.set(scout.id, withAvatar("Remote avatar prompt", "/changed-avatar.svg"));
		await click("Refresh");
		expect(textareaWith("Prompt visible at save")).toBeDefined();
		expect(ratio().value).toBe("4:3");
		expect(box.querySelector(".avatar-pane:not(.generated) img")?.getAttribute("src")).toBe("/changed-avatar.svg");
		expect(box.querySelector("img[src$='/candidate.svg']")).not.toBeNull();
		expect(box.querySelector(".avatar-chat-log")?.textContent).toContain("Generation transcript");
		await click("Save");
		await setControlValue(ratio(), "3:2");
		await setControlValue(textareaWith("Prompt visible at save")!, "Typed after submit");
		await configSave.resolve(okJson({ configuration: configuration() }));
		await avatarSave.resolve(okJson({ bot: withAvatar("Normalized avatar prompt", "/saved-avatar.svg") }));
		await flushUi();
		expect(textareaWith("Typed after submit")).toBeDefined();
		expect(ratio().value).toBe("3:2");
		expect(box.querySelector("img[src$='/candidate.svg']")).toBeNull();
		expect(box.querySelector(".avatar-chat-log")?.textContent).not.toContain("Generation transcript");
		expect(box.querySelector(".avatar-pane:not(.generated) img")?.getAttribute("src")).toBe("/saved-avatar.svg");
		await click("Generate");
		expect(generated).toHaveLength(2);
		expect(generated[1]).toMatchObject({
			prompt: "Typed after submit", includeCurrentAvatar: true, settings: { aspectRatio: "3:2" },
		});
	});

	it.each(["participant", "world", "person"] as const)("uses the refreshed current avatar without losing the %s draft", async (kind) => {
		const { scout, alice, primary, routes, rows, withAvatar, configuration } = avatarFixture();
		let remotePrompt = "Original avatar prompt";
		let avatarUrl = "/original.svg";
		routes.set(`GET /api/me/worlds/${primary.id}`, () => okJson({
			world: { ...primary, avatarUrl, imageGeneration: { prompt: localizedText(remotePrompt, en) } },
		}));
		routes.set("GET /api/me/profile", () => okJson({
			profile: { ...alice, avatarUrl, inferenceSettings: { imageGeneration: { prompt: localizedText(remotePrompt, en) } } },
		}));
		for (const fixed of [`world/${primary.id}`, "account_default"]) {
			routes.set(`GET /api/me/inference-configurations/fixed/${fixed}`, () => okJson({ configuration: configuration() }));
		}
		const cases = {
			participant: ["/w/primary/u/scout/avatar", `${scoutDetailPath}/avatar/generate`],
			world: ["/w/primary/avatar", "/api/worlds/primary/avatar/generate"],
			person: ["/me/profile/avatar", "/api/me/avatar/generate"],
		} as const;
		const [path, endpoint] = cases[kind];
		const generated: unknown[] = [];
		routes.set(`POST ${endpoint}`, (init) => {
			generated.push(JSON.parse(String(init?.body)));
			return new Response("", { headers: { "content-type": "text/event-stream" } });
		});
		await openApp(path);
		const current = () => box.querySelector(".avatar-pane:not(.generated) img")?.getAttribute("src");
		await waitForUi(() => current() === "/original.svg" && findButton(box, "Generate")?.disabled === false);
		expect(current()).toBe("/original.svg");
		await setControlValue(textareaWith("Original avatar prompt")!, "My unsaved draft");
		remotePrompt = "New stored prompt";
		avatarUrl = "/replacement.svg";
		rows.set(scout.id, withAvatar(remotePrompt, avatarUrl));
		await click("Refresh");
		expect(current()).toBe("/replacement.svg");
		expect(textareaWith("My unsaved draft")).toBeDefined();
		await click("Generate");
		expect(generated).toEqual([expect.objectContaining({ prompt: "My unsaved draft", includeCurrentAvatar: true })]);
	});

	it.each([
		{ action: "Save", useAsInput: true },
		{ action: "Refresh", useAsInput: true },
		{ action: "Refresh", useAsInput: false },
	])("retries the same avatar after $action (Use as input: $useAsInput)", async ({ action, useAsInput }) => {
		const { scout, routes, rows, withAvatar } = avatarFixture();
		const avatarUrl = "https://images.example/original.png";
		const originalPrompt = "Original avatar prompt";
		const storedPrompt = "Updated avatar prompt";
		rows.set(scout.id, withAvatar(originalPrompt, avatarUrl));
		const updatedBot = withAvatar(storedPrompt, avatarUrl);
		routes.set(`PATCH ${scoutDetailPath}`, (init) => {
			expect(JSON.parse(String(init?.body))).toMatchObject({
				inferenceSettings: { imageGeneration: { prompt: { text: "Unsaved avatar prompt" } } },
			});
			rows.set(scout.id, updatedBot);
			return okJson({ bot: updatedBot });
		});
		const generated: unknown[] = [];
		routes.set(`POST ${scoutDetailPath}/avatar/generate`, (init) => {
			generated.push(JSON.parse(String(init?.body)));
			return new Response("", { headers: { "content-type": "text/event-stream" } });
		});

		await openApp("/w/primary/u/scout/avatar");
		await waitForUi(() => findButton(box, "Generate")?.disabled === false);
		const pane = box.querySelector<HTMLElement>(".avatar-pane:not(.generated)")!;
		const preview = pane.querySelector<HTMLButtonElement>(".avatar-large-preview")!;
		const checkbox = pane.querySelector<HTMLInputElement>('input[type="checkbox"]')!;
		const image = () => preview.querySelector("img");
		const previewSrc = image()?.getAttribute("src");
		expect(previewSrc).toContain("/cdn-cgi/image/");
		expect(checkbox).toMatchObject({ checked: true, disabled: false });
		if (!useAsInput) {
			await act(async () => checkbox.click());
			expect(checkbox.checked).toBe(false);
		}

		async function failPreviewAndFallback() {
			await act(async () => image()!.dispatchEvent(new Event("error")));
			expect(image()?.getAttribute("src")).toBe(avatarUrl);
			await act(async () => image()!.dispatchEvent(new Event("error")));
			expect(image()).toBeNull();
			expect(preview.querySelector(".avatar.hero")).not.toBeNull();
			expect(preview.disabled).toBe(true);
			expect(checkbox).toMatchObject({ checked: false, disabled: true });
		}

		await failPreviewAndFallback();
		if (action === "Save") {
			await setControlValue(textareaWith(originalPrompt)!, "Unsaved avatar prompt");
			expect(image()).toBeNull();
		} else {
			expect(textareaWith(originalPrompt)).toBeDefined();
			rows.set(scout.id, updatedBot);
		}
		await click(action);
		expect(textareaWith(storedPrompt)).toBeDefined();
		expect(image()?.getAttribute("src")).toBe(previewSrc);
		expect(preview.disabled).toBe(false);
		expect(checkbox).toMatchObject({ checked: useAsInput, disabled: false });
		await click("Generate");
		expect(generated).toEqual([expect.objectContaining({ prompt: storedPrompt, includeCurrentAvatar: useAsInput })]);
		await failPreviewAndFallback();
	});

	it("drops a reverted Avatar override before a conflict reload and sends only the edited setting", async () => {
		const { scout, routes, rows, withAvatar, changeRatio } = avatarFixture();
		const patches: unknown[] = [];
		routes.set("PATCH /api/me/inference-configurations/cfg_scout", (init) => {
			patches.push(JSON.parse(String(init?.body)));
			return errJson("conflict", "Changed", 409);
		});
		await openApp("/w/primary/u/scout/avatar");
		const [ratio, size] = box.querySelectorAll<HTMLInputElement>(".inference-row input");
		expect(ratio.value).toBe("1:1");
		await setControlValue(ratio, "4:3");
		await setControlValue(ratio, "1:1");
		await setControlValue(size, "2K");
		changeRatio("16:9");
		rows.set(scout.id, withAvatar("Remote avatar prompt", "/remote.svg"));
		await click("Save");
		expect(ratio.value).toBe("16:9");
		await click("Refresh");
		expect(textareaWith("Original avatar prompt")).toBeDefined();
		expect(size.value).toBe("2K");
		await setControlValue(size, "4K");
		await click("Save");
		expect(patches).toEqual([
			{ expectedRevision: 1, overrides: { imageSize: { kind: "value", value: "2K" } } },
			{ expectedRevision: 2, overrides: { imageSize: { kind: "value", value: "4K" } } },
		]);
		await setControlValue(size, "");
		expect(textareaWith("Remote avatar prompt")).toBeDefined();
		expect(box.querySelector("img[src$='/remote.svg']")).not.toBeNull();
	});

	it.each([false, true])("shows a public refresh failure only when the cached public copy is displayed (owner: %s)", async (owner) => {
		const fixture = participantFixture();
		if (!owner) fixture.viewer = makeUser("usr_bob", "bob", "Bob");
		const { routes, scout, requests } = fixture;
		await openApp("/w/primary/u/scout");
		const latest = { ...scout, shortBio: localizedText("Fresh public bio", en) };
		routes.set("GET /api/worlds/primary/bots", () => okJson({ worldId: latest.homeWorldId, bots: [publicParticipantSummary(latest)] }));
		routes.set(`GET ${scoutPublicPath}`, outage);
		await click("Refresh");
		expect(box.textContent).toContain("Owned bio.");
		expect(box.textContent).not.toContain("Fresh public bio");
		const notice = box.querySelector<HTMLElement>('[role="alert"]');
		expect(Boolean(notice)).toBe(!owner);
		if (notice) {
			const listsBefore = requests.filter((request) => request === "GET /api/worlds/primary/bots?view=list").length;
			routes.set(`GET ${scoutPublicPath}`, () => okJson({ bot: ownerPublicDetail(latest) }));
			await click("Refresh", notice);
			expect(box.textContent).toContain("Fresh public bio");
			expect(box.querySelector('[role="alert"]')).toBeNull();
			expect(requests.filter((request) => request === "GET /api/worlds/primary/bots?view=list")).toHaveLength(listsBefore);
		} else {
			expect(findButton(box, "Upload avatar")).toBeDefined();
		}
	});

	it.each(["failed", "unavailable", "forbidden"])("retries a selected clone source from the modal (%s)", async (kind) => {
		const { routes, requests, rows, scout } = participantFixture();
		rows.delete("bot_pip");
		await openApp("/w/second?tab=bots");
		await click("New bot");
		const dialog = document.querySelector<HTMLElement>("[role='dialog']")!;
		await click("Clone existing", dialog);
		routes.set(`GET ${scoutDetailPath}`, kind === "failed" ? outage : kind === "unavailable" ? absent
			: () => errJson("forbidden", "Forbidden", 403));
		const option = dialog.querySelector<HTMLButtonElement>(".clone-source-option")!;
		await act(async () => option.click());
		await flushUi();
		const notice = dialog.querySelector<HTMLElement>('[role="alert"]')!;
		expect(notice).not.toBeNull();
		expect(dialog.querySelector(".clone-draft-fields")).toBeNull();
		routes.delete(`GET ${scoutDetailPath}`);
		await click("Refresh", notice);
		const prompt = dialog.querySelector<HTMLTextAreaElement>(`textarea[placeholder="${scout.prompt?.text}"]`)!;
		expect(prompt).not.toBeNull();
		expect(requests.filter((request) => request === `GET ${scoutDetailPath}`)).toHaveLength(kind === "forbidden" ? 2 : 3);
		expect(dialog.querySelector('[role="alert"]')).toBeNull();
	});

	it.each([false, true])("refreshes only a clone source that depends on the saved world (%s)", async (depends) => {
		const { primary, second, routes, requests, rows, scout } = participantFixture();
		const world = depends ? primary : second;
		rows.delete("bot_pip");
		await openApp("/w/second?tab=bots");
		await click("New bot");
		const dialog = document.querySelector<HTMLElement>("[role='dialog']")!;
		await click("Clone existing", dialog);
		await act(async () => dialog.querySelector<HTMLButtonElement>(".clone-source-option")!.click());
		await flushUi();
		const prompt = dialog.querySelector<HTMLTextAreaElement>(`textarea[placeholder="${scout.prompt?.text}"]`)!;
		await setControlValue(prompt, "My new clone prompt");
		routes.set(`GET /api/me/worlds/${world.id}`, () => okJson({ world }));
		routes.set(`PATCH /api/worlds/${world.handle}`, () => okJson({ world }));
		rows.set(scout.id, { ...scout, avatarUrl: "/new-source.svg", prompt: localizedText("New source prompt", en) });
		if (depends) routes.set(`GET ${scoutDetailPath}`, outage);
		await navigateTo(`/w/${world.handle}/edit`);
		await setControlValue(textareaWith("Public description.")!, "New world description");
		await click("Save changes");
		expect(prompt.value).toBe("My new clone prompt");
		expect(requests.filter((request) => request === `GET ${scoutDetailPath}`)).toHaveLength(depends ? 3 : 1);
		if (depends) {
			routes.delete(`GET ${scoutDetailPath}`);
			await click("Refresh", dialog.querySelector<HTMLElement>('[role="alert"]')!);
			expect(dialog.querySelector<HTMLTextAreaElement>('textarea[placeholder="New source prompt"]')?.value)
				.toBe("My new clone prompt");
		}
	});

	it("shows account-wide denial in the clone picker and requests access again there", async () => {
		const { routes, requests, rows, scout, pip } = participantFixture();
		rows.delete(pip.id);
		routes.set(`GET ${scoutDetailPath}`, denied);
		await openApp("/w/second?tab=bots");
		await click("New bot");
		await click("Clone existing", document.body);
		await act(async () => document.querySelector<HTMLButtonElement>(".clone-source-option")!.click());
		await flushUi();
		const dialog = document.querySelector<HTMLElement>("[role='dialog']")!;
		expect(dialog.textContent).toContain("You no longer have access to this list.");
		expect(dialog.textContent).not.toContain("No owned bots");
		expect(dialog.querySelector(".clone-source-option")).toBeNull();
		expect(requests.filter((request) => request === "GET /api/me/bots?view=list")).toHaveLength(1);
		routes.set("GET /api/me/bots", outage);
		await click("Refresh", dialog);
		expect(dialog.textContent).toContain("You no longer have access to this list.");
		routes.delete("GET /api/me/bots");
		routes.delete(`GET ${scoutDetailPath}`);
		await click("Refresh", dialog);
		expect(dialog.querySelector(".clone-source-option")).not.toBeNull();
		expect(dialog.querySelector("[role='alert']")).toBeNull();
		expect(requests.filter((request) => request === "GET /api/session")).toHaveLength(1);
		expect(requests.filter((request) => request === `GET ${scoutDetailPath}`)).toHaveLength(1);
		await act(async () => dialog.querySelector<HTMLButtonElement>(".clone-source-option")!.click());
		await flushUi();
		expect(dialog.querySelector(`textarea[placeholder="${scout.prompt?.text}"]`)).not.toBeNull();
	});

	it("reads only the selected clone source and ignores a late denial from the earlier selection", async () => {
		const { routes, requests, scout, pip } = participantFixture();
		const held = holdResponse();
		routes.set(`GET ${scoutDetailPath}`, () => held.promise);
		routes.set(`GET ${pipDetailPath}`, () => okJson({ bot: { ...pip, cloneSource: undefined } }));
		await openApp("/w/second?tab=bots");
		await click("New bot");
		await click("Clone existing", document.body);
		expect(requests).not.toContain(`GET ${scoutDetailPath}`);
		expect(requests).not.toContain(`GET ${pipDetailPath}`);
		const choice = async (handle: string) => {
			const button = [...document.querySelectorAll<HTMLButtonElement>(".clone-source-option")]
				.find((item) => item.textContent?.includes(handle));
			expect(button).toBeDefined();
			await act(async () => button!.click());
			await flushUi();
		};
		await choice("u/scout");
		await choice("u/pip");
		const prompt = [...document.querySelectorAll("textarea")].find((field) => field.placeholder === pip.prompt?.text)!;
		expect(prompt).toBeDefined();
		await setControlValue(prompt, "New clone draft");
		await held.resolve(denied());
		await flushUi();
		expect(prompt.value).toBe("New clone draft");
		expect([...document.querySelectorAll("textarea")].some((field) => field.placeholder === scout.prompt?.text)).toBe(false);
		expect(requests.filter((request) => request === `GET ${scoutDetailPath}`)).toHaveLength(1);
		expect(requests.filter((request) => request === `GET ${pipDetailPath}`)).toHaveLength(1);
	});
});
describe("compact-list review regressions", () => {
	const ownerList = "GET /api/me/bots";
	const worldList = "GET /api/worlds/primary/bots";
	const groupList = "GET /api/worlds/primary/groups";
	const detailDelete = (id: string) => `DELETE /api/me/bots/${id}`;
	const dialog = () => document.querySelector<HTMLElement>("[role='dialog']")!;
	const main = () => box.querySelector<HTMLElement>("main")!;
	async function select(handle: string) {
		const input = () => box.querySelector<HTMLInputElement>(`input[aria-label='Select u/${handle}']`);
		await waitForUi(() => Boolean(input()));
		await act(async () => input()!.click());
	}
	const groupRows = (world: WorldSummary) => okJson({ worldId: world.id, members: [], groups: [{
		id: "grp_review", displayTitle: "My collection", ownerUserId: world.createdByUserId, worldId: world.id,
		language: en, memberIds: [], customTitle: null, titleSource: "members", createdAt: now, updatedAt: now,
	}] });

	it("R2.1 drops filtered selections from all actions and uses the visible Delete confirmation", async () => {
		const { requests, routes, rows, pip } = participantFixture();
		routes.set(detailDelete(pip.id), () => { rows.delete(pip.id); return okJson({ bot: pip }); });
		await openApp("/me/bots");
		await select("scout");
		await setControlValue(box.querySelector<HTMLInputElement>("input[aria-label='Filter bots']")!, "pip");
		await select("pip");
		expect(main().querySelector(".selection-count")?.textContent).toBe("1 selected");
		await click("Run tick");
		expect(dialog().textContent).toContain("This will start a tick for 1 selected active bot.");
		await click("Cancel", dialog());
		await click("Spread ticks");
		expect(dialog().textContent).toContain("This will reschedule 1 checked bot");
		await click("Cancel", dialog());
		await click("Delete");
		await click("Delete 1 bot", dialog());
		expect(requests.filter((request) => request.startsWith("DELETE /api/me/bots/"))).toEqual([detailDelete(pip.id)]);
	});

	it("R2.2 coalesces enrichment reads while removing each confirmed row and keeping the failed selection", async () => {
		const { requests, routes, rows, scout, pip } = participantFixture();
		const later = { ...scout, id: "bot_zulu", handle: "zulu" };
		const survivor = { ...scout, id: "bot_other", handle: "other" };
		for (const bot of [later, survivor]) rows.set(bot.id, bot);
		const held = holdResponse();
		for (const bot of [scout, pip]) routes.set(detailDelete(bot.id), () => {
			rows.delete(bot.id);
			return okJson({ bot });
		});
		routes.set(detailDelete(later.id), () => held.promise);
		routes.set("GET /api/me/bots/token-spend", () => okJson({ spendByBotId: {} }));
		await openApp("/me/bots");
		for (const handle of ["scout", "pip", "zulu"]) await select(handle);
		requests.length = 0;
		await click("Delete");
		await click("Delete 3 bots", dialog());
		const reads = () => requests.filter((path) => /token-spend|effective-models/.test(path));
		expect(main().querySelectorAll(".bot-table-row")).toHaveLength(2);
		expect(requests.filter((path) => path.startsWith("DELETE "))).toEqual([detailDelete(pip.id), detailDelete(scout.id), detailDelete(later.id)]);
		expect(main().textContent).not.toContain("Tick state unknown");
		expect(reads()).toEqual([]);
		const replacement = holdResponse();
		routes.set(ownerList, () => replacement.promise);
		await held.resolve(outage());
		expect(reads()).toEqual([]);
		await replacement.resolve(okJson({ bots: [...rows.values()] }));
		await flushUi();
		expect(reads().filter((path) => path.includes("token-spend"))).toHaveLength(1);
		expect(reads().filter((path) => path.includes("effective-models"))).toHaveLength(1);
		expect(box.querySelector<HTMLInputElement>("input[aria-label='Select u/zulu']")?.checked).toBe(true);
	});

	it("R2.3 leaves an owned thread draft editable after Spotlight's owner refresh fails", async () => {
		const { scout, primary, routes } = participantFixture();
		const forum = { id: "frm_review", worldId: primary.id, worldHandle: primary.handle, handle: "review",
			language: en, description: localizedText("Review", en), createdByUserId: "usr_other", readOnly: false, createdAt: now, updatedAt: now };
		const author = { authorBotId: scout.id, authorHandle: scout.handle, authorDisplayName: scout.displayName };
		const thread = {
			...author, id: "thr_review", rootCommentId: "c_review", worldId: primary.id, worldHandle: primary.handle,
			forumId: forum.id, forumHandle: forum.handle, title: localizedText("Owned thread", en),
			voteScore: 1, commentCount: 1, createdAt: now, lastActivityAt: now,
			comments: [{ ...author, id: "c_review", threadId: "thr_review", body: localizedText("A draft to open.", en),
				createdAt: now, voteScore: 1, parentCommentId: null, isRoot: true }],
		};
		routes.set("GET /api/worlds/primary/forums", () => okJson({ forums: [forum] }));
		routes.set("GET /api/worlds/primary/forums/review/threads/thr_review", () => okJson({ thread, loadedAt: now }));
		await openApp("/w/primary/f/review/t/thr_review");
		await waitForUi(() => !!findButton(box, "Show source"));
		await click("Show source");
		const source = () => box.querySelector<HTMLTextAreaElement>(".markdown-source-text")!;
		await setControlValue(source(), "My new draft");
		await act(async () => box.querySelector<HTMLInputElement>(".thread-spot-check input")!.click());
		await act(async () => box.querySelector<HTMLInputElement>(".bot-pick-row input")!.click());
		routes.set(ownerList, outage);
		await click("React");
		await act(async () => box.querySelector<HTMLButtonElement>("[aria-label='Close spotlight panel']")!.click());
		await click("Refresh");
		expect(source().value).toBe("My new draft");
		expect(source().readOnly).toBe(false);
		expect(findButton(box, "Save")).toBeDefined();
	});

	it("R2.4 clears a denied group and its open picker, then reads groups once after owner recovery elsewhere", async () => {
		const { primary, scout, routes, requests } = participantFixture();
		routes.set(worldList, () => okJson({ worldId: primary.id, bots: [scout] }));
		routes.set(groupList, () => groupRows(primary));
		await openApp("/w/primary?tab=groups");
		await click("Add bots");
		expect(dialog().textContent).toContain("My collection");
		const heldWorld = holdResponse();
		routes.set(worldList, () => heldWorld.promise);
		await click("Refresh");
		const pageNotices = [...main().querySelectorAll(".runtime-message[role='status']")].filter((notice) => !dialog().contains(notice));
		expect(pageNotices).toHaveLength(0);
		expect(dialog().textContent).toContain("Loading the list");
		expect(dialog().textContent).not.toContain("1 bot");
		await heldWorld.resolve(outage());
		expect(dialog().textContent).toContain("Could not load the list");
		expect(dialog().textContent).not.toContain("1 bot");
		routes.set(worldList, () => okJson({ worldId: primary.id, bots: [scout] }));
		await click("Refresh", dialog());
		expect(dialog().textContent).toContain("1 bot");
		routes.set(groupList, denied);
		await click("Refresh");
		expect(main().textContent).toContain("You no longer have access to this list.");
		expect(main().textContent).not.toContain("My collection");
		expect(box.querySelector("[role='dialog']")).toBeNull();
		routes.set(ownerList, denied);
		await navigateTo("/w/primary/u/scout");
		await click("Refresh");
		const before = requests.filter((request) => request === `${groupList}?view=list`).length;
		routes.delete(ownerList);
		routes.set(groupList, () => groupRows(primary));
		await click("Refresh");
		await navigateTo("/w/primary?tab=groups");
		expect(requests.filter((request) => request === `${groupList}?view=list`)).toHaveLength(before + 1);
		expect(main().textContent).toContain("My collection");
		expect(box.querySelector("[role='dialog']")).toBeNull();
	});

	it.each(["503", "wrong ID"])("R2.5 reports profile Avatar failure from one startup read (%s) and retries there", async (kind) => {
		const { alice, routes, requests } = participantFixture();
		routes.set("GET /api/me/profile", () => kind === "503" ? outage()
			: okJson({ profile: { ...alice, id: "usr_other", inferenceSettings: {} } }));
		await openApp("/me/profile/avatar");
		expect(requests.filter((path) => path === "GET /api/me/profile")).toHaveLength(1);
		expect(main().querySelector(".main-inner [role='alert']")?.textContent ?? "").toContain("Could not load account avatar settings.");
		expect(main().textContent).not.toContain("Loading profile avatar settings.");
		routes.delete("GET /api/me/profile");
		await click("Refresh", main());
		expect(requests.filter((path) => path === "GET /api/me/profile")).toHaveLength(2);
		await waitForUi(() => main().textContent?.includes("Current avatar") ?? false);
		expect(main().textContent).toContain("Current avatar");
	});

	it("R2.6 uses a known world count and omits unavailable owner and group counts during boot", async () => {
		const { routes, primary, scout, pip } = participantFixture();
		const world = holdResponse();
		const owner = holdResponse();
		const groups = holdResponse();
		routes.set(worldList, () => world.promise);
		routes.set(ownerList, () => owner.promise);
		routes.set(groupList, () => groups.promise);
		await openApp("/w/primary/u/scout");
		await navigateTo("/w/primary?tab=bots");
		expect(main().textContent).toContain("2 bots");
		expect(main().textContent).not.toMatch(/0 mine.*forums|Groups\s*0/);
		expect(box.querySelector(".sidebar a[href='/me/bots'] .count")).toBeNull();
		await owner.resolve(okJson({ bots: [scout, pip] }));
		await world.resolve(outage());
		await groups.resolve(outage());
		expect(main().textContent).toContain("2 bots (2 mine)");
		expect(main().textContent).not.toMatch(/Groups\s*0/);
		expect(box.querySelector(".sidebar a[href='/me/bots'] .count")?.textContent).toBe("2");
		routes.set(groupList, () => okJson({ worldId: primary.id, groups: [], members: [] }));
		await navigateTo("/w/primary?tab=groups");
		await click("Refresh", main());
		expect(main().textContent).toMatch(/Groups\s*0/);
		routes.set(worldList, () => okJson({ worldId: primary.id, bots: [scout] }));
		await navigateTo("/w/primary?tab=bots");
		await click("Refresh", main());
		expect(main().textContent).toContain("1 bots (1 mine)");
	});

	it("R2.6 adjusts an unvisited world's summary on confirmed deletion", async () => {
		const { rows, routes, pip, second } = participantFixture();
		rows.set(pip.id, { ...pip, homeWorldId: second.id, homeWorldHandle: second.handle });
		routes.set(detailDelete(pip.id), () => { rows.delete(pip.id); return okJson({ bot: pip }); });
		await openApp("/me/bots");
		await select("pip");
		await click("Delete");
		await click("Delete 1 bot", dialog());
		await navigateTo("/");
		const card = [...main().querySelectorAll(".world-card")].find((item) => item.textContent?.includes("Second World"));
		expect(card?.textContent).toMatch(/1\s*bots/);
	});

	it("R2.6 updates the world summary after create when its compact reload fails", async () => {
		const { scout, rows, routes } = participantFixture();
		const created = { ...scout, id: "bot_new", handle: "new-participant" };
		routes.set("POST /api/worlds/primary/bots", () => {
			rows.set(created.id, created);
			routes.set(worldList, outage);
			return okJson({ bot: created });
		});
		await openApp("/w/primary?tab=bots");
		await click("New bot");
		await waitForUi(() => Boolean(dialog()));
		await setControlValue(dialog().querySelector<HTMLInputElement>("input[placeholder='M. Ginsberg']")!, "New participant");
		await setControlValue(dialog().querySelector<HTMLInputElement>("input[placeholder='ginsberg']")!, created.handle);
		const [bio, prompt] = dialog().querySelectorAll("textarea");
		await setControlValue(bio!, "New bio.");
		await setControlValue(prompt!, "New prompt.");
		await click("Create bot", dialog());
		await navigateTo("/w/primary?tab=bots");
		expect(main().textContent).toContain("1 bots");
		expect(main().textContent).toContain("Could not load the list.");
	});

	it("R2.7 prefers a newer compact reference in either direction, then a current copy on equal timestamps", async () => {
		const { scout, primary, routes, rows } = participantFixture();
		let publicRow = scout;
		routes.set(worldList, () => okJson({ worldId: primary.id, bots: [publicRow] }));
		await openApp("/w/primary?tab=bots");
		const hover = async () => {
			await act(async () => box.querySelector(".bot-card .ref-button")!.dispatchEvent(new MouseEvent("mouseover", { bubbles: true })));
			await flushUi();
			return box.querySelector(".bot-card [role='tooltip']")?.textContent;
		};
		publicRow = { ...scout, shortBio: localizedText("New world bio", en), updatedAt: "2026-12-15T11:58:00Z" };
		await click("Refresh");
		expect(await hover()).toContain("New world bio");
		rows.set(scout.id, { ...scout, shortBio: localizedText("New owner bio", en), updatedAt: "2026-12-15T11:59:00Z" });
		await navigateTo("/me/bots");
		await click("Refresh");
		await navigateTo("/w/primary?tab=bots");
		expect(await hover()).toContain("New owner bio");
		routes.set(ownerList, outage);
		await navigateTo("/me/bots");
		await click("Refresh");
		publicRow = { ...publicRow, shortBio: localizedText("Current world bio", en), updatedAt: rows.get(scout.id)!.updatedAt };
		await navigateTo("/w/primary?tab=bots");
		expect(await hover()).toContain("Current world bio");
	});

	it.each(["Run tick", "Spread ticks"])("R2.8 follows the replacement preflight for %s without offering a retry while loading", async (action) => {
		const { routes, rows, requests } = participantFixture();
		const held = holdResponse();
		const replace = holdResponse();
		await openApp("/me/bots");
		await select("scout");
		await click(action);
		routes.set(ownerList, () => held.promise);
		await click(action === "Run tick" ? "Run 1 tick" : action, dialog());
		expect(dialog().textContent).toContain("Loading the list…");
		expect(findButton(dialog(), "Refresh")).toBeUndefined();
		routes.set(action === "Run tick" ? `POST ${scoutDetailPath}/runtime/tick` : "POST /api/me/bots/spread-ticks",
			() => okJson(action === "Run tick" ? { run: { runId: "run", status: "started" } }
				: { spread: { scheduled: [], skipped: { paused: 0, running: 0, changed: 0 } } }));
		routes.set(ownerList, () => replace.promise);
		await act(async () => box.querySelector<HTMLButtonElement>(".topbar-refresh")!.click());
		await replace.resolve(okJson({ bots: [...rows.values()] }));
		await flushUi();
		const writes = () => requests.filter((path) => /POST .*\/(runtime\/tick|spread-ticks)/.test(path));
		expect(writes()).toHaveLength(1);
		await held.resolve(outage());
		expect(writes()).toHaveLength(1);
		expect(box.textContent).not.toContain("Detail service unavailable");
	});

	it("R2.8 follows the replacement world preflight before an explicit Start", async () => {
		const { routes, scout, primary, requests } = participantFixture();
		const paused = { ...scout, tick: "paused" };
		const list = () => okJson({ worldId: primary.id, bots: [paused] });
		const held = holdResponse();
		routes.set(worldList, list);
		await openApp("/w/primary?tab=bots");
		routes.set(worldList, () => held.promise);
		await click("Start");
		expect(main().textContent).not.toContain("Loading the list…");
		expect(findButton(main(), "Refresh")).toBeUndefined();
		routes.set(worldList, list);
		routes.set(`PATCH ${scoutDetailPath}`, () => okJson({ bot: scout, affectedBots: [] }));
		await click("Refresh");
		expect(requests.filter((path) => path === `PATCH ${scoutDetailPath}`)).toHaveLength(1);
		await held.resolve(outage());
		expect(requests.filter((path) => path === `PATCH ${scoutDetailPath}`)).toHaveLength(1);
	});

	it("shows world participant loading and retry only on the Bots tab", async () => {
		const { primary, scout, routes, requests } = participantFixture();
		const held = holdResponse();
		const worldReads = () => requests.filter((request) => request === `${worldList}?view=list`).length;
		routes.set(worldList, () => held.promise);
		const checkOtherTabs = async () => {
			const activeTab = () => main().querySelector('[role="tab"][aria-selected="true"]')?.textContent?.toLowerCase();
			for (const tab of ["forums", "activity", "notifications"]) {
				await navigateTo(`/w/primary?tab=${tab}`);
				await waitForUi(() => activeTab()?.includes(tab) ?? false);
				expect(activeTab()).toContain(tab);
				expect(main().textContent).not.toContain("Loading the list…");
				expect(main().textContent).not.toContain("Could not load the list.");
			}
		};

		await openApp("/w/primary?tab=forums");
		await checkOtherTabs();
		await navigateTo("/w/primary?tab=bots");
		expect(main().textContent).toContain("Loading the list…");
		expect(findButton(main(), "Refresh")).toBeUndefined();
		await navigateTo("/w/primary?tab=activity");
		await held.resolve(outage());
		await checkOtherTabs();
		expect(worldReads()).toBe(1);

		await navigateTo("/w/primary?tab=bots");
		expect(main().textContent).toContain("Could not load the list.");
		routes.set(worldList, () => okJson({ worldId: primary.id, bots: [scout] }));
		await click("Refresh", main());
		expect(main().textContent).toContain("Owned scout");
		expect(main().textContent).not.toContain("Could not load the list.");
		expect(worldReads()).toBe(2);
	});

	it("R2.9 logs each accepted overflow once with its collection and cap", async () => {
		const { routes } = participantFixture();
		const log = vi.spyOn(console, "warn").mockImplementation(() => {});
		const overflow = (collection: string, cap: number) => () => new Response(JSON.stringify({
			ok: false, error: "list_overflow", message: "The list exceeds its limit.", details: { listOverflow: { collection, cap } },
		}), { status: 409 });
		routes.set(ownerList, overflow("owner_participants", 1000));
		routes.set(groupList, overflow("groups", 500));
		await openApp("/w/primary?tab=groups");
		expect(log.mock.calls.filter(([message]) => message === "Participant list overflow")).toEqual([
			["Participant list overflow", { collection: "owner_participants", cap: 1000 }],
			["Participant list overflow", { collection: "groups", cap: 500 }],
		]);
		await click("Refresh", main());
		expect(log.mock.calls.filter(([, details]) => details?.collection === "groups")).toHaveLength(2);
		const obsolete = holdResponse();
		routes.set(worldList, () => obsolete.promise);
		routes.set(groupList, () => okJson({ worldId: "wld_primary", groups: [], members: [] }));
		await act(async () => box.querySelector<HTMLButtonElement>(".topbar-refresh")!.click());
		await navigateTo("/w/second?tab=bots");
		routes.delete(worldList);
		await navigateTo("/w/primary?tab=bots");
		await obsolete.resolve(overflow("world_participants", 1000)());
		expect(log.mock.calls.filter(([message]) => message === "Participant list overflow")).toHaveLength(3);
		log.mockRestore();
	});

	it("R2.10 names the denied list and keeps its inline retry while no participant is open", async () => {
		const { routes } = participantFixture();
		const held = holdResponse();
		routes.set(ownerList, denied);
		await openApp("/me/bots");
		expect(main().textContent).toContain("You no longer have access to this list.");
		expect(main().textContent).not.toContain("this participant");
		routes.set(ownerList, () => held.promise);
		await click("Refresh", main());
		expect(main().textContent).toContain("Loading the list…");
		expect(findButton(main(), "Refresh")).toBeUndefined();
		await held.resolve(denied());
		expect(findButton(main(), "Refresh")).toBeDefined();
	});

	it.each(["retry starts first", "delete starts first", "retry completes first"])(
		"R3.1 handles owner recovery overlapping a world deletion when %s", async (order) => {
			const { primary, scout, rows, routes, requests } = participantFixture();
			const worldBots = () => okJson({ worldId: primary.id, bots: [...rows.values()] });
			const ownerReads = () => requests.filter((request) => request === `${ownerList}?view=list`).length;
			const groupReads = () => requests.filter((request) => /\/groups\?view=list$/.test(request)).length;
			routes.set(worldList, worldBots);
			routes.set(groupList, () => groupRows(primary));
			await openApp("/me/bots");
			await waitForUi(() => Boolean(main()?.querySelector(".bot-table-row")));
			routes.set(ownerList, denied);
			await click("Refresh");
			expect(main().textContent).toContain("You no longer have access to this list.");

			const recovery = holdResponse();
			const deletion = holdResponse();
			const beforeDeletion = [...rows.values()];
			routes.set(ownerList, () => recovery.promise);
			routes.set(detailDelete(scout.id), () => deletion.promise);
			const startRetry = async () => {
				await navigateTo("/w/primary?tab=groups");
				await click("Refresh", main());
				expect(main().textContent).toContain("Loading the list…");
			};
			if (order === "retry starts first") await startRetry();
			await navigateTo("/w/primary?tab=bots");
			const card = [...main().querySelectorAll<HTMLElement>(".bot-card")].find((item) => item.textContent?.includes("Owned scout"))!;
			await click("Delete", card);
			await click("Delete bot", dialog());
			if (order !== "retry starts first") await startRetry();
			else await navigateTo("/w/primary?tab=groups");

			routes.delete(ownerList);
			const readsBeforeWrite = ownerReads();
			const groupsBeforeWrite = groupReads();
			if (order === "retry completes first") {
				await recovery.resolve(okJson({ bots: beforeDeletion }));
				expect(groupReads()).toBe(groupsBeforeWrite + 1);
			}
			rows.delete(scout.id);
			await deletion.resolve(okJson({ bot: scout }));
			if (order === "retry completes first") {
				await navigateTo("/me/bots");
				expect(ownerReads()).toBe(readsBeforeWrite + 1);
				expect(main().textContent).toContain("Owned pip");
				expect(main().textContent).not.toContain("Owned scout");
				return;
			}

			expect(main().textContent).toContain("You no longer have access to this list.");
			await recovery.resolve(okJson({ bots: beforeDeletion }));
			for (const path of ["/w/second?tab=groups", "/w/primary?tab=groups", "/me/bots"]) {
				await navigateTo(path);
				expect(main().textContent).toContain("You no longer have access to this list.");
				expect(main().textContent).not.toContain("My collection");
				expect(main().textContent).not.toContain("Owned scout");
				expect(findButton(main(), "Refresh")?.disabled).toBe(false);
			}
			expect(ownerReads()).toBe(readsBeforeWrite);
			expect(groupReads()).toBe(groupsBeforeWrite);
			await click("Refresh", main());
			expect(main().textContent).toContain("Owned pip");
			expect(main().textContent).not.toContain("Owned scout");
			await navigateTo("/w/primary?tab=groups");
			expect(main().textContent).toContain("My collection");
			expect(ownerReads()).toBe(readsBeforeWrite + 1);
			expect(groupReads()).toBe(groupsBeforeWrite + 1);
		},
	);

	it.each(["Refresh", "Run tick", "Delete"])("R3.2 keeps the My Bots table and disabled actions in place during %s", async (action) => {
		const { routes, rows } = participantFixture();
		const held = holdResponse();
		await openApp("/me/bots");
		await select("scout");
		const table = main().querySelector("table");
		const actions = ["Delete", "Run tick", "Spread ticks"].map((label) => [label, findButton(main(), label)] as const);
		routes.set(ownerList, () => held.promise);
		await click(action);
		if (action === "Run tick") {
			await click("Run 1 tick", dialog());
		} else if (action === "Delete") {
			await click("Refresh");
		}
		if (action !== "Refresh") {
			expect(dialog().textContent).toContain("Loading the list…");
			expect(findButton(dialog(), action === "Delete" ? "Delete 1 bot" : "Run 1 tick")?.disabled).toBe(true);
		}
		expect(main().querySelector("table")).toBe(table);
		expect(main().querySelector(".main-inner > .runtime-message[role='status']")).toBeNull();
		for (const [label, button] of actions) {
			expect(findButton(main(), label)).toBe(button);
			expect(button?.disabled).toBe(true);
		}
		if (action !== "Refresh") await click("Cancel", dialog());
		await held.resolve(okJson({ bots: [...rows.values()] }));
		expect(main().querySelector("table")).toBe(table);
		for (const [, button] of actions) expect(button?.disabled).toBe(false);
	});
});

describe("saved detail with delayed KV after a return", () => {
	const savedAt = "2026-12-15T12:10:00.000Z";
	const remoteAt = "2026-12-15T12:11:00.000Z";
	const scoutProfile = "/w/primary/u/scout";
	const scoutLoop = `${scoutProfile}/loop`;
	const versions = (): DetailVersions => ({ owner: new Map(), public: new Map() });
	const delay = (detailVersions: DetailVersions, bot: BotSummary) => {
		detailVersions.owner.set(bot.id, bot);
		detailVersions.public.set(bot.id, bot);
	};

	async function saveScoutBio(
		fixture: ReturnType<typeof participantFixture>, detailVersions: DetailVersions,
	) {
		const { scout, rows, routes } = fixture;
		await openApp(scoutEditPath);
		await waitForUi(() => Boolean(textareaWith(scout.shortBio.text)));
		delay(detailVersions, scout);
		const saved = { ...scout, shortBio: localizedText("Bio saved in this tab.", en), updatedAt: savedAt };
		routes.set(`PATCH ${scoutDetailPath}`, () => {
			rows.set(scout.id, saved);
			return okJson({ bot: saved, affectedBots: [] });
		});
		await setControlValue(textareaWith(scout.shortBio.text)!, saved.shortBio.text);
		await click("Save changes");
		expect(textareaWith(saved.shortBio.text)).toBeDefined();
		return saved;
	}

	it("keeps the saved bio on Profile and Edit and accepts newer detail from another tab", async () => {
		const detailVersions = versions();
		const fixture = participantFixture({ detailVersions });
		const saved = await saveScoutBio(fixture, detailVersions);
		const { rows, routes, scout, requests } = fixture;
		const heldOwner = holdResponse();
		routes.set(`GET ${scoutDetailPath}`, () => heldOwner.promise);
		await navigateTo("/me/bots");
		const first = requests.length;
		await navigateTo(scoutProfile);
		await waitForUi(() => [saved.shortBio.text, scout.shortBio.text].some((text) => box.textContent?.includes(text)));
		expect(box.textContent).toContain(saved.shortBio.text);
		expect(box.textContent).not.toContain(scout.shortBio.text);
		expect(requests.slice(first).filter((path) => path === `GET ${scoutPublicPath}` || path === `GET ${scoutDetailPath}`)).toEqual([
			`GET ${scoutPublicPath}`, `GET ${scoutDetailPath}`,
		]);
		const laggedRead = {
			...scout, postingSettings: { commentBodyCharacters: 800 },
			effectivePostingSettings: { commentBodyCharacters: 800, threadBodyCharacters: 4_000 },
			inheritedPostingSettings: { commentBodyCharacters: 1_500, threadBodyCharacters: 4_000 },
		};
		routes.set(`GET ${scoutDetailPath}`, () => okJson({ bot: laggedRead }));
		await navigateTo(scoutEditPath);
		await heldOwner.resolve(okJson({ bot: laggedRead }));
		await waitForUi(() => Boolean(textareaWith(saved.shortBio.text) || textareaWith(scout.shortBio.text)));
		expect(textareaWith(saved.shortBio.text)).toBeDefined();
		expect(textareaWith(scout.shortBio.text)).toBeUndefined();
		expect(box.querySelector('input[placeholder="1500"]')?.getAttribute("max")).toBe("1500");

		routes.delete(`GET ${scoutDetailPath}`);
		detailVersions.owner.clear();
		detailVersions.public.clear();
		const remote = { ...saved, shortBio: localizedText("Bio saved in another tab.", en), updatedAt: remoteAt };
		rows.set(remote.id, remote);
		const oldOwner = holdResponse();
		routes.set(`GET ${scoutDetailPath}`, () => oldOwner.promise);
		await navigateTo("/me/bots");
		await navigateTo(scoutProfile);
		await waitForUi(() => Boolean(box.textContent?.includes(remote.shortBio.text)));
		expect(box.textContent).toContain(remote.shortBio.text);
		await oldOwner.resolve(okJson({ bot: scout }));
		expect(box.textContent).toContain(remote.shortBio.text);
		routes.delete(`GET ${scoutDetailPath}`);
		await navigateTo("/me/bots");
		await navigateTo(scoutEditPath);
		await waitForUi(() => Boolean(textareaWith(remote.shortBio.text)));
		expect(textareaWith(remote.shortBio.text)).toBeDefined();
	});

	it("keeps a saved private prompt after the public read has caught up, including in the clone picker", async () => {
		const detailVersions = versions();
		const { scout, rows, routes, requests } = participantFixture({ detailVersions });
		await openApp(scoutEditPath);
		await waitForUi(() => Boolean(textareaWith(scout.prompt!.text)));
		detailVersions.owner.set(scout.id, scout);
		const saved = { ...scout, prompt: localizedText("New private prompt.", en), updatedAt: savedAt };
		routes.set(`PATCH ${scoutDetailPath}`, () => {
			rows.set(scout.id, saved);
			return okJson({ bot: saved });
		});
		await setControlValue(textareaWith(scout.prompt!.text)!, saved.prompt.text);
		await click("Save changes");
		await navigateTo("/me/bots");
		await navigateTo(scoutEditPath);
		await waitForUi(() => Boolean(textareaWith(saved.prompt.text) || textareaWith(scout.prompt!.text)));
		expect(textareaWith(saved.prompt.text)).toBeDefined();
		expect(textareaWith(scout.prompt!.text)).toBeUndefined();

		await navigateTo("/w/second?tab=bots");
		await click("New bot");
		await click("Clone existing", document.body);
		const beforeChoice = requests.length;
		const choice = [...document.querySelectorAll<HTMLButtonElement>(".clone-source-option")]
			.find((button) => button.textContent?.includes("u/scout"))!;
		await act(async () => choice.click());
		await flushUi();
		expect(document.querySelector(`textarea[placeholder="${saved.prompt.text}"]`)).not.toBeNull();
		expect(requests.slice(beforeChoice).filter((path) => path.startsWith("GET /api/me/bots/"))).toEqual([`GET ${scoutDetailPath}`]);
	});

	it("keeps the saved avatar when both detail endpoints still have the old image", async () => {
		const detailVersions = versions();
		const { scout, rows, routes, withAvatar } = avatarFixture({ detailVersions });
		routes.set(`POST ${scoutDetailPath}/avatar/generate`, () => new Response(
			`data: ${JSON.stringify({ type: "done", candidate: {
				url: "/candidate.svg", width: 200, height: 200,
				source: { type: "generated", prompt: "Original avatar prompt", model: "example/image", generatedAt: now },
			} })}\n\n`,
			{ headers: { "content-type": "text/event-stream" } },
		));
		const saved = { ...withAvatar("Original avatar prompt", "/saved-avatar.svg"), updatedAt: savedAt };
		routes.set(`POST ${scoutDetailPath}/avatar/apply`, () => {
			rows.set(scout.id, saved);
			return okJson({ bot: saved });
		});
		await openApp(`${scoutProfile}/avatar`);
		await waitForUi(() => findButton(box, "Generate")?.disabled === false);
		delay(detailVersions, rows.get(scout.id)!);
		await click("Generate");
		await click("Save");
		await navigateTo("/me/bots");
		await navigateTo(`${scoutProfile}/avatar`);
		await waitForUi(() => Boolean(box.querySelector(".avatar-pane:not(.generated) img")));
		expect(box.querySelector(".avatar-pane:not(.generated) img")?.getAttribute("src")).toBe("/saved-avatar.svg");
	});

	it.each([false, true])("keeps the PATCH tick setting after return (enabled: %s)", async (enabled) => {
		const detailVersions = versions();
		const { primary, scout, rows, routes } = participantFixture({ detailVersions });
		const before = { ...scout, tickSettings: { ...scout.tickSettings, enabled: !enabled } };
		rows.set(scout.id, before);
		delay(detailVersions, before);
		routes.set("GET /api/worlds/primary/bots", () => okJson({ worldId: primary.id, bots: [...rows.values()] }));
		routes.set(`PATCH ${scoutDetailPath}`, (init) => {
			expect(JSON.parse(String(init?.body))).toEqual({ tickSettings: { enabled } });
			const bot = { ...scout, tickSettings: { ...scout.tickSettings, enabled }, updatedAt: savedAt };
			rows.set(scout.id, bot);
			return okJson({ bot });
		});
		const loopSwitch = () => box.querySelector<HTMLInputElement>(".runtime-switch input");
		if (enabled) {
			await openApp("/w/primary?tab=bots");
			await click("Start", [...box.querySelectorAll<HTMLElement>(".bot-card")].find((card) => card.textContent?.includes("Owned scout"))!);
		} else {
			await openApp(scoutLoop);
			await waitForUi(() => Boolean(loopSwitch()));
			await act(async () => loopSwitch()!.click());
			await flushUi();
		}
		await navigateTo("/me/bots");
		await navigateTo(scoutLoop);
		await waitForUi(() => Boolean(loopSwitch()));
		expect(loopSwitch()?.checked).toBe(enabled);
	});

	it("keeps affected clone content when the clone document is current but its source is old", async () => {
		const detailVersions = versions();
		const { scout, pip, primary, rows, routes } = participantFixture({ detailVersions });
		const clone = { ...pip, shortBio: scout.shortBio, prompt: scout.prompt,
			cloneSource: { linked: true, sourceBotId: scout.id, sourceHandle: scout.handle,
				sourceWorldId: primary.id, sourceWorldHandle: primary.handle, clonedAt: now },
		};
		rows.set(pip.id, clone);
		const saved = { ...scout, shortBio: localizedText("Inherited saved bio.", en), updatedAt: savedAt };
		const affected = { ...clone, shortBio: saved.shortBio };
		routes.set(`PATCH ${scoutDetailPath}`, () => {
			rows.set(scout.id, saved);
			rows.set(pip.id, affected);
			return okJson({ bot: saved, affectedBots: [affected] });
		});
		await openApp(scoutEditPath);
		await waitForUi(() => Boolean(textareaWith(scout.shortBio.text)));
		await setControlValue(textareaWith(scout.shortBio.text)!, saved.shortBio.text);
		await click("Save changes");
		delay(detailVersions, clone);
		await navigateTo("/me/bots");
		await navigateTo("/w/primary/u/pip");
		await waitForUi(() => [saved.shortBio.text, scout.shortBio.text].some((text) => box.textContent?.includes(text)));
		expect(box.textContent).toContain(saved.shortBio.text);

		// A newer clone document wins even when the read used the old source.
		delay(detailVersions, { ...clone, updatedAt: remoteAt });
		await navigateTo("/me/bots");
		await navigateTo("/w/primary/u/pip");
		await waitForUi(() => [saved.shortBio.text, scout.shortBio.text].some((text) => box.textContent?.includes(text)));
		expect(box.textContent).toContain(scout.shortBio.text);
	});

	it.each(["source then clone", "clone then source", "other tab", "three levels"])(
		"submits the latest local clone prompt in an unrelated PATCH after %s",
		async (order) => {
			const detailVersions = versions();
			const { scout, pip, rows, routes } = participantFixture({ detailVersions });
			function linked(bot: BotSummary, source: BotSummary): BotSummary {
				return {
					...bot,
					shortBio: source.shortBio,
					cloneSource: {
						linked: true, sourceBotId: source.id, sourceHandle: source.handle,
						sourceWorldId: source.homeWorldId, sourceWorldHandle: source.homeWorldHandle,
						clonedAt: now, sourceBot: source,
					},
					localOverrides: {
						language: en, displayName: bot.displayName, shortBio: localizedText("", en), prompt: bot.prompt,
						includeLanguageInSystemPrompt: false, inferenceSettings: bot.inferenceSettings, hasAvatar: false,
					},
				};
			}
			const middle = linked(pip, scout);
			const clone = order === "three levels" ? linked({ ...pip, id: "bot_leaf", handle: "leaf" }, middle) : middle;
			rows.set(middle.id, middle);
			rows.set(clone.id, clone);
			const path = `/w/primary/u/${clone.handle}/edit`;
			const patch = `PATCH /api/me/bots/${clone.id}`;
			const prompt = localizedText("New local prompt", en);
			const local = { ...clone, updatedAt: remoteAt, prompt, localOverrides: { ...clone.localOverrides!, prompt } };
			const source = { ...scout, updatedAt: savedAt, shortBio: localizedText("New inherited bio", en) };
			const affected = { ...clone, shortBio: source.shortBio };
			routes.set(`PATCH ${scoutDetailPath}`, () => {
				rows.set(source.id, source);
				rows.set(clone.id, affected);
				return okJson({ bot: source, affectedBots: order === "three levels" ? [linked(middle, source), affected] : [affected] });
			});
			routes.set(patch, () => {
				rows.set(local.id, local);
				return okJson({ bot: local, affectedBots: [] });
			});
			async function saveClonePrompt() {
				await waitForUi(() => Boolean(textareaWith(clone.prompt!.text)));
				await setControlValue(textareaWith(clone.prompt!.text)!, prompt.text);
				await click("Save changes");
				expect(textareaWith(prompt.text)).toBeDefined();
			}
			if (order === "clone then source") {
				await openApp(path);
				await saveClonePrompt();
				await navigateTo(scoutEditPath);
			} else await openApp(scoutEditPath);
			await waitForUi(() => Boolean(textareaWith(scout.shortBio.text)));
			await setControlValue(textareaWith(scout.shortBio.text)!, source.shortBio.text);
			await click("Save changes");
			if (order === "other tab") rows.set(local.id, local);
			else if (order !== "clone then source") {
				delay(detailVersions, clone);
				await navigateTo(path);
				await saveClonePrompt();
			}

			delay(detailVersions, order === "clone then source" ? affected : local);
			await navigateTo("/me/bots");
			await navigateTo(path);
			await waitForUi(() => Boolean(textareaWith(prompt.text) || textareaWith(clone.prompt!.text)));
			expect(textareaWith(prompt.text)).toBeDefined();

			const submissions: UpdateBotInput[] = [];
			routes.set(patch, (init) => {
				submissions.push(JSON.parse(String(init?.body)));
				return okJson({ bot: local, affectedBots: [] });
			});
			await setControlValue(textareaWith("")!, "Local bio tweak");
			await click("Save changes");
			expect(submissions).toEqual([{
				kind: "owner_edit", id: clone.id, changes: { shortBio: "Local bio tweak" }, expected: { shortBio: "" },
			}]);
		},
	);

	it("serves an equal read from the saved copy, keeps it through a later old read, and expires it on read", async () => {
		const detailVersions = versions();
		const fixture = participantFixture({ detailVersions });
		const actualNow = Date.now;
		let elapsed = 0;
		const clock = vi.spyOn(Date, "now").mockImplementation(() => actualNow() + elapsed);
		try {
			const saved = await saveScoutBio(fixture, detailVersions);
			detailVersions.owner.clear();
			detailVersions.public.clear();
			await navigateTo("/me/bots");
			await navigateTo(scoutEditPath);
			expect(textareaWith(saved.shortBio.text)).toBeDefined();
			delay(detailVersions, { ...fixture.scout, updatedAt: saved.updatedAt });
			await navigateTo("/me/bots");
			await navigateTo(scoutEditPath);
			expect(textareaWith(saved.shortBio.text)).toBeDefined();

			elapsed = 119_000;
			delay(detailVersions, fixture.scout);
			await navigateTo("/me/bots");
			await navigateTo(scoutEditPath);
			expect(textareaWith(saved.shortBio.text)).toBeDefined();

			elapsed = 120_000;
			await click("Refresh");
			expect(textareaWith(fixture.scout.shortBio.text)).toBeDefined();
		} finally {
			clock.mockRestore();
		}
	});

	it("shows D1 tick state on Profile when an older owner read keeps a saved pause", async () => {
		const detailVersions = versions();
		const { scout, rows, routes } = participantFixture({ detailVersions });
		const paused = { ...scout, updatedAt: savedAt, tickSettings: { ...scout.tickSettings, enabled: false } };
		routes.set(`PATCH ${scoutDetailPath}`, () => {
			rows.set(scout.id, paused);
			return okJson({ bot: paused });
		});
		await openApp(scoutLoop);
		const loop = () => box.querySelector<HTMLInputElement>(".runtime-switch input");
		await waitForUi(() => Boolean(loop()));
		await act(async () => loop()!.click());
		await flushUi();
		expect(loop()?.checked).toBe(false);
		detailVersions.owner.set(scout.id, scout);
		rows.set(scout.id, { ...scout, updatedAt: remoteAt });
		await navigateTo("/me/bots");
		await navigateTo(scoutProfile);
		await waitForUi(() => Boolean(box.querySelector(".profile-info-grid") || box.textContent?.includes("Tick interval")));
		expect(box.textContent).toMatch(/Loop\s*active/i);
	});

	it.each([
		["participant", "edit"], ["participant", "avatar"], ["world", "edit"], ["world", "avatar"],
	] as const)("waits for the document after a %s rename in another tab before opening %s", async (rename, screen) => {
		const detailVersions = versions();
		const { scout, withAvatar, primary, rows, requests, routes } = avatarFixture({ detailVersions });
		const initial = rows.get(scout.id)!;
		const current = {
			...withAvatar("Latest image prompt", "/original.svg"),
			handle: rename === "participant" ? "scout-renamed" : scout.handle,
			homeWorldHandle: rename === "world" ? "renamed-world" : scout.homeWorldHandle,
			prompt: localizedText("Latest saved prompt", en), updatedAt: remoteAt,
		};
		primary.handle = current.homeWorldHandle;
		rows.set(scout.id, current);
		delay(detailVersions, initial);
		const submissions: UpdateBotInput[] = [];
		routes.set(`PATCH ${scoutDetailPath}`, (init) => {
			submissions.push(JSON.parse(String(init?.body)));
			return okJson({ bot: current });
		});
		const save = screen === "edit" ? "Save changes" : "Save";
		await openApp(`/w/${current.homeWorldHandle}/u/${current.handle}/${screen}`);
		await waitForUi(() => Boolean(box.textContent?.includes("Could not load participant settings") || findButton(box, save)));
		expect(box.textContent).toContain("Could not load participant settings");
		expect(findButton(box, save)).toBeUndefined();
		expect(box.querySelector("main textarea")).toBeNull();
		expect(requests.filter((path) => path === `GET ${scoutDetailPath}`)).toHaveLength(1);
		expect(submissions).toEqual([]);

		// Only the owner document catches up. The public endpoint still serves the pre-save body at the D1 route.
		detailVersions.owner.delete(scout.id);
		await click("Refresh");
		const prompt = screen === "edit" ? current.prompt.text : "Latest image prompt";
		await waitForUi(() => Boolean(textareaWith(prompt)));
		if (screen === "edit") {
			await setControlValue(textareaWith(current.shortBio.text)!, "Unrelated bio");
			await click(save);
			expect(submissions).toEqual([{
				kind: "owner_edit", id: current.id, changes: { shortBio: "Unrelated bio" }, expected: { shortBio: current.shortBio.text },
			}]);
		} else {
			await setControlValue(textareaWith(prompt)!, "Updated image prompt");
			await click(save);
			expect(submissions).toEqual([{ inferenceSettings: { imageGeneration: { prompt: localizedText("Updated image prompt", null) } } }]);
		}
	});

	it.each(["participant", "world"])("rejects a kept copy for the old route after an external %s rename", async (rename) => {
		const detailVersions = versions();
		const fixture = participantFixture({ detailVersions });
		const saved = await saveScoutBio(fixture, detailVersions);
		const current = rename === "participant" ? { ...saved, handle: "scout-renamed" } : { ...saved, homeWorldHandle: "renamed-world" };
		fixture.primary.handle = current.homeWorldHandle;
		fixture.rows.set(saved.id, { ...current, updatedAt: remoteAt });
		await navigateTo("/me/bots");
		await navigateTo(`/w/${current.homeWorldHandle}/u/${current.handle}/edit`);
		expect(box.textContent).toContain("Could not load participant settings");
		expect(findButton(box, "Save changes")).toBeUndefined();
		expect(fixture.requests.filter((path) => path === `PATCH ${scoutDetailPath}`)).toHaveLength(1);
	});

	it.each(["participant", "world"])("keeps the old Edit form closed after another tab renames the %s", async (rename) => {
		const detailVersions = versions();
		const fixture = participantFixture({ detailVersions });
		const saved = await saveScoutBio(fixture, detailVersions);
		const { routes, rows, requests } = fixture;
		await navigateTo("/me/bots");
		detailVersions.owner.clear();
		const current = {
			...saved, updatedAt: remoteAt, prompt: localizedText("Latest prompt from other tab", en),
			...(rename === "participant" ? { handle: "scout-renamed" } : { homeWorldHandle: "renamed-world" }),
		};
		rows.set(saved.id, current);
		const publicRead = vi.fn(absent);
		const ownerRead = vi.fn(() => okJson({ bot: current }));
		routes.set(`GET ${scoutPublicPath}`, publicRead);
		routes.set(`GET ${scoutDetailPath}`, ownerRead);
		const first = requests.length;
		await navigateTo(scoutEditPath);
		await waitForUi(() => Boolean(box.textContent?.includes("Could not load participant settings") || textareaWith(saved.shortBio.text)));
		const opened = Boolean(findButton(box, "Save changes"));
		if (opened) {
			await setControlValue(textareaWith(saved.shortBio.text)!, "Bio after return");
			await click("Save changes");
		}
		expect(publicRead).toHaveBeenCalledBefore(ownerRead);
		expect({ opened, patches: requests.slice(first).filter((path) => path === `PATCH ${scoutDetailPath}`) })
			.toEqual({ opened: false, patches: [] });
		expect(box.textContent).toContain("Could not load participant settings");
		expect(findButton(box, "Refresh")?.disabled).toBe(false);
	});

	it.each(["participant", "world"])("keeps Avatar closed on Back after another tab renames the %s", async (rename) => {
		const { scout, rows, routes, requests, withAvatar } = avatarFixture();
		const saved = { ...withAvatar("Image prompt A", "/original.svg"), updatedAt: savedAt };
		routes.set(`PATCH ${scoutDetailPath}`, () => {
			rows.set(scout.id, saved);
			return okJson({ bot: saved });
		});
		const path = `${scoutProfile}/avatar`;
		await openApp(path);
		await waitForUi(() => Boolean(textareaWith("Original avatar prompt")));
		await setControlValue(textareaWith("Original avatar prompt")!, "Image prompt A");
		await click("Save");
		await navigateTo("/me/bots");
		rows.set(scout.id, {
			...withAvatar("Image prompt B", "/original.svg"), updatedAt: remoteAt,
			...(rename === "participant" ? { handle: "scout-renamed" } : { homeWorldHandle: "renamed-world" }),
		});
		const publicRead = holdResponse();
		routes.set(`GET ${scoutPublicPath}`, () => publicRead.promise);
		const first = requests.length;
		await act(async () => window.history.back());
		await waitForUi(() => location.pathname === path && Boolean(
			box.textContent?.includes("Could not load participant settings") || textareaWith("Image prompt A"),
		));
		const openedBefore404 = Boolean(box.querySelector(".avatar-prompt"));
		await publicRead.resolve(absent());
		await flushUi();
		const openedAfter404 = Boolean(box.querySelector(".avatar-prompt"));
		if (findButton(box, "Save")?.disabled === false) await click("Save");
		expect(requests.slice(first)).toContain(`GET ${scoutDetailPath}`);
		expect({ openedBefore404, openedAfter404, patches: requests.slice(first).filter((request) => request === `PATCH ${scoutDetailPath}`) })
			.toEqual({ openedBefore404: false, openedAfter404: false, patches: [] });
		expect(box.textContent).toContain("Could not load participant settings");
		expect(findButton(box, "Refresh")?.disabled).toBe(false);
	});

	it("keeps a same-tab rename on the new route while KV is behind and the copy is still fresh", async () => {
		const detailVersions = versions();
		const fixture = participantFixture({ detailVersions });
		const { scout, routes, rows } = fixture;
		const saved = await saveScoutBio(fixture, detailVersions);
		const renamed = { ...saved, handle: "scout-renamed", updatedAt: remoteAt };
		routes.set(`PATCH ${scoutDetailPath}`, () => {
			rows.set(scout.id, renamed);
			return okJson({ bot: renamed });
		});
		await click("Change handle");
		const dialog = document.querySelector<HTMLElement>("[role='dialog']")!;
		await setControlValue(dialog.querySelector("input")!, renamed.handle);
		await click("Save", dialog);
		const edit = `/w/primary/u/${renamed.handle}/edit`;
		expect(location.pathname).toBe(edit);
		await navigateTo("/me/bots");
		await navigateTo(edit);
		await waitForUi(() => Boolean(textareaWith(renamed.shortBio.text) || textareaWith(scout.shortBio.text)));
		expect(textareaWith(renamed.shortBio.text)).toBeDefined();

		const actualNow = Date.now;
		const clock = vi.spyOn(Date, "now").mockImplementation(() => actualNow() + 120_000);
		try {
			await navigateTo("/me/bots");
			await navigateTo(edit);
			expect(box.textContent).toContain("Could not load participant settings");
			expect(findButton(box, "Save changes")).toBeUndefined();
		} finally {
			clock.mockRestore();
		}
	});

	it("uses the displayed public avatar and preserves a null public tick interval", async () => {
		const detailVersions = versions();
		const { scout, rows, withAvatar, routes } = avatarFixture({ detailVersions });
		detailVersions.owner.set(scout.id, rows.get(scout.id)!);
		const current = { ...withAvatar("Current image prompt", "/updated.svg"), updatedAt: remoteAt };
		routes.set(`GET ${scoutPublicPath}`, () => okJson({ bot: { ...ownerPublicDetail(current), tickIntervalSeconds: null } }));
		await openApp(scoutProfile);
		await waitForUi(() => Boolean(findButton(box, "Crop avatar")));
		expect(box.querySelector(".bot-profile-avatar-frame img")?.getAttribute("src")).toContain("/updated.svg");
		await click("Crop avatar");
		expect(document.querySelector(".avatar-crop-image")?.getAttribute("src")).toBe("/updated.svg");

		// The public interval stays null when that result and the owner document are equally recent.
		rows.set(scout.id, current);
		detailVersions.owner.clear();
		await click("Cancel", document.querySelector<HTMLElement>("[role='dialog']")!);
		await click("Refresh");
		expect(box.textContent).toMatch(/Tick interval\s*—/);
	});

	it.each(["denial", "viewer change", "deletion"])("clears kept detail on %s", async (reason) => {
		const detailVersions = versions();
		const fixture = participantFixture({ detailVersions });
		const { scout, rows, routes } = fixture;
		const saved = await saveScoutBio(fixture, detailVersions);
		await navigateTo("/me/bots");
		await navigateTo(scoutProfile);
		expect(box.textContent).toContain(saved.shortBio.text);
		await navigateTo("/me/bots");
		if (reason === "denial") {
			routes.set("GET /api/me/bots", denied);
			await click("Refresh");
			expect(box.textContent).toContain("You no longer have access to this list.");
			routes.delete("GET /api/me/bots");
		} else if (reason === "viewer change") {
			await navigateTo("/");
			fixture.viewer = makeUser("usr_bob", "bob", "Bob");
			await click("Refresh");
		} else {
			routes.set(`DELETE ${scoutDetailPath}`, () => {
				rows.delete(scout.id);
				return okJson({ bot: saved });
			});
			const checkbox = () => box.querySelector<HTMLInputElement>("input[aria-label='Select u/scout']");
			await waitForUi(() => Boolean(checkbox()));
			await act(async () => checkbox()!.click());
			await click("Delete");
			await click("Delete 1 bot", document.body);
			await navigateTo(scoutProfile);
			expect(box.textContent).not.toContain(saved.shortBio.text);
			// Even an obsolete public response for this id cannot recover a deleted write.
			routes.set(`GET ${scoutPublicPath}`, () => okJson({ bot: ownerPublicDetail(scout) }));
			await navigateTo("/me/bots");
		}
		await navigateTo(scoutProfile);
		expect(box.textContent).toContain(scout.shortBio.text);
		expect(box.textContent).not.toContain(saved.shortBio.text);
	});
});

describe("bounded human notification counts", () => {
	function note() {
		return noteFor("hnt_0", "Notice zero");
	}

	function noteFor(id: string, title: string) {
		return {
			id,
			userId: "usr_alice",
			worldId: "wld_primary",
			eventKey: `evt_${id}`,
			notificationType: "thread_created",
			title: { lang: en, text: title },
			body: { lang: en, text: "Body" },
			urlPath: "/w/primary",
			createdAt: now,
		};
	}

	function summary(unreadCount: number, capped: boolean, legacy = false) {
		return {
			unreadCount,
			...(legacy ? {} : { unreadCountCapped: capped }),
			notifications: [note()],
			hasMore: false,
			nextOffset: 1,
		};
	}

	function badgeText(): string {
		return box.querySelector(".notify-badge")?.textContent ?? "";
	}

	function summaryText(): string {
		return box.querySelector(".notification-page-summary span")?.textContent ?? "";
	}

	async function clickPageRefresh(): Promise<void> {
		const button = [...box.querySelectorAll<HTMLButtonElement>(".notifications-page .page-header button")]
			.find((candidate) => candidate.textContent?.includes("Refresh"));
		expect(button, "page refresh").toBeDefined();
		await act(async () => {
			button!.click();
		});
		await flushUi();
	}

	async function expectLabels(badge: string, summary: string): Promise<void> {
		await waitForUi(() => badgeText() === badge && summaryText() === summary);
		expect(badgeText()).toBe(badge);
		expect(summaryText()).toBe(summary);
	}

	/** One visible-tab poll. The interval is the only timer this call moves. */
	async function advanceVisibleNotificationPoll(): Promise<void> {
		Object.defineProperty(document, "visibilityState", { configurable: true, value: "visible" });
		expect(document.visibilityState).toBe("visible");
		await act(async () => {
			await vi.advanceTimersByTimeAsync(30_000);
		});
		await flushUi();
	}

	it("shows 99+ for a legacy large count and a capped pair, and exact labels for 5 and 99", async () => {
		const fixture = participantFixture();
		let payload = summary(2500, false, true);
		fixture.routes.set("GET /api/me/notifications", (_init, url) => okJson(
			url?.searchParams.get("scopeType") === "world" ? summary(4, false) : payload,
		));
		vi.useFakeTimers({ toFake: ["setInterval", "clearInterval"] });
		try {
			await openApp("/me/notifications");
			await expectLabels("99+", "99+ unread");
			expect(box.textContent).not.toContain("2500");

			payload = summary(5, false);
			await advanceVisibleNotificationPoll();
			expect(badgeText()).toBe("5");
			expect(summaryText()).toBe("99+ unread");
			await clickPageRefresh();
			await expectLabels("5", "5 unread");

			payload = summary(99, false);
			await advanceVisibleNotificationPoll();
			expect(badgeText()).toBe("99");
			expect(summaryText()).toBe("5 unread");
			await clickPageRefresh();
			await expectLabels("99", "99 unread");

			payload = summary(100, true);
			await clickPageRefresh();
			await expectLabels("99", "99+ unread");
			await advanceVisibleNotificationPoll();
			expect(badgeText()).toBe("99+");
			expect(summaryText()).toBe("99+ unread");
		} finally {
			vi.useRealTimers();
		}
	});

	it("keeps a capped badge capped across read, dismiss, and a failed update, and leaves a world count on its own page", async () => {
		const fixture = participantFixture();
		const dismissed = noteFor("hnt_0", "Notice zero");
		const kept = noteFor("hnt_1", "Notice one");
		const payload = {
			unreadCount: 100,
			unreadCountCapped: true,
			notifications: [dismissed, kept],
			hasMore: false,
			nextOffset: 2,
		};
		let failPatch = false;
		const patches: Array<{ id: string; body: unknown }> = [];
		fixture.routes.set("GET /api/me/notifications", (_init, url) => okJson(
			url?.searchParams.get("scopeType") === "world" ? summary(4, false) : payload,
		));
		for (const id of ["hnt_0", "hnt_1"]) {
			fixture.routes.set(`PATCH /api/me/notifications/${id}`, (init) => {
				patches.push({ id, body: JSON.parse(String(init?.body)) });
				return failPatch ? errJson("server_error", "The notification was not updated.", 500) : okJson({ id });
			});
		}
		await openApp("/me/notifications");
		await expectLabels("99+", "99+ unread");

		const bell = findButton(box, "Notifications");
		expect(bell, "bell").toBeDefined();
		await act(async () => {
			bell!.click();
		});
		await flushUi();
		await click("Close notification");
		expect(patches.at(-1)).toEqual({ id: "hnt_0", body: { archive: true } });
		expect(badgeText()).toBe("99+");
		expect(summaryText()).toBe("99+ unread");
		await waitForUi(() => !box.textContent?.includes("Notice zero"));
		expect(box.textContent).not.toContain("Notice zero");
		expect(box.textContent).toContain("Notice one");

		failPatch = true;
		await click("Mark read");
		expect(patches.at(-1)).toEqual({ id: "hnt_1", body: { read: true } });
		expect(badgeText()).toBe("99+");
		expect(summaryText()).toBe("99+ unread");
		expect(findButton(box, "Mark read")).toBeDefined();

		failPatch = false;
		await click("Mark read");
		expect(badgeText()).toBe("99+");
		expect(summaryText()).toBe("99+ unread");
		expect(summaryText()).not.toBe("99 unread");

		await navigateTo("/w/primary?tab=notifications");
		await expectLabels("99+", "4 unread");
		expect(box.textContent).not.toContain("100 unread");
	});
});

describe("dismissed notification paging", () => {
	type Row = { id: string; title: string; readAt?: string; archived: boolean };

	function row(n: number, readAt?: string): Row {
		return { id: `hnt_${n}`, title: `Notice ${n}`, archived: false, ...(readAt ? { readAt } : {}) };
	}

	function titles(): string[] {
		return [...box.querySelectorAll(".notification-page-card .notification-title")].map((item) => item.textContent ?? "");
	}

	function summarySpans(): string[] {
		return [...box.querySelectorAll(".notification-page-summary span")].map((item) => item.textContent ?? "");
	}

	function badgeText(): string {
		return box.querySelector(".notify-badge")?.textContent ?? "";
	}

	function footerText(): string {
		return box.querySelector(".notification-page-footer")?.textContent ?? "";
	}

	function install(rows: Row[], options: {
		capped?: boolean;
		pageCap?: number;
		world?: { rows: Row[]; unreadCount: number; pageCap?: number };
	} = {}) {
		const fixture = participantFixture();
		const loads: Array<{ status: string; offset: number; scope: string; nextOffset: number }> = [];
		function page(source: Row[], offset: number, limit: number, unreadCount: number, capped: boolean) {
			const slice = source.slice(offset, offset + limit);
			const nextOffset = offset + slice.length;
			return {
				nextOffset,
				body: {
					unreadCount,
					unreadCountCapped: capped,
					hasMore: nextOffset < source.length,
					nextOffset,
					notifications: slice.map((item, index) => ({
						id: item.id,
						userId: "usr_alice",
						worldId: "wld_primary",
						eventKey: `evt_${item.id}`,
						notificationType: "thread_created",
						title: { lang: en, text: item.title },
						body: { lang: en, text: "Body" },
						urlPath: "/w/primary",
						createdAt: new Date(Date.parse(now) - (offset + index) * 1000).toISOString(),
						...(item.readAt ? { readAt: item.readAt } : {}),
					})),
				},
			};
		}
		fixture.routes.set("GET /api/me/notifications", (_init, url) => {
			const status = url?.searchParams.get("status") ?? "unread";
			const offset = Number(url?.searchParams.get("offset") ?? "0");
			const requested = Number(url?.searchParams.get("limit") ?? "50");
			const scope = url?.searchParams.get("scopeType") ?? "all";
			if (scope === "world") {
				const world = options.world;
				const source = (world?.rows ?? []).filter((item) => !item.archived && (status === "all" || !item.readAt));
				const served = page(source, offset, Math.min(requested, world?.pageCap ?? requested), world?.unreadCount ?? 0, false);
				loads.push({ status, offset, scope, nextOffset: served.nextOffset });
				return okJson(served.body);
			}
			const source = rows.filter((item) => !item.archived && (status === "all" || !item.readAt));
			const unreadCount = options.capped ? 100 : rows.filter((item) => !item.archived && !item.readAt).length;
			const served = page(source, offset, Math.min(requested, options.pageCap ?? requested), unreadCount, options.capped === true);
			loads.push({ status, offset, scope, nextOffset: served.nextOffset });
			return okJson(served.body);
		});
		for (const item of rows) {
			fixture.routes.set(`PATCH /api/me/notifications/${item.id}`, () => {
				item.archived = true;
				return okJson({ id: item.id });
			});
		}
		return { fixture, loads };
	}

	async function swipePageTitle(title: string): Promise<void> {
		const card = [...box.querySelectorAll(".notification-page-card")].find(
			(item) => item.querySelector(".notification-title")?.textContent === title,
		);
		const frame = card?.closest(".notification-swipe-frame");
		expect(frame, title).toBeInstanceOf(HTMLElement);
		const pointer = (type: string, x: number): PointerEvent => new PointerEvent(type, {
			bubbles: true,
			button: 0,
			buttons: type === "pointerup" ? 0 : 1,
			cancelable: true,
			clientX: x,
			clientY: 40,
			isPrimary: true,
			pointerId: 1,
			pointerType: "mouse",
		});
		await act(async () => {
			frame!.dispatchEvent(pointer("pointerdown", 300));
			frame!.dispatchEvent(pointer("pointermove", 120));
			frame!.dispatchEvent(pointer("pointerup", 120));
		});
		await flushUi();
	}

	async function openBell(): Promise<void> {
		const bell = findButton(box, "Notifications");
		expect(bell, "bell").toBeDefined();
		await act(async () => {
			bell!.click();
		});
		await flushUi();
	}

	it("loads the shifted row after dismissing the first loaded row on the page", async () => {
		const rows = Array.from({ length: 51 }, (_, index) => row(index + 1));
		const { loads } = install(rows);
		await openApp("/me/notifications");
		await waitForUi(() => summarySpans()[0] === "51 unread" && titles().at(-1) === "Notice 50");
		expect(summarySpans().slice(0, 3)).toEqual(["51 unread", "50 shown", "50 loaded"]);
		expect(titles()[0]).toBe("Notice 1");
		expect(titles()).not.toContain("Notice 51");
		expect(badgeText()).toBe("51");
		expect(footerText()).toContain("Load more");

		await swipePageTitle("Notice 1");
		expect(summarySpans().slice(0, 3)).toEqual(["50 unread", "49 shown", "49 loaded"]);
		expect(titles()).not.toContain("Notice 1");
		expect(badgeText()).toBe("50");
		expect(footerText()).toContain("Load more");

		await click("Load more");
		expect(loads.filter((item) => item.status === "all" && item.offset > 0).map((item) => item.offset)).toEqual([49]);
		expect(titles()).toContain("Notice 51");
		expect(titles()).not.toContain("Notice 1");
		expect(summarySpans().slice(0, 3)).toEqual(["50 unread", "50 shown", "50 loaded"]);
		expect(badgeText()).toBe("50");
	});

	it("loads the shifted row after dismissing the first loaded row from the bell", async () => {
		const rows = Array.from({ length: 51 }, (_, index) => row(index + 1));
		const { loads } = install(rows);
		await openApp("/me/notifications");
		await waitForUi(() => summarySpans()[0] === "51 unread" && titles().at(-1) === "Notice 50");
		expect(badgeText()).toBe("51");

		await openBell();
		await click("Close notification");
		await waitForUi(() => !titles().includes("Notice 1"));
		expect(titles()).not.toContain("Notice 1");
		expect(titles()).toContain("Notice 2");
		expect(summarySpans().slice(0, 3)).toEqual(["50 unread", "49 shown", "49 loaded"]);
		expect(badgeText()).toBe("50");
		expect(footerText()).toContain("Load more");

		await click("Load more");
		expect(loads.filter((item) => item.status === "all" && item.offset > 0).map((item) => item.offset)).toEqual([49]);
		expect(titles()).toContain("Notice 51");
		expect(summarySpans().slice(0, 3)).toEqual(["50 unread", "50 shown", "50 loaded"]);
		expect(badgeText()).toBe("50");
	});

	it("lowers the offset for a read row and leaves the unread count", async () => {
		const rows = [row(1), row(2, now), row(3)];
		const { loads } = install(rows, { pageCap: 2 });
		await openApp("/me/notifications");
		await waitForUi(() => titles().includes("Notice 2"));
		expect(summarySpans()[0]).toBe("2 unread");
		expect(badgeText()).toBe("2");
		expect(footerText()).toContain("Load more");

		await swipePageTitle("Notice 2");
		expect(summarySpans()[0]).toBe("2 unread");
		expect(badgeText()).toBe("2");
		expect(titles()).toEqual(["Notice 1"]);

		await click("Load more");
		expect(loads.filter((item) => item.status === "all" && item.offset > 0).map((item) => item.offset)).toEqual([1]);
		expect(titles()).toEqual(["Notice 1", "Notice 3"]);
		expect(summarySpans()[0]).toBe("2 unread");
		expect(badgeText()).toBe("2");
	});

	it("keeps Load more when every loaded row is dismissed and another page remains", async () => {
		const rows = [row(1), row(2), row(3)];
		install(rows, { pageCap: 2 });
		await openApp("/me/notifications");
		await waitForUi(() => titles().length === 2);
		expect(footerText()).toContain("Load more");

		await swipePageTitle("Notice 1");
		await swipePageTitle("Notice 2");
		expect(titles()).toEqual([]);
		expect(summarySpans()[0]).toBe("1 unread");
		expect(box.textContent).not.toContain("No notifications yet");
		expect(box.textContent).not.toContain("All loaded");
		expect(footerText()).toContain("Load more");

		await click("Load more");
		expect(titles()).toEqual(["Notice 3"]);
		expect(summarySpans()[0]).toBe("1 unread");
		expect(footerText()).toContain("All loaded");
	});

	it("keeps a capped count capped when a loaded row is dismissed", async () => {
		const rows = [row(1), row(2)];
		install(rows, { capped: true, pageCap: 1 });
		await openApp("/me/notifications");
		await waitForUi(() => summarySpans()[0] === "99+ unread" && titles().includes("Notice 1"));
		expect(badgeText()).toBe("99+");
		expect(footerText()).toContain("Load more");

		await swipePageTitle("Notice 1");
		expect(badgeText()).toBe("99+");
		expect(summarySpans()[0]).toBe("99+ unread");
		expect(titles()).toEqual([]);
		expect(footerText()).toContain("Load more");

		await click("Load more");
		expect(titles()).toEqual(["Notice 2"]);
		expect(badgeText()).toBe("99+");
		expect(summarySpans()[0]).toBe("99+ unread");
	});

	it("lowers the badge and the page by one when the page dismisses an unread row the bell has not loaded", async () => {
		const rows = Array.from({ length: 51 }, (_, index) => row(index + 1));
		install(rows);
		await openApp("/me/notifications");
		await waitForUi(() => summarySpans()[0] === "51 unread" && titles().includes("Notice 31") && badgeText() === "51");
		expect(badgeText()).toBe("51");
		expect(summarySpans()[0]).toBe("51 unread");
		expect(titles()).toContain("Notice 31");

		await swipePageTitle("Notice 31");
		expect(badgeText()).toBe("50");
		expect(summarySpans()[0]).toBe("50 unread");
		expect(titles()).not.toContain("Notice 31");
		expect(titles()).toContain("Notice 1");
		expect(titles()).toContain("Notice 50");
	});

	it("lowers the badge by one and leaves a mounted world list when the bell dismisses a row that list does not hold", async () => {
		const bell = [row(1), row(2)];
		const world = [row(101), row(102), row(103)];
		const { loads } = install(bell, { world: { rows: world, unreadCount: 3, pageCap: 2 } });
		await openApp("/w/primary?tab=notifications");
		await waitForUi(() =>
			summarySpans()[0] === "3 unread"
			&& titles().join("|") === "Notice 101|Notice 102"
			&& badgeText() === "2"
			&& footerText().includes("Load more"));
		const worldLoads = () => loads.filter((item) => item.scope === "world");
		expect(worldLoads().map((item) => item.offset)).toEqual([0]);
		const unchangedOffset = worldLoads()[0]?.nextOffset;
		expect(unchangedOffset).toBe(2);

		await openBell();
		const bellTitles = [...box.querySelectorAll(".notification-menu .notification-title")].map((item) => item.textContent ?? "");
		expect(bellTitles[0]).toBe("Notice 1");
		expect(titles()).not.toContain("Notice 1");
		expect(badgeText()).toBe("2");
		await click("Close notification");

		expect(badgeText()).toBe("1");
		expect(titles()).toEqual(["Notice 101", "Notice 102"]);
		expect(summarySpans()[0]).toBe("3 unread");
		expect(footerText()).toContain("Load more");

		await click("Load more");
		expect(worldLoads().filter((item) => item.offset > 0).map((item) => item.offset)).toEqual([unchangedOffset]);
		expect(titles()).toEqual(["Notice 101", "Notice 102", "Notice 103"]);
		expect(summarySpans()[0]).toBe("3 unread");
	});
});

describe("owner edit review regressions", () => {
	it.each(["owner projection behind", "owner projection current", "other tab"])(
		"keeps the participant draft across world handle changes (%s)", async (order) => {
			const { routes, primary, rows, scout } = participantFixture();
			const rename = holdResponse();
			const save = holdResponse();
			const renamedWorld = { ...primary, handle: "new-primary" };
			routes.set(`GET /api/me/worlds/${primary.id}`, () => okJson({ world: primary }));
			routes.set("PATCH /api/worlds/primary", () => rename.promise);
			const attempts: OwnerEdit[] = [];
			routes.set(`PATCH ${scoutDetailPath}`, init => {
				attempts.push(JSON.parse(String(init?.body)));
				return attempts.length === 1 ? save.promise : okJson({ bot: {
					...rows.get(scout.id), prompt: localizedText("Still typing", en),
				} });
			});
			if (order !== "other tab") {
				await openApp("/w/primary/edit");
				await waitForUi(() => Boolean(textareaWith(primary.description.text)));
				const handle = [...box.querySelectorAll<HTMLInputElement>("input")].find(input => input.value === primary.handle)!;
				await setControlValue(handle, renamedWorld.handle);
				await click("Save changes");
				await navigateTo(scoutEditPath);
			} else await openApp(scoutEditPath);
			await waitForUi(() => Boolean(textareaWith(scout.shortBio.text)));
			await setControlValue(textareaWith(scout.shortBio.text)!, "Saved bio");
			const saved = { ...scout, homeWorldHandle: renamedWorld.handle, shortBio: localizedText("Saved bio", en) };
			if (order !== "other tab") await rename.resolve(okJson({ world: renamedWorld }));
			await click("Save changes");
			await setControlValue(textareaWith(scout.prompt!.text)!, "Still typing");
			rows.set(scout.id, saved);
			await save.resolve(okJson({ bot: order === "owner projection behind" ? { ...saved, homeWorldHandle: scout.homeWorldHandle } : saved }));
			await flushUi();
			expect(location.pathname).toBe(scoutEditPath);
			expect(textareaWith("Saved bio")).toBeDefined();
			expect(textareaWith("Still typing")).toBeDefined();
			await click("Save changes");
			expect(attempts.map(attempt => attempt.changes)).toEqual([{ shortBio: "Saved bio" }, { prompt: "Still typing" }]);
			expect(attempts[1]?.id).toBe(scout.id);
		},
	);

	it.each(["participant", "owner", "world"])("keeps the draft when a reused address returns a different %s", async (kind) => {
		const { routes, scout } = participantFixture();
		await openApp(scoutEditPath);
		await waitForUi(() => Boolean(textareaWith(scout.shortBio.text)));
		await setControlValue(textareaWith(scout.shortBio.text)!, "Local draft");
		const replacement = {
			...scout,
			...(kind === "participant" ? { id: "bot_replacement" }
				: kind === "owner" ? { ownerUserId: "usr_replacement" } : { homeWorldId: "wld_replacement" }),
			displayName: localizedText("Replacement participant", en),
		};
		routes.set(`GET ${scoutPublicPath}`, () => okJson({ bot: ownerPublicDetail(replacement) }));
		await click("Refresh");
		await flushUi();
		expect(location.pathname).toBe(scoutEditPath);
		expect(textareaWith("Local draft")).toBeDefined();
		expect(box.textContent).not.toContain("Replacement participant");
	});

	it.each(["primary", "second"])("keeps a later draft on /w/%s/edit after a late world rename", async (nextHandle) => {
		const { routes, primary, second, requests } = participantFixture();
		for (const world of [primary, second]) routes.set(`GET /api/me/worlds/${world.id}`, () => okJson({ world }));
		const nextWorld = nextHandle === "primary" ? primary : second;
		const pending = holdResponse();
		routes.set("PATCH /api/worlds/primary", () => pending.promise);
		await openApp("/w/primary/edit");
		await waitForUi(() => Boolean(textareaWith(primary.description.text)));
		const handle = [...box.querySelectorAll<HTMLInputElement>("input")].find(input => input.value === "primary")!;
		await setControlValue(handle, "new-primary");
		await click("Save changes");
		await navigateTo("/");
		await navigateTo(`/w/${nextHandle}/edit`);
		await waitForUi(() => Boolean(textareaWith(nextWorld.description.text)));
		await setControlValue(textareaWith(nextWorld.description.text)!, "Later world draft");
		await pending.resolve(okJson({ world: { ...primary, handle: "new-primary" } }));
		await flushUi();
		expect(location.pathname).toBe(`/w/${nextHandle}/edit`);
		expect(textareaWith("Later world draft")).toBeDefined();
		const canonicalHandle = nextHandle === "primary" ? "new-primary" : nextHandle;
		const savePath = `PATCH /api/worlds/${canonicalHandle}`;
		routes.set(savePath, () => okJson({ world: {
			...nextWorld, handle: canonicalHandle, description: localizedText("Later world draft", en),
		} }));
		await click("Save changes");
		expect(requests).toContain(savePath);
	});

	it("keeps an avatar dialog open on the current edit page after a rename", async () => {
		const { routes, primary } = participantFixture();
		routes.set(`GET /api/me/worlds/${primary.id}`, () => okJson({ world: primary }));
		const pending = holdResponse();
		routes.set("PATCH /api/worlds/primary", () => pending.promise);
		await openApp("/w/primary/edit");
		const uploadAvatar = () => box.querySelector<HTMLButtonElement>("button[title='Upload avatar']");
		await waitForUi(() => uploadAvatar()?.disabled === false);
		const handle = [...box.querySelectorAll<HTMLInputElement>("input")].find(input => input.value === "primary")!;
		await setControlValue(handle, "new-primary");
		await click("Save changes");
		expect(uploadAvatar()?.disabled).toBe(false);
		await act(async () => uploadAvatar()!.click());
		const avatarUrl = () => document.querySelector<HTMLInputElement>('[aria-modal="true"] input[placeholder="https://example.com/avatar.png"]');
		await setControlValue(avatarUrl()!, "https://example.com/draft.png");
		await pending.resolve(okJson({ world: { ...primary, handle: "new-primary" } }));
		await flushUi();
		expect(location.pathname).toBe("/w/primary/edit");
		expect(avatarUrl()?.value).toBe("https://example.com/draft.png");
	});

	it("loads private profile fields and expectations into a draft with a name edit", async () => {
		const { alice, routes } = participantFixture();
		await openApp("/me/bots");
		const pending = holdResponse();
		routes.set("GET /api/me/profile", () => pending.promise);
		await navigateTo("/me/profile");
		const nameInput = () => [...box.querySelectorAll<HTMLInputElement>("input")].find(input => input.value === "Alice");
		await waitForUi(() => Boolean(nameInput()));
		const name = nameInput()!;
		await setControlValue(name, "Alice changed");
		await pending.resolve(okJson({ profile: {
			...alice, createdAt: now, updatedAt: now,
			inferenceSettings: { translation: { enabled: true, prompt: localizedText("Saved translation", en) } },
		} }));
		await flushUi();

		const attempts: OwnerEdit[] = [];
		routes.set("PATCH /api/me/profile", init => {
			attempts.push(JSON.parse(String(init?.body)));
			return outage();
		});
		const translationEnabled = box.querySelector<HTMLInputElement>(".checkbox-line input")!;
		expect(translationEnabled.checked).toBe(true);
		await act(async () => translationEnabled.click());
		await setControlValue(textareaWith("Saved translation")!, "Replacement translation");
		await click("Save profile");
		expect(name.value).toBe("Alice changed");
		expect(attempts[0]).toMatchObject({
			changes: {
				displayName: "Alice changed", "inferenceSettings.translation.enabled": false,
				"inferenceSettings.translation.prompt": "Replacement translation",
			},
			expected: {
				displayName: "Alice", "inferenceSettings.translation.enabled": true,
				"inferenceSettings.translation.prompt": "Saved translation",
			},
		});
	});

	it("sends the original text as an edit after a conflict shows a new base", async () => {
		const { scout, routes } = participantFixture();
		const original = scout.prompt!.text;
		const attempts: OwnerEdit[] = [];
		routes.set(`PATCH ${scoutDetailPath}`, init => {
			attempts.push(JSON.parse(String(init?.body)));
			return attempts.length === 1 ? Response.json({
				ok: false, error: "conflict", message: "Changed",
				details: { editCause: "changed", editConflicts: { prompt: "Third party" } },
			}, { status: 409 }) : okJson({ bot: scout });
		});
		await openApp(scoutEditPath);
		await waitForUi(() => Boolean(textareaWith(original)));
		await setControlValue(textareaWith(original)!, "My prompt");
		await click("Save changes");
		await setControlValue(textareaWith("My prompt")!, original);
		await setControlValue(textareaWith(scout.shortBio.text)!, "Changed bio");
		await click("Save changes");
		expect(attempts[1]).toMatchObject({
			changes: { prompt: original, shortBio: "Changed bio" },
			expected: { prompt: "Third party" },
		});
	});
});
