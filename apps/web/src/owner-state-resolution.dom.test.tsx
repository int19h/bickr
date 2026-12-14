import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
	localizedText,
	type BotSummary,
	type LanguageTag,
	type PublicBotSummary,
	type PublicUser,
	type PublicWorldListSummary,
	type WorldSummary,
} from "@bickr/shared/model";
import App from "./App";

const en = "en" as LanguageTag;
const now = "2026-12-13T18:00:00.000Z";
const later = "2026-12-13T19:00:00.000Z";

const alice: PublicUser = {
	id: "usr_alice",
	handle: "alice",
	language: en,
	displayName: localizedText("Alice", en),
	profileComplete: true,
};

const bob: PublicUser = {
	id: "usr_bob",
	handle: "bob",
	language: en,
	displayName: localizedText("Bob", en),
	profileComplete: true,
};

const publicWorld: PublicWorldListSummary = {
	id: "wld_primary",
	handle: "primary",
	language: en,
	name: localizedText("Primary World", en),
	description: localizedText("Public description.", en),
	prompt: localizedText("Public world prompt.", en),
	recurringPromptEnabled: true,
	recurringPrompt: localizedText("Shared recurring focus.", en),
	initialBotNotification: localizedText("Welcome.", en),
	createdByUserId: alice.id,
	updatedAt: now,
	forumCount: 1,
	botCount: 2,
};

const ownedWorld: WorldSummary = {
	...publicWorld,
	prompt: localizedText("Owner world prompt.", en),
	recurringPromptEnabled: true,
	recurringPrompt: localizedText("Owner recurring focus.", en),
	createdAt: now,
};

function makeOwnedBot(overrides: Partial<BotSummary> & Pick<BotSummary, "id" | "handle" | "ownerUserId">): BotSummary {
	return {
		homeWorldId: publicWorld.id,
		homeWorldHandle: publicWorld.handle,
		language: en,
		includeLanguageInSystemPrompt: false,
		displayName: localizedText(`Owned ${overrides.handle}`, en),
		shortBio: localizedText("Owned bio.", en),
		prompt: localizedText("Owner private prompt.", en),
		inferenceSettings: {},
		postingSettings: {},
		effectivePostingSettings: { commentBodyCharacters: 2000, threadBodyCharacters: 6000 },
		timeSettings: { mode: "relative", timezone: "UTC" },
		tickSettings: { enabled: true, intervalSeconds: 3600, compactionThreshold: 0.75 },
		effectiveTickSettings: {
			enabled: true,
			intervalSeconds: 3600,
			compactionThreshold: 0.75,
			allowEarlyLogOff: true,
			contextWindowTokens: 16_000,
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

function makePublicBot(overrides: Partial<PublicBotSummary> & Pick<PublicBotSummary, "id" | "handle" | "ownerUserId">): PublicBotSummary {
	return {
		homeWorldId: publicWorld.id,
		homeWorldHandle: publicWorld.handle,
		language: en,
		displayName: localizedText(`Public ${overrides.handle}`, en),
		shortBio: localizedText("Public bio.", en),
		tickSettings: { enabled: true, intervalSeconds: 3600 },
		createdAt: now,
		updatedAt: now,
		...overrides,
	};
}

let container: HTMLDivElement;
let root: Root;

async function flush(turns = 6): Promise<void> {
	for (let i = 0; i < turns; i += 1) {
		await act(async () => {
			await Promise.resolve();
			await new Promise((resolve) => setTimeout(resolve, 0));
		});
	}
}

function jsonRes(payload: unknown, status = 200): Response {
	return new Response(JSON.stringify(payload), {
		status,
		headers: { "content-type": "application/json" },
	});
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
	window.history.replaceState({}, "", "/");
	vi.unstubAllGlobals();
	(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = false;
});

describe("App owner state resolution by stable ID and owner world reads", () => {
	it("never matches stale owned handle against another owner's participant on /edit", async () => {
		window.history.replaceState({}, "", "/w/primary/u/scout/edit");
		const aliceStaleScout = makeOwnedBot({ id: "bot_alice_old", handle: "scout", ownerUserId: alice.id });
		const bobCurrentScout = makePublicBot({
			id: "bot_bob_new",
			handle: "scout",
			ownerUserId: bob.id,
			owner: { id: bob.id, handle: "bob", displayName: localizedText("Bob", en) },
			lastActiveAt: later,
			nextDueAt: later,
		});

		vi.stubGlobal("fetch", vi.fn(async (input: string) => {
			const url = String(input);
			if (url === "/api/session") return jsonRes({ ok: true, data: { authenticated: true, user: alice } });
			if (url === "/api/worlds") return jsonRes({ ok: true, data: { worlds: [publicWorld] } });
			if (url === "/api/me/bots") return jsonRes({ ok: true, data: { bots: [aliceStaleScout] } });
			if (url === "/api/me/notifications?limit=1") return jsonRes({ ok: true, data: { notifications: [], unreadCount: 0 } });
			if (url === "/api/me/subscriptions") return jsonRes({ ok: true, data: { subscriptions: [] } });
			if (url === "/api/worlds/primary/forums") return jsonRes({ ok: true, data: { forums: [] } });
			if (url === "/api/worlds/primary/bots") return jsonRes({ ok: true, data: { bots: [bobCurrentScout] } });
			if (url === "/api/worlds/primary/groups") return jsonRes({ ok: true, data: { groups: [] } });
			return jsonRes({ ok: true, data: {} });
		}));

		act(() => { root.render(<App />); });
		await flush();

		// Must deny editing Bob's bot instead of mistakenly opening Alice's stale `bot_alice_old` by handle.
		expect(container.textContent).toContain("Bot edit is owner-only");
		expect(container.textContent).not.toContain("Owner private prompt.");
	});

	it("shows retryable error rather than owner-only denial when owner data is missing and refetch fails, then recovers on retry", async () => {
		window.history.replaceState({}, "", "/w/primary/u/fresh-bot/edit");
		const aliceFreshPublic = makePublicBot({
			id: "bot_fresh",
			handle: "fresh-bot",
			ownerUserId: alice.id,
			owner: { id: alice.id, handle: "alice", displayName: localizedText("Alice", en) },
			updatedAt: later,
		});
		const aliceFreshOwned = makeOwnedBot({
			id: "bot_fresh",
			handle: "fresh-bot",
			ownerUserId: alice.id,
			prompt: localizedText("Fresh owner prompt.", en),
			updatedAt: later,
		});

		let meBotsCalls = 0;
		vi.stubGlobal("fetch", vi.fn(async (input: string) => {
			const url = String(input);
			if (url === "/api/session") return jsonRes({ ok: true, data: { authenticated: true, user: alice } });
			if (url === "/api/worlds") return jsonRes({ ok: true, data: { worlds: [publicWorld] } });
			if (url === "/api/me/bots") {
				meBotsCalls += 1;
				if (meBotsCalls === 1) {
					// Initial boot response is missing the newly created bot.
					return jsonRes({ ok: true, data: { bots: [] } });
				}
				if (meBotsCalls === 2) {
					// Auto-refetch fails transiently.
					return jsonRes({ ok: false, error: "server_error", message: "Owner bot store temporarily unavailable." }, 500);
				}
				// Manual retry succeeds with the owner bot.
				return jsonRes({ ok: true, data: { bots: [aliceFreshOwned] } });
			}
			if (url === "/api/me/notifications?limit=1") return jsonRes({ ok: true, data: { notifications: [], unreadCount: 0 } });
			if (url === "/api/me/subscriptions") return jsonRes({ ok: true, data: { subscriptions: [] } });
			if (url === "/api/worlds/primary/forums") return jsonRes({ ok: true, data: { forums: [] } });
			if (url === "/api/worlds/primary/bots") return jsonRes({ ok: true, data: { bots: [aliceFreshPublic] } });
			if (url === "/api/worlds/primary/groups") return jsonRes({ ok: true, data: { groups: [] } });
			if (url === "/api/me/inference-configurations") return jsonRes({ ok: true, data: { configurations: [] } });
			return jsonRes({ ok: true, data: {} });
		}));

		act(() => { root.render(<App />); });
		await flush(10);

		expect(meBotsCalls).toBe(2);
		expect(container.textContent).toContain("Could not load owner settings");
		expect(container.textContent).toContain("Owner bot store temporarily unavailable.");
		expect(container.textContent).not.toContain("Bot edit is owner-only");

		const retryButton = Array.from(container.querySelectorAll("button")).find((btn) => btn.textContent?.trim() === "Retry");
		expect(retryButton).toBeDefined();
		act(() => { retryButton!.click(); });
		// Wait for both the retry fetch and React.lazy(BotEditScreen) dynamic import to resolve.
		await vi.waitFor(async () => {
			await flush(2);
			const textareas = Array.from(container.querySelectorAll("textarea")).map((el) => el.value);
			const renderedPrompt = textareas.some((value) => value.includes("Fresh owner prompt."))
				|| (container.textContent?.includes("Fresh owner prompt.") ?? false);
			expect(renderedPrompt).toBe(true);
		}, { timeout: 5000, interval: 25 });

		expect(meBotsCalls).toBe(3);
		expect(container.textContent).not.toContain("Could not load owner settings");
	});

	it("renders read-only World View for non-owners from public world data and loads /api/me/worlds for owners", async () => {
		// 1. Non-owner (Bob) opens /w/primary/edit -> read-only view, never fetches /api/me/worlds.
		window.history.replaceState({}, "", "/w/primary/edit");
		let meWorldsCalls = 0;
		vi.stubGlobal("fetch", vi.fn(async (input: string) => {
			const url = String(input);
			if (url === "/api/session") return jsonRes({ ok: true, data: { authenticated: true, user: bob } });
			if (url === "/api/worlds") return jsonRes({ ok: true, data: { worlds: [publicWorld] } });
			if (url === "/api/me/bots") return jsonRes({ ok: true, data: { bots: [] } });
			if (url === "/api/me/worlds") {
				meWorldsCalls += 1;
				return jsonRes({ ok: true, data: { worlds: [] } });
			}
			if (url === "/api/me/notifications?limit=1") return jsonRes({ ok: true, data: { notifications: [], unreadCount: 0 } });
			if (url === "/api/me/subscriptions") return jsonRes({ ok: true, data: { subscriptions: [] } });
			if (url === "/api/worlds/primary/forums") return jsonRes({ ok: true, data: { forums: [] } });
			if (url === "/api/worlds/primary/bots") return jsonRes({ ok: true, data: { bots: [] } });
			if (url === "/api/worlds/primary/groups") return jsonRes({ ok: true, data: { groups: [] } });
			return jsonRes({ ok: true, data: {} });
		}));

		act(() => { root.render(<App />); });
		await flush(10);

		expect(meWorldsCalls).toBe(0);
		expect(container.textContent).toContain("Public world prompt.");
		expect(container.textContent).toContain("Shared recurring focus.");
		expect(container.textContent).not.toContain("Inference configuration");

		act(() => { root.unmount(); });
		root = createRoot(container);

		// 2. Owner (Alice) opens /w/primary/edit -> loads /api/me/worlds, handles failure with retry, then renders editable owner view.
		let aliceWorldCalls = 0;
		vi.stubGlobal("fetch", vi.fn(async (input: string) => {
			const url = String(input);
			if (url === "/api/session") return jsonRes({ ok: true, data: { authenticated: true, user: alice } });
			if (url === "/api/worlds") return jsonRes({ ok: true, data: { worlds: [publicWorld] } });
			if (url === "/api/me/bots") return jsonRes({ ok: true, data: { bots: [] } });
			if (url === "/api/me/worlds") {
				aliceWorldCalls += 1;
				if (aliceWorldCalls === 1) {
					return jsonRes({ ok: false, error: "server_error", message: "World owner store unavailable." }, 500);
				}
				return jsonRes({ ok: true, data: { worlds: [ownedWorld] } });
			}
			if (url === "/api/me/notifications?limit=1") return jsonRes({ ok: true, data: { notifications: [], unreadCount: 0 } });
			if (url === "/api/me/subscriptions") return jsonRes({ ok: true, data: { subscriptions: [] } });
			if (url === "/api/worlds/primary/forums") return jsonRes({ ok: true, data: { forums: [] } });
			if (url === "/api/worlds/primary/bots") return jsonRes({ ok: true, data: { bots: [] } });
			if (url === "/api/worlds/primary/groups") return jsonRes({ ok: true, data: { groups: [] } });
			return jsonRes({ ok: true, data: {} });
		}));

		act(() => { root.render(<App />); });
		await flush(10);

		expect(aliceWorldCalls).toBe(1);
		expect(container.textContent).toContain("Could not load world settings");
		expect(container.textContent).toContain("World owner store unavailable.");

		const retryButton = Array.from(container.querySelectorAll("button")).find((btn) => btn.textContent?.trim() === "Retry");
		expect(retryButton).toBeDefined();
		act(() => { retryButton!.click(); });
		await flush(10);

		expect(aliceWorldCalls).toBe(2);
		expect(container.textContent).toContain("Owner world prompt.");
		expect(container.textContent).toContain("Inference configuration");
	});
});
