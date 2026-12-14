import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
	includePublicWorldPrompts,
	localizedText,
	publicWorldListSummary,
	type BotSummary,
	type LanguageTag,
	type PublicBotSummary,
	type PublicUser,
	type PublicWorldListSummary,
	type WorldSummary,
} from "@bickr/shared/model";
import { WorldDetail } from "./screens/worlds/world-detail";
import App from "./App";

const en = "en" as LanguageTag;
const earlier = "2026-12-13T17:00:00.000Z";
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

const ownedWorld: WorldSummary = {
	id: "wld_primary",
	handle: "primary",
	language: en,
	name: localizedText("Primary World", en),
	description: localizedText("Public description.", en),
	prompt: localizedText("Owner world prompt.", en),
	recurringPromptEnabled: true,
	recurringPrompt: localizedText("Owner recurring focus.", en),
	initialBotNotification: localizedText("Welcome.", en),
	createdByUserId: alice.id,
	createdAt: now,
	updatedAt: now,
};

const publicWorld: PublicWorldListSummary = publicWorldListSummary(
	{
		...ownedWorld,
		prompt: localizedText("Public world prompt.", en),
		recurringPrompt: localizedText("Shared recurring focus.", en),
	},
	{ forumCount: 1, botCount: 2 },
);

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

function findButton(label: string): HTMLButtonElement | undefined {
	return Array.from(container.querySelectorAll("button")).find((btn) => btn.textContent?.trim() === label);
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

describe("App authoritative owner state, world detail list resilience, and external rename handling", () => {
	it("resolves owner bot screens from a fresh /api/me/bots read without waiting for the public list", async () => {
		// 1. Handle reassigned away from Alice: while /api/me/bots is in flight -> Loading; once /api/me/bots
		//    returns [] -> owner-only immediately, even while /api/worlds/primary/bots is still pending.
		window.history.replaceState({}, "", "/w/primary/u/scout/edit");
		let releaseOwnerBots!: () => void;
		const ownerBotsGate = new Promise<void>((resolve) => {
			releaseOwnerBots = resolve;
		});
		const neverResolvingPublicBots = new Promise<Response>(() => undefined);

		vi.stubGlobal("fetch", vi.fn(async (input: string) => {
			const url = String(input);
			if (url === "/api/session") return jsonRes({ ok: true, data: { authenticated: true, user: alice } });
			if (url === "/api/worlds") return jsonRes({ ok: true, data: { worlds: [publicWorld] } });
			if (url === "/api/me/bots") {
				await ownerBotsGate;
				return jsonRes({ ok: true, data: { bots: [] } });
			}
			if (url === "/api/me/notifications?limit=1") return jsonRes({ ok: true, data: { notifications: [], unreadCount: 0 } });
			if (url === "/api/me/subscriptions") return jsonRes({ ok: true, data: { subscriptions: [] } });
			if (url === "/api/worlds/primary/forums") return jsonRes({ ok: true, data: { forums: [] } });
			if (url === "/api/worlds/primary/bots") return neverResolvingPublicBots;
			if (url === "/api/worlds/primary/groups") return jsonRes({ ok: true, data: { groups: [] } });
			return jsonRes({ ok: true, data: {} });
		}));

		act(() => { root.render(<App />); });
		await flush(8);

		expect(container.textContent).toContain("Loading owner settings");
		expect(container.textContent).not.toContain("Owner private prompt.");

		releaseOwnerBots();
		await flush(8);

		expect(container.textContent).toContain("Bot edit is owner-only");
		expect(container.textContent).not.toContain("Owner private prompt.");

		act(() => { root.unmount(); });
		root = createRoot(container);

		// 2. Alice owns scout: editor opens from /api/me/bots even when /api/worlds/primary/bots returns 500.
		const aliceScout = makeOwnedBot({ id: "bot_alice_scout", handle: "scout", ownerUserId: alice.id });
		vi.stubGlobal("fetch", vi.fn(async (input: string) => {
			const url = String(input);
			if (url === "/api/session") return jsonRes({ ok: true, data: { authenticated: true, user: alice } });
			if (url === "/api/worlds") return jsonRes({ ok: true, data: { worlds: [publicWorld] } });
			if (url === "/api/me/bots") return jsonRes({ ok: true, data: { bots: [aliceScout] } });
			if (url === "/api/me/notifications?limit=1") return jsonRes({ ok: true, data: { notifications: [], unreadCount: 0 } });
			if (url === "/api/me/subscriptions") return jsonRes({ ok: true, data: { subscriptions: [] } });
			if (url === "/api/worlds/primary/forums") return jsonRes({ ok: true, data: { forums: [] } });
			if (url === "/api/worlds/primary/bots") {
				return jsonRes({ ok: false, error: "server_error", message: "Public list failed." }, 500);
			}
			if (url === "/api/worlds/primary/groups") return jsonRes({ ok: true, data: { groups: [] } });
			if (url === "/api/me/inference-configurations") return jsonRes({ ok: true, data: { configurations: [] } });
			return jsonRes({ ok: true, data: {} });
		}));

		act(() => { root.render(<App />); });
		await vi.waitFor(async () => {
			await flush(2);
			const textareas = Array.from(container.querySelectorAll("textarea")).map((el) => el.value);
			expect(textareas.some((value) => value.includes("Owner private prompt."))).toBe(true);
		}, { timeout: 5000, interval: 25 });
	});

	it("re-fetches /api/me/bots on return visits in the same world and drops earlier-visit responses", async () => {
		window.history.replaceState({}, "", "/w/primary/u/scout/edit");
		const aliceOldScout = makeOwnedBot({ id: "bot_alice_old", handle: "scout", ownerUserId: alice.id });

		let releaseVisit1!: () => void;
		const visit1Gate = new Promise<void>((resolve) => {
			releaseVisit1 = resolve;
		});
		let meBotsCalls = 0;

		vi.stubGlobal("fetch", vi.fn(async (input: string) => {
			const url = String(input);
			if (url === "/api/session") return jsonRes({ ok: true, data: { authenticated: true, user: alice } });
			if (url === "/api/worlds") return jsonRes({ ok: true, data: { worlds: [publicWorld] } });
			if (url === "/api/me/bots") {
				meBotsCalls += 1;
				if (meBotsCalls === 1) {
					await visit1Gate;
					return jsonRes({ ok: true, data: { bots: [aliceOldScout] } });
				}
				// Visit 2 sees that Alice no longer owns u/scout in w/primary.
				return jsonRes({ ok: true, data: { bots: [] } });
			}
			if (url === "/api/me/notifications?limit=1") return jsonRes({ ok: true, data: { notifications: [], unreadCount: 0 } });
			if (url === "/api/me/subscriptions") return jsonRes({ ok: true, data: { subscriptions: [] } });
			if (url === "/api/worlds/primary/forums") return jsonRes({ ok: true, data: { forums: [] } });
			if (url === "/api/worlds/primary/bots") return jsonRes({ ok: true, data: { bots: [] } });
			if (url === "/api/worlds/primary/groups") return jsonRes({ ok: true, data: { groups: [] } });
			return jsonRes({ ok: true, data: {} });
		}));

		act(() => { root.render(<App />); });
		await flush(8);
		expect(meBotsCalls).toBe(1);
		expect(container.textContent).toContain("Loading owner settings");

		// Leave to /w/primary, then return to /w/primary/u/scout/edit before visit 1 resolves.
		act(() => {
			window.history.pushState({}, "", "/w/primary");
			window.dispatchEvent(new PopStateEvent("popstate"));
		});
		await flush(4);
		act(() => {
			window.history.pushState({}, "", "/w/primary/u/scout/edit");
			window.dispatchEvent(new PopStateEvent("popstate"));
		});
		await flush(8);

		expect(meBotsCalls).toBe(2);
		expect(container.textContent).toContain("Bot edit is owner-only");

		// Now release visit 1's stale response carrying aliceOldScout: it must be dropped!
		releaseVisit1();
		await flush(8);

		expect(container.textContent).toContain("Bot edit is owner-only");
		expect(container.textContent).not.toContain("Owner private prompt.");
	});

	it("shows Participant not found on an empty public list instead of a blank page", async () => {
		window.history.replaceState({}, "", "/w/primary/u/missing");
		vi.stubGlobal("fetch", vi.fn(async (input: string) => {
			const url = String(input);
			if (url === "/api/session") return jsonRes({ ok: true, data: { authenticated: false, user: null } });
			if (url === "/api/worlds") return jsonRes({ ok: true, data: { worlds: [publicWorld] } });
			if (url === "/api/worlds/primary/forums") return jsonRes({ ok: true, data: { forums: [] } });
			if (url === "/api/worlds/primary/bots") return jsonRes({ ok: true, data: { bots: [] } });
			return jsonRes({ ok: true, data: {} });
		}));

		act(() => { root.render(<App />); });
		await flush(8);

		expect(container.textContent).toContain("Participant not found");
		expect(container.textContent).toContain("Could not find u/missing in w/primary.");
	});

	it("shows Retry when /api/me/bots fails even if the public list succeeds, then recovers on Retry", async () => {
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
			updatedAt: now,
		});

		let meBotsCalls = 0;
		vi.stubGlobal("fetch", vi.fn(async (input: string) => {
			const url = String(input);
			if (url === "/api/session") return jsonRes({ ok: true, data: { authenticated: true, user: alice } });
			if (url === "/api/worlds") return jsonRes({ ok: true, data: { worlds: [publicWorld] } });
			if (url === "/api/me/bots") {
				meBotsCalls += 1;
				if (meBotsCalls === 1) {
					return jsonRes({ ok: false, error: "server_error", message: "Owner bot store temporarily unavailable." }, 500);
				}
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

		expect(meBotsCalls).toBe(1);
		expect(container.textContent).toContain("Could not load owner settings");
		expect(container.textContent).toContain("Owner bot store temporarily unavailable.");
		expect(container.textContent).not.toContain("Bot edit is owner-only");

		const retryButton = findButton("Retry");
		expect(retryButton).toBeDefined();
		act(() => { retryButton!.click(); });
		await vi.waitFor(async () => {
			await flush(2);
			const textareas = Array.from(container.querySelectorAll("textarea")).map((el) => el.value);
			expect(textareas.some((value) => value.includes("Fresh owner prompt."))).toBe(true);
		}, { timeout: 5000, interval: 25 });

		// Succeeds even though aliceFreshOwned.updatedAt (now) differs from aliceFreshPublic.updatedAt (later).
		expect(meBotsCalls).toBe(2);
		expect(container.textContent).not.toContain("Could not load owner settings");
	});

	it("renders read-only World View for non-owners, allows lagged owner world reads, follows external world renames, and handles 401 as session change", async () => {
		// 1. Non-owner (Bob) opens /w/primary/edit -> read-only view, never fetches /api/me/worlds/*.
		window.history.replaceState({}, "", "/w/primary/edit");
		let meWorldCalls = 0;
		vi.stubGlobal("fetch", vi.fn(async (input: string) => {
			const url = String(input);
			if (url === "/api/session") return jsonRes({ ok: true, data: { authenticated: true, user: bob } });
			if (url === "/api/worlds") return jsonRes({ ok: true, data: { worlds: [publicWorld] } });
			if (url === "/api/me/bots") return jsonRes({ ok: true, data: { bots: [] } });
			if (url.startsWith("/api/me/worlds")) {
				meWorldCalls += 1;
				return jsonRes({ ok: true, data: { world: ownedWorld } });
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

		expect(meWorldCalls).toBe(0);
		if (includePublicWorldPrompts) {
			expect(container.textContent).toContain("Public world prompt.");
			expect(container.textContent).toContain("Shared recurring focus.");
		} else {
			expect(container.textContent).not.toContain("Public world prompt.");
		}
		expect(container.textContent).not.toContain("Inference configuration");

		act(() => { root.unmount(); });
		root = createRoot(container);

		// 2. Owner (Alice) opens /w/primary/edit:
		//    - First GET /api/me/worlds/wld_primary fails with 503 -> Retry.
		//    - Retry succeeds with an older updatedAt (KV lag must NOT lock owner out!) AND an external rename to "changed".
		//    - Client follows wld_primary to /w/changed/edit, keeps editor mounted, and saves through /api/worlds/changed.
		const renamedOwnedWorld: WorldSummary = {
			...ownedWorld,
			handle: "changed",
			updatedAt: earlier,
		};
		const renamedPublicWorld: PublicWorldListSummary = publicWorldListSummary(renamedOwnedWorld, { forumCount: 1, botCount: 0 });
		let aliceWorldCalls = 0;
		let worldsCalls = 0;
		const seenUrls: string[] = [];
		const patchUrls: string[] = [];

		vi.stubGlobal("fetch", vi.fn(async (input: string, init?: RequestInit) => {
			const url = String(input);
			const method = init?.method ?? "GET";
			seenUrls.push(`${method} ${url}`);
			if (method === "PATCH" && url.startsWith("/api/worlds/")) {
				patchUrls.push(url);
				return jsonRes({ ok: true, data: { world: { ...renamedOwnedWorld, name: localizedText("Saved Name", en) } } });
			}
			if (url === "/api/session") return jsonRes({ ok: true, data: { authenticated: true, user: alice } });
			if (url === "/api/worlds") {
				worldsCalls += 1;
				return jsonRes({ ok: true, data: { worlds: worldsCalls === 1 ? [publicWorld] : [renamedPublicWorld] } });
			}
			if (url === "/api/me/bots") return jsonRes({ ok: true, data: { bots: [] } });
			if (url === "/api/me/worlds/wld_primary") {
				aliceWorldCalls += 1;
				if (aliceWorldCalls === 1) {
					return jsonRes({ ok: false, error: "world_record_unavailable", message: "World owner store unavailable." }, 503);
				}
				return jsonRes({ ok: true, data: { world: renamedOwnedWorld } });
			}
			if (url === "/api/me/notifications?limit=1") return jsonRes({ ok: true, data: { notifications: [], unreadCount: 0 } });
			if (url === "/api/me/subscriptions") return jsonRes({ ok: true, data: { subscriptions: [] } });
			if (url.endsWith("/forums")) return jsonRes({ ok: true, data: { forums: [] } });
			if (url.endsWith("/bots")) return jsonRes({ ok: true, data: { bots: [] } });
			if (url.endsWith("/groups")) return jsonRes({ ok: true, data: { groups: [] } });
			return jsonRes({ ok: true, data: {} });
		}));

		act(() => { root.render(<App />); });
		await flush(10);

		expect(seenUrls).not.toContain("GET /api/me/worlds");
		expect(aliceWorldCalls).toBe(1);
		expect(container.textContent).toContain("Could not load world settings");
		expect(container.textContent).toContain("World owner store unavailable.");

		const retryButton = findButton("Retry");
		expect(retryButton).toBeDefined();
		act(() => { retryButton!.click(); });
		await flush(10);

		expect(aliceWorldCalls).toBe(2);
		expect(window.location.pathname).toBe("/w/changed/edit");
		expect(container.textContent).toContain("Owner world prompt.");
		expect(container.textContent).toContain("Inference configuration");

		// Saving must target the owner record's current handle ("changed"), never the old "primary" handle.
		const nameInput = Array.from(container.querySelectorAll("input")).find((el) => el.value === "Primary World");
		expect(nameInput).toBeDefined();
		act(() => {
			const setter = Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value")!.set!;
			setter.call(nameInput!, "Saved Name");
			nameInput!.dispatchEvent(new Event("input", { bubbles: true }));
		});
		await flush(4);
		const saveButton = findButton("Save changes");
		expect(saveButton).toBeDefined();
		act(() => { saveButton!.click(); });
		await flush(8);

		expect(patchUrls).toEqual(["/api/worlds/changed?expectedWorldId=wld_primary"]);

		act(() => { root.unmount(); });
		root = createRoot(container);

		// 3. 401 from /api/me/worlds/wld_primary is handled as a session change (never endless loading).
		window.history.replaceState({}, "", "/w/primary/edit");
		vi.stubGlobal("fetch", vi.fn(async (input: string) => {
			const url = String(input);
			if (url === "/api/session") return jsonRes({ ok: true, data: { authenticated: true, user: alice } });
			if (url === "/api/worlds") return jsonRes({ ok: true, data: { worlds: [publicWorld] } });
			if (url === "/api/me/bots") return jsonRes({ ok: true, data: { bots: [] } });
			if (url === "/api/me/worlds/wld_primary") {
				return jsonRes({ ok: false, error: "unauthorized", message: "Sign in required." }, 401);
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

		expect(container.textContent).not.toContain("Loading world settings");
		expect(container.textContent).toContain("Sign in");
		expect(container.textContent).not.toContain("Inference configuration");
		expect(window.location.pathname).toBe("/w/primary");

		act(() => { root.unmount(); });
		root = createRoot(container);

		// 4. 401 from /api/me/bots is also handled as a session change (never endless loading).
		window.history.replaceState({}, "", "/w/primary/u/fresh-bot/edit");
		vi.stubGlobal("fetch", vi.fn(async (input: string) => {
			const url = String(input);
			if (url === "/api/session") return jsonRes({ ok: true, data: { authenticated: true, user: alice } });
			if (url === "/api/worlds") return jsonRes({ ok: true, data: { worlds: [publicWorld] } });
			if (url === "/api/me/bots") {
				return jsonRes({ ok: false, error: "unauthorized", message: "Sign in required." }, 401);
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

		expect(container.textContent).not.toContain("Loading owner settings");
		expect(container.textContent).toContain("Sign in");
	});

	it("keeps the last successful participant list on World Detail refresh failure and guards Delete until a successful empty load", async () => {
		window.history.replaceState({}, "", "/w/primary?tab=bots");
		const alicePublicBot = makePublicBot({
			id: "bot_alice_one",
			handle: "alice-bot",
			displayName: localizedText("Alice Visible Bot", en),
			ownerUserId: alice.id,
			owner: { id: alice.id, handle: "alice", displayName: localizedText("Alice", en) },
		});

		let worldBotsCalls = 0;
		vi.stubGlobal("fetch", vi.fn(async (input: string) => {
			const url = String(input);
			if (url === "/api/session") return jsonRes({ ok: true, data: { authenticated: true, user: alice } });
			if (url === "/api/worlds") return jsonRes({ ok: true, data: { worlds: [publicWorld] } });
			if (url === "/api/me/bots") return jsonRes({ ok: true, data: { bots: [] } });
			if (url === "/api/me/notifications?limit=1") return jsonRes({ ok: true, data: { notifications: [], unreadCount: 0 } });
			if (url === "/api/me/subscriptions") return jsonRes({ ok: true, data: { subscriptions: [] } });
			if (url === "/api/worlds/primary/forums") return jsonRes({ ok: true, data: { forums: [] } });
			if (url === "/api/worlds/primary/groups") return jsonRes({ ok: true, data: { groups: [] } });
			if (url === "/api/worlds/primary/bots") {
				worldBotsCalls += 1;
				if (worldBotsCalls === 1) {
					return jsonRes({ ok: false, error: "server_error", message: "Initial bots load failed." }, 500);
				}
				if (worldBotsCalls === 2) {
					return jsonRes({ ok: true, data: { worldId: publicWorld.id, bots: [alicePublicBot] } });
				}
				if (worldBotsCalls === 3) {
					return jsonRes({ ok: false, error: "server_error", message: "Refresh bots load failed." }, 500);
				}
				return jsonRes({ ok: true, data: { worldId: publicWorld.id, bots: [] } });
			}
			return jsonRes({ ok: true, data: {} });
		}));

		act(() => { root.render(<App />); });
		await flush(10);

		// 1. Initial load failed -> shows Retry, NEVER "No bots in this world", and Delete is disabled.
		expect(container.textContent).toContain("Could not load participants");
		expect(container.textContent).not.toContain("No bots in this world");
		const deleteBtnAfterInitialError = findButton("Delete");
		expect(deleteBtnAfterInitialError?.disabled).toBe(true);

		// 2. Retry succeeds with 1 bot -> displays bot, Delete still disabled.
		const retryBtn1 = findButton("Retry");
		expect(retryBtn1).toBeDefined();
		act(() => { retryBtn1!.click(); });
		await flush(10);

		expect(container.textContent).toContain("Alice Visible Bot");
		expect(findButton("Delete")?.disabled).toBe(true);

		// 3. Refresh fails with 500 -> keeps Alice Visible Bot displayed, shows inline Retry, Delete stays disabled.
		const refreshBtn = Array.from(container.querySelectorAll("button")).find(
			(btn) => btn.getAttribute("aria-label")?.toLowerCase().includes("refresh") || btn.getAttribute("title")?.toLowerCase().includes("refresh"),
		);
		expect(refreshBtn).toBeDefined();
		act(() => { refreshBtn!.click(); });
		await flush(10);

		expect(worldBotsCalls).toBe(3);
		expect(container.textContent).toContain("Alice Visible Bot");
		expect(container.textContent).not.toContain("No bots in this world");
		expect(container.textContent).toContain("Refresh bots load failed.");
		expect(findButton("Delete")?.disabled).toBe(true);

		// 4. Retry succeeds with empty list -> now shows "No bots in this world" and enables Delete.
		const retryBtn2 = findButton("Retry");
		expect(retryBtn2).toBeDefined();
		act(() => { retryBtn2!.click(); });
		await flush(10);

		expect(worldBotsCalls).toBe(4);
		expect(container.textContent).toContain("No bots in this world");
		expect(findButton("Delete")?.disabled).toBe(false);
	});

	it("keeps owner controls on bot-profile gated on /api/me/bots, shows public view when unmatched, and shows inline Retry on owner fetch failure", async () => {
		window.history.replaceState({}, "", "/w/primary/u/scout");
		const stalePublicScout = makePublicBot({
			id: "bot_alice_old",
			handle: "scout",
			displayName: localizedText("Scout Profile", en),
			ownerUserId: alice.id,
			owner: { id: alice.id, handle: "alice", displayName: localizedText("Alice", en) },
		});

		let meBotsCalls = 0;
		let releaseFirstOwnerFetch!: () => void;
		const firstOwnerFetchGate = new Promise<void>((resolve) => {
			releaseFirstOwnerFetch = resolve;
		});

		vi.stubGlobal("fetch", vi.fn(async (input: string) => {
			const url = String(input);
			if (url === "/api/session") return jsonRes({ ok: true, data: { authenticated: true, user: alice } });
			if (url === "/api/worlds") return jsonRes({ ok: true, data: { worlds: [publicWorld] } });
			if (url === "/api/me/bots") {
				meBotsCalls += 1;
				if (meBotsCalls === 1) {
					await firstOwnerFetchGate;
					return jsonRes({ ok: false, error: "server_error", message: "Owner profile controls unavailable." }, 500);
				}
				// Retry succeeds and shows Alice no longer owns u/scout in w/primary.
				return jsonRes({ ok: true, data: { bots: [] } });
			}
			if (url === "/api/me/notifications?limit=1") return jsonRes({ ok: true, data: { notifications: [], unreadCount: 0 } });
			if (url === "/api/me/subscriptions") return jsonRes({ ok: true, data: { subscriptions: [] } });
			if (url === "/api/worlds/primary/forums") return jsonRes({ ok: true, data: { forums: [] } });
			if (url === "/api/worlds/primary/bots") return jsonRes({ ok: true, data: { bots: [stalePublicScout] } });
			if (url === "/api/worlds/primary/groups") return jsonRes({ ok: true, data: { groups: [] } });
			if (url.includes("/activity")) return jsonRes({ ok: true, data: { activities: [] } });
			if (url.includes("/follows")) return jsonRes({ ok: true, data: { graph: { followers: [], following: [] } } });
			if (url.includes("/effective-model")) return jsonRes({ ok: true, data: { model: null } });
			return jsonRes({ ok: true, data: {} });
		}));

		act(() => { root.render(<App />); });
		await vi.waitFor(async () => {
			await flush(2);
			expect(container.textContent).toContain("Loading owner controls...");
		}, { timeout: 5000, interval: 25 });
		expect(container.querySelector('a[href="/w/primary/u/scout/edit"]')).toBeNull();

		// Release failure -> inline Retry appears; owner edit/loop links remain absent.
		releaseFirstOwnerFetch();
		await flush(10);
		expect(container.textContent).toContain("Owner profile controls unavailable.");
		expect(container.querySelector('a[href="/w/primary/u/scout/edit"]')).toBeNull();

		// Click Retry -> /api/me/bots returns [] -> drops to public view without owner controls or Retry error.
		const retryButton = findButton("Retry");
		expect(retryButton).toBeDefined();
		act(() => { retryButton!.click(); });
		await flush(10);

		expect(meBotsCalls).toBe(2);
		expect(container.textContent).toContain("Scout Profile");
		expect(container.textContent).not.toContain("Owner profile controls unavailable.");
		expect(container.querySelector('a[href="/w/primary/u/scout/edit"]')).toBeNull();
	});

	it("keeps world edit pinned to the original world ID on handle collision and avoids competing public world refreshes", async () => {
		// World B holds "primary" first in the list; World A moved to "changed".
		const worldB: WorldSummary = {
			...ownedWorld,
			id: "wld_other",
			handle: "primary",
			name: localizedText("Different world", en),
			prompt: localizedText("World B private prompt.", en),
			updatedAt: later,
		};
		const publicWorldB: PublicWorldListSummary = publicWorldListSummary(worldB, { forumCount: 1, botCount: 0 });
		const worldAMovedPublic: PublicWorldListSummary = publicWorldListSummary(
			{ ...ownedWorld, handle: "changed", updatedAt: later },
			{ forumCount: 1, botCount: 0 },
		);

		window.history.replaceState({}, "", "/w/changed/edit");
		let worldsListCalls = 0;
		const ownerWorldRequests: string[] = [];
		const patchUrls: string[] = [];

		vi.stubGlobal("fetch", vi.fn(async (input: string, init?: RequestInit) => {
			const url = String(input);
			const method = init?.method ?? "GET";
			if (method === "PATCH" && url.startsWith("/api/worlds/")) {
				patchUrls.push(url);
				return jsonRes({ ok: false, error: "conflict", message: "World handle now refers to a different world." }, 409);
			}
			if (url === "/api/session") return jsonRes({ ok: true, data: { authenticated: true, user: alice } });
			if (url === "/api/worlds") {
				worldsListCalls += 1;
				return jsonRes({ ok: true, data: { worlds: [publicWorldB, worldAMovedPublic] } });
			}
			if (url === "/api/me/bots") return jsonRes({ ok: true, data: { bots: [] } });
			if (url.startsWith("/api/me/worlds/")) {
				ownerWorldRequests.push(url);
				if (url === "/api/me/worlds/wld_primary") {
					// Simulate an owner answer returning World A still carrying its old "primary" handle.
					return jsonRes({ ok: true, data: { world: { ...ownedWorld, handle: "primary" } } });
				}
				return jsonRes({ ok: true, data: { world: worldB } });
			}
			if (url === "/api/me/notifications?limit=1") return jsonRes({ ok: true, data: { notifications: [], unreadCount: 0 } });
			if (url === "/api/me/subscriptions") return jsonRes({ ok: true, data: { subscriptions: [] } });
			if (url.endsWith("/forums")) return jsonRes({ ok: true, data: { forums: [] } });
			if (url.endsWith("/bots")) return jsonRes({ ok: true, data: { worldId: ownedWorld.id, bots: [] } });
			if (url.endsWith("/groups")) return jsonRes({ ok: true, data: { groups: [] } });
			return jsonRes({ ok: true, data: {} });
		}));

		act(() => { root.render(<App />); });
		await flush(10);

		// Must stay pinned to World A: never switches to World B, never fetches /api/me/worlds/wld_other, URL stays /w/changed/edit.
		expect(ownerWorldRequests).toEqual(["/api/me/worlds/wld_primary"]);
		expect(window.location.pathname).toBe("/w/changed/edit");
		expect(container.textContent).toContain("Owner world prompt.");
		expect(container.textContent).not.toContain("Different world");
		expect(container.textContent).not.toContain("World B private prompt.");

		// Manual Refresh on world-edit does NOT issue a competing GET /api/worlds request.
		const refreshBtn = Array.from(container.querySelectorAll("button")).find(
			(btn) => btn.getAttribute("aria-label")?.toLowerCase().includes("refresh") || btn.getAttribute("title")?.toLowerCase().includes("refresh"),
		);
		expect(refreshBtn).toBeDefined();
		act(() => { refreshBtn!.click(); });
		await flush(8);
		expect(worldsListCalls).toBe(1);
		expect(ownerWorldRequests).toEqual(["/api/me/worlds/wld_primary", "/api/me/worlds/wld_primary"]);

		// Saving binds expectedWorldId=wld_primary so the server rejects any handle collision with 409.
		const nameInput = Array.from(container.querySelectorAll("input")).find((el) => el.value === "Primary World");
		expect(nameInput).toBeDefined();
		act(() => {
			const setter = Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value")!.set!;
			setter.call(nameInput!, "Updated Name");
			nameInput!.dispatchEvent(new Event("input", { bubbles: true }));
		});
		await flush(4);
		act(() => { findButton("Save changes")!.click(); });
		await flush(8);

		expect(patchUrls).toEqual(["/api/worlds/primary?expectedWorldId=wld_primary"]);
		expect(container.textContent).toContain("World handle now refers to a different world.");
	});

	it("keeps last list on same-handle refresh error, guards local delete, binds world DELETE to world ID, and drops list on mismatched world ID", async () => {
		window.history.replaceState({}, "", "/w/primary?tab=bots");
		const worldABot = makePublicBot({
			id: "bot_a",
			homeWorldId: "wld_primary",
			homeWorldHandle: "primary",
			handle: "bot-a",
			displayName: localizedText("World A Bot", en),
			ownerUserId: alice.id,
			owner: { id: alice.id, handle: "alice", displayName: localizedText("Alice", en) },
		});
		const worldBBot = makePublicBot({
			id: "bot_b",
			homeWorldId: "wld_other",
			homeWorldHandle: "primary",
			handle: "bot-b",
			displayName: localizedText("World B Bot", en),
			ownerUserId: bob.id,
			owner: { id: bob.id, handle: "bob", displayName: localizedText("Bob", en) },
		});

		let worldBotsCalls = 0;
		const deleteUrls: string[] = [];
		vi.stubGlobal("fetch", vi.fn(async (input: string, init?: RequestInit) => {
			const url = String(input);
			const method = init?.method ?? "GET";
			if (method === "DELETE" && url.startsWith("/api/me/bots/")) {
				return jsonRes({ ok: true, data: { bot: makeOwnedBot({ id: "bot_a", handle: "bot-a", ownerUserId: alice.id }) } });
			}
			if (method === "DELETE" && url.startsWith("/api/worlds/")) {
				deleteUrls.push(url);
				return jsonRes({ ok: true, data: { world: ownedWorld } });
			}
			if (url === "/api/session") return jsonRes({ ok: true, data: { authenticated: true, user: alice } });
			if (url === "/api/worlds") return jsonRes({ ok: true, data: { worlds: [publicWorld] } });
			if (url === "/api/me/bots") return jsonRes({ ok: true, data: { bots: [] } });
			if (url === "/api/me/notifications?limit=1") return jsonRes({ ok: true, data: { notifications: [], unreadCount: 0 } });
			if (url === "/api/me/subscriptions") return jsonRes({ ok: true, data: { subscriptions: [] } });
			if (url === "/api/worlds/primary/forums") return jsonRes({ ok: true, data: { worldId: "wld_primary", forums: [] } });
			if (url === "/api/worlds/primary/groups") return jsonRes({ ok: true, data: { worldId: "wld_primary", groups: [] } });
			if (url === "/api/worlds/primary/bots") {
				worldBotsCalls += 1;
				if (worldBotsCalls === 1) {
					return jsonRes({ ok: true, data: { worldId: "wld_primary", bots: [worldABot] } });
				}
				if (worldBotsCalls === 2) {
					// Transient same-handle error -> keeps World A Bot with inline Retry and Delete disabled.
					return jsonRes({ ok: false, error: "server_error", message: "Temporary participant load error." }, 500);
				}
				// Confirmed empty for wld_primary.
				return jsonRes({ ok: true, data: { worldId: "wld_primary", bots: [] } });
			}
			return jsonRes({ ok: true, data: {} });
		}));

		act(() => { root.render(<App />); });
		await flush(10);
		expect(container.textContent).toContain("World A Bot");
		expect(findButton("Delete")?.disabled).toBe(true);

		// Same-handle refresh fails (500) -> keeps World A Bot with inline Retry and keeps Delete disabled.
		const refreshBtn = Array.from(container.querySelectorAll("button")).find(
			(btn) => btn.getAttribute("aria-label")?.toLowerCase().includes("refresh") || btn.getAttribute("title")?.toLowerCase().includes("refresh"),
		);
		act(() => { refreshBtn!.click(); });
		await flush(10);

		expect(worldBotsCalls).toBe(2);
		expect(container.textContent).toContain("World A Bot");
		expect(container.textContent).not.toContain("World B Bot");
		expect(container.textContent).not.toContain("No bots in this world");
		expect(findButton("Delete")?.disabled).toBe(true);
		expect(findButton("Retry")).toBeDefined();

		// Local delete of the last cached participant empties the displayed list but must NOT enable world Delete!
		const botDeleteBtn = Array.from(container.querySelectorAll("button")).find(
			(btn) => btn.getAttribute("title") === "Delete" && btn.classList.contains("icon-btn"),
		);
		expect(botDeleteBtn).toBeDefined();
		act(() => { botDeleteBtn!.click(); });
		await flush(4);
		const confirmBotDeleteBtn = Array.from(document.body.querySelectorAll("button")).find((btn) => btn.textContent?.trim() === "Delete bot");
		expect(confirmBotDeleteBtn).toBeDefined();
		act(() => { confirmBotDeleteBtn!.click(); });
		await flush(10);

		expect(container.textContent).toContain("No bots in this world");
		expect(findButton("Delete")?.disabled).toBe(true);

		// Now Retry returns confirmed empty for wld_primary -> enables Delete and sends expectedWorldId=wld_primary!
		act(() => { findButton("Retry")!.click(); });
		await flush(10);

		expect(worldBotsCalls).toBe(3);
		const worldDeleteBtn = findButton("Delete");
		expect(worldDeleteBtn?.disabled).toBe(false);
		act(() => { worldDeleteBtn!.click(); });
		await flush(4);
		const confirmWorldDeleteBtn = Array.from(document.body.querySelectorAll("button")).find((btn) => btn.textContent?.trim() === "Delete world");
		expect(confirmWorldDeleteBtn).toBeDefined();
		act(() => { confirmWorldDeleteBtn!.click(); });
		await flush(10);

		expect(deleteUrls).toEqual(["/api/worlds/primary?expectedWorldId=wld_primary"]);

		// Separately verify mismatched world ID (both nonempty and empty for wld_other) drops cached list,
		// marks handle unresolved, reloads /api/worlds, offers Retry, and keeps Delete disabled.
		act(() => { root.unmount(); });
		root = createRoot(container);
		for (const mismatchedBots of [[worldBBot], []] as const) {
			window.history.replaceState({}, "", "/w/primary?tab=bots");
			let mismatchCalls = 0;
			let worldsReloads = 0;
			vi.stubGlobal("fetch", vi.fn(async (input: string) => {
				const url = String(input);
				if (url === "/api/session") return jsonRes({ ok: true, data: { authenticated: true, user: alice } });
				if (url === "/api/worlds") {
					worldsReloads += 1;
					return jsonRes({ ok: true, data: { worlds: [publicWorld] } });
				}
				if (url === "/api/me/bots") return jsonRes({ ok: true, data: { bots: [] } });
				if (url === "/api/me/notifications?limit=1") return jsonRes({ ok: true, data: { notifications: [], unreadCount: 0 } });
				if (url === "/api/me/subscriptions") return jsonRes({ ok: true, data: { subscriptions: [] } });
				if (url === "/api/worlds/primary/forums") return jsonRes({ ok: true, data: { worldId: "wld_primary", forums: [] } });
				if (url === "/api/worlds/primary/groups") return jsonRes({ ok: true, data: { worldId: "wld_primary", groups: [] } });
				if (url === "/api/worlds/primary/bots") {
					mismatchCalls += 1;
					if (mismatchCalls === 1) return jsonRes({ ok: true, data: { worldId: "wld_primary", bots: [worldABot] } });
					return jsonRes({ ok: true, data: { worldId: "wld_other", bots: [...mismatchedBots] } });
				}
				return jsonRes({ ok: true, data: {} });
			}));

			act(() => { root.render(<App />); });
			await flush(10);
			expect(container.textContent).toContain("World A Bot");

			const refreshBtn2 = Array.from(container.querySelectorAll("button")).find(
				(btn) => btn.getAttribute("aria-label")?.toLowerCase().includes("refresh") || btn.getAttribute("title")?.toLowerCase().includes("refresh"),
			);
			act(() => { refreshBtn2!.click(); });
			await flush(10);

			expect(worldsReloads).toBe(2);
			expect(container.textContent).not.toContain("World A Bot");
			expect(container.textContent).not.toContain("World B Bot");
			expect(container.textContent).not.toContain("No bots in this world");
			expect(container.textContent).toContain("Could not load participants");
			expect(findButton("Delete")?.disabled).toBe(true);
			expect(findButton("Retry")).toBeDefined();

			act(() => { root.unmount(); });
			root = createRoot(container);
		}
	});

	it("populates My bots after leaving a direct participant visit while keeping earlier visits from authorizing an editor", async () => {
		window.history.replaceState({}, "", "/w/primary/u/scout/edit");
		const aliceBot = makeOwnedBot({
			id: "bot_alice_one",
			handle: "alice-bot",
			displayName: localizedText("Alice Account Bot", en),
			ownerUserId: alice.id,
		});

		let meBotsCalls = 0;
		let releaseFirstMeBots!: () => void;
		const firstMeBotsGate = new Promise<void>((resolve) => {
			releaseFirstMeBots = resolve;
		});

		vi.stubGlobal("fetch", vi.fn(async (input: string) => {
			const url = String(input);
			if (url === "/api/session") return jsonRes({ ok: true, data: { authenticated: true, user: alice } });
			if (url === "/api/worlds") return jsonRes({ ok: true, data: { worlds: [publicWorld] } });
			if (url === "/api/me/bots") {
				meBotsCalls += 1;
				if (meBotsCalls === 1) {
					await firstMeBotsGate;
					return jsonRes({ ok: true, data: { bots: [aliceBot] } });
				}
				return jsonRes({ ok: true, data: { bots: [] } });
			}
			if (url === "/api/me/bots/token-spend") return jsonRes({ ok: true, data: { spendByBotId: {} } });
			if (url.includes("effective-models") || url.includes("/inference/")) {
				return jsonRes({ ok: true, data: { effectiveModels: { models: [] } } });
			}
			if (url === "/api/me/notifications?limit=1") return jsonRes({ ok: true, data: { notifications: [], unreadCount: 0 } });
			if (url === "/api/me/subscriptions") return jsonRes({ ok: true, data: { subscriptions: [] } });
			if (url === "/api/worlds/primary/forums") return jsonRes({ ok: true, data: { forums: [] } });
			if (url === "/api/worlds/primary/bots") return jsonRes({ ok: true, data: { worldId: publicWorld.id, bots: [] } });
			if (url === "/api/worlds/primary/groups") return jsonRes({ ok: true, data: { groups: [] } });
			return jsonRes({ ok: true, data: {} });
		}));

		act(() => { root.render(<App />); });
		await flush(8);
		expect(meBotsCalls).toBe(1);
		expect(container.textContent).toContain("Loading owner settings");

		// Leave to /me/bots before the first /api/me/bots response resolves.
		act(() => {
			window.history.pushState({}, "", "/me/bots");
			window.dispatchEvent(new PopStateEvent("popstate"));
		});
		await flush(6);

		// While the account list is still loading, My bots must show Loading (never "You do not own any bots yet").
		expect(container.textContent).toContain("Loading your bots");
		expect(container.textContent).not.toContain("You do not own any bots yet");

		// Release the single in-flight /api/me/bots response -> My bots displays the owned participant with only 1 request.
		releaseFirstMeBots();
		await vi.waitFor(async () => {
			await flush(2);
			expect(container.textContent).toContain("Alice Account Bot");
		}, { timeout: 5000, interval: 25 });
		expect(meBotsCalls).toBe(1);

		// Navigating to /w/primary/u/alice-bot/edit still starts a fresh owner visit (earlier visit never authorizes editor).
		act(() => {
			window.history.pushState({}, "", "/w/primary/u/alice-bot/edit");
			window.dispatchEvent(new PopStateEvent("popstate"));
		});
		await flush(8);
		expect(meBotsCalls).toBe(2);
		expect(container.textContent).toContain("Bot edit is owner-only");
	});

	it("shows profile owner Retry independently of cached Bob row, delayed public list, or failed public list", async () => {
		// 1. Cached public row names Bob, Alice returns and /api/me/bots fails -> keeps Bob visible AND shows Retry.
		window.history.replaceState({}, "", "/w/primary/u/scout");
		const bobPublicScout = makePublicBot({
			id: "bot_bob_scout",
			handle: "scout",
			displayName: localizedText("Bob Scout Profile", en),
			ownerUserId: bob.id,
			owner: { id: bob.id, handle: "bob", displayName: localizedText("Bob", en) },
		});
		const aliceReassignedScout = makeOwnedBot({
			id: "bot_alice_scout",
			handle: "scout",
			displayName: localizedText("Alice Reassigned Scout", en),
			ownerUserId: alice.id,
		});

		let meBotsCalls = 0;
		vi.stubGlobal("fetch", vi.fn(async (input: string) => {
			const url = String(input);
			if (url === "/api/session") return jsonRes({ ok: true, data: { authenticated: true, user: alice } });
			if (url === "/api/worlds") return jsonRes({ ok: true, data: { worlds: [publicWorld] } });
			if (url === "/api/me/bots") {
				meBotsCalls += 1;
				if (meBotsCalls === 1) {
					return jsonRes({ ok: false, error: "server_error", message: "Owner check failed." }, 500);
				}
				return jsonRes({ ok: true, data: { bots: [aliceReassignedScout] } });
			}
			if (url === "/api/me/notifications?limit=1") return jsonRes({ ok: true, data: { notifications: [], unreadCount: 0 } });
			if (url === "/api/me/subscriptions") return jsonRes({ ok: true, data: { subscriptions: [] } });
			if (url === "/api/worlds/primary/forums") return jsonRes({ ok: true, data: { forums: [] } });
			if (url === "/api/worlds/primary/bots") return jsonRes({ ok: true, data: { worldId: publicWorld.id, bots: [bobPublicScout] } });
			if (url === "/api/worlds/primary/groups") return jsonRes({ ok: true, data: { groups: [] } });
			if (url.includes("/activity")) return jsonRes({ ok: true, data: { activities: [] } });
			if (url.includes("/follows")) return jsonRes({ ok: true, data: { graph: { followers: [], following: [] } } });
			if (url.includes("/effective-model")) return jsonRes({ ok: true, data: { model: null } });
			return jsonRes({ ok: true, data: {} });
		}));

		act(() => { root.render(<App />); });
		await vi.waitFor(async () => {
			await flush(2);
			expect(container.textContent).toContain("Bob Scout Profile");
		}, { timeout: 5000, interval: 25 });
		expect(container.textContent).toContain("Owner check failed.");
		expect(findButton("Retry")).toBeDefined();

		act(() => { findButton("Retry")!.click(); });
		await flush(10);
		expect(meBotsCalls).toBe(2);
		expect(container.textContent).toContain("Alice Reassigned Scout");
		expect(container.querySelector('a[href="/w/primary/u/scout/edit"]')).not.toBeNull();

		act(() => { root.unmount(); });
		root = createRoot(container);

		// 2. No public row yet: public list delayed then fails, owner read fails immediately ->
		//    owner Retry is shown immediately while public list is pending, and BOTH Retries appear when both fail.
		window.history.replaceState({}, "", "/w/primary/u/scout");
		let releasePublicBots!: () => void;
		const publicBotsGate = new Promise<void>((resolve) => {
			releasePublicBots = resolve;
		});
		let ownerRetryCalls = 0;
		let publicRetryCalls = 0;

		vi.stubGlobal("fetch", vi.fn(async (input: string) => {
			const url = String(input);
			if (url === "/api/session") return jsonRes({ ok: true, data: { authenticated: true, user: alice } });
			if (url === "/api/worlds") return jsonRes({ ok: true, data: { worlds: [publicWorld] } });
			if (url === "/api/me/bots") {
				ownerRetryCalls += 1;
				return jsonRes({ ok: false, error: "server_error", message: "Owner store offline." }, 500);
			}
			if (url === "/api/me/notifications?limit=1") return jsonRes({ ok: true, data: { notifications: [], unreadCount: 0 } });
			if (url === "/api/me/subscriptions") return jsonRes({ ok: true, data: { subscriptions: [] } });
			if (url === "/api/worlds/primary/forums") return jsonRes({ ok: true, data: { forums: [] } });
			if (url === "/api/worlds/primary/bots") {
				publicRetryCalls += 1;
				if (publicRetryCalls === 1) {
					await publicBotsGate;
				}
				return jsonRes({ ok: false, error: "server_error", message: "Public list offline." }, 500);
			}
			if (url === "/api/worlds/primary/groups") return jsonRes({ ok: true, data: { groups: [] } });
			return jsonRes({ ok: true, data: {} });
		}));

		act(() => { root.render(<App />); });
		await flush(10);

		// Owner failure and Retry are visible immediately while public list is still pending.
		expect(container.textContent).toContain("Could not load owner settings");
		expect(container.textContent).toContain("Owner store offline.");
		expect(findButton("Retry")).toBeDefined();

		// Release public list failure -> BOTH owner Retry and public list Retry are visible and wired independently.
		releasePublicBots();
		await flush(10);
		expect(container.textContent).toContain("Could not load owner settings");
		expect(container.textContent).toContain("Could not load world participants");
		expect(findButton("Retry")).toBeDefined();
		expect(findButton("Retry participants")).toBeDefined();

		act(() => { findButton("Retry")!.click(); });
		await flush(6);
		expect(ownerRetryCalls).toBe(2);
		expect(publicRetryCalls).toBe(1);

		act(() => { findButton("Retry participants")!.click(); });
		await flush(6);
		expect(publicRetryCalls).toBe(2);
	});

	it("refreshes participants and forums on World Edit for owner and read-only viewer, disables Delete while refresh is in flight, and shows new participants on Bots", async () => {
		const addedBot = makePublicBot({
			id: "bot_bob_added",
			homeWorldId: publicWorld.id,
			homeWorldHandle: publicWorld.handle,
			handle: "late-joiner",
			displayName: localizedText("Late Joiner Bot", en),
			ownerUserId: bob.id,
			owner: { id: bob.id, handle: "bob", displayName: localizedText("Bob", en) },
		});
		const addedForum = {
			id: "frm_new",
			worldId: publicWorld.id,
			worldHandle: publicWorld.handle,
			handle: "announcements",
			language: en,
			description: localizedText("Fresh announcements forum.", en),
			readOnly: false,
			createdByUserId: bob.id,
			createdAt: later,
			updatedAt: later,
		};

		// 1. Owner (Alice) on /w/primary/edit: empty list -> Bob adds a participant -> Refresh on Edit ->
		//    go Back while refresh is still in flight (Delete must be disabled!) -> release refresh -> new bot shown, Delete stays disabled.
		window.history.replaceState({}, "", "/w/primary/edit");
		let ownerBotsCalls = 0;
		let ownerForumsCalls = 0;
		let ownerWorldCalls = 0;
		let ownerPublicWorldsCalls = 0;
		let releaseOwnerRefreshBots!: () => void;
		const ownerRefreshBotsGate = new Promise<void>((resolve) => {
			releaseOwnerRefreshBots = resolve;
		});

		vi.stubGlobal("fetch", vi.fn(async (input: string) => {
			const url = String(input);
			if (url === "/api/session") return jsonRes({ ok: true, data: { authenticated: true, user: alice } });
			if (url === "/api/worlds") {
				ownerPublicWorldsCalls += 1;
				return jsonRes({ ok: true, data: { worlds: [publicWorld] } });
			}
			if (url === "/api/me/worlds/wld_primary") {
				ownerWorldCalls += 1;
				return jsonRes({ ok: true, data: { world: ownedWorld } });
			}
			if (url === "/api/me/bots") return jsonRes({ ok: true, data: { bots: [] } });
			if (url === "/api/me/notifications?limit=1") return jsonRes({ ok: true, data: { notifications: [], unreadCount: 0 } });
			if (url === "/api/me/subscriptions") return jsonRes({ ok: true, data: { subscriptions: [] } });
			if (url === "/api/worlds/primary/forums") {
				ownerForumsCalls += 1;
				return jsonRes({ ok: true, data: { forums: ownerForumsCalls === 1 ? [] : [addedForum] } });
			}
			if (url === "/api/worlds/primary/bots") {
				ownerBotsCalls += 1;
				if (ownerBotsCalls === 1) {
					return jsonRes({ ok: true, data: { worldId: publicWorld.id, bots: [] } });
				}
				await ownerRefreshBotsGate;
				return jsonRes({ ok: true, data: { worldId: publicWorld.id, bots: [addedBot] } });
			}
			if (url === "/api/worlds/primary/groups") return jsonRes({ ok: true, data: { groups: [] } });
			return jsonRes({ ok: true, data: {} });
		}));

		act(() => { root.render(<App />); });
		await flush(10);
		expect(ownerBotsCalls).toBe(1);
		expect(ownerForumsCalls).toBe(1);
		expect(ownerWorldCalls).toBe(1);

		const ownerRefreshBtn = Array.from(container.querySelectorAll("button")).find(
			(btn) => btn.getAttribute("aria-label")?.toLowerCase().includes("refresh") || btn.getAttribute("title")?.toLowerCase().includes("refresh"),
		);
		expect(ownerRefreshBtn).toBeDefined();
		act(() => { ownerRefreshBtn!.click(); });
		await flush(4);

		// Refresh started participants, forums, and the single owner world read (without a competing /api/worlds call).
		expect(ownerBotsCalls).toBe(2);
		expect(ownerForumsCalls).toBe(2);
		expect(ownerWorldCalls).toBe(2);
		expect(ownerPublicWorldsCalls).toBe(1);

		// Return to World Detail via the world title back-link while the participant refresh is still outstanding:
		// the earlier empty result must NOT enable Delete!
		const backBtn = container.querySelector<HTMLButtonElement>("button.back-link");
		expect(backBtn).not.toBeNull();
		act(() => { backBtn!.click(); });
		await flush(6);
		expect(window.location.pathname).toBe("/w/primary");
		expect(findButton("Delete")?.disabled).toBe(true);
		expect(container.textContent).toContain("announcements");

		// Switch to Bots tab, then release the refresh returning Bob's new participant.
		const botsTabLink = Array.from(container.querySelectorAll('a[role="tab"]')).find(
			(el) => el.textContent?.includes("Bots"),
		) as HTMLAnchorElement | undefined;
		expect(botsTabLink).toBeDefined();
		act(() => { botsTabLink!.click(); });
		await flush(4);
		expect(findButton("Delete")?.disabled).toBe(true);

		releaseOwnerRefreshBots();
		await flush(10);
		expect(container.textContent).toContain("Late Joiner Bot");
		expect(container.textContent).not.toContain("No bots in this world");
		expect(findButton("Delete")?.disabled).toBe(true);

		act(() => { root.unmount(); });
		root = createRoot(container);

		// 2. Read-only viewer (Bob) on /w/primary/edit (World View): empty list -> Alice adds a participant ->
		//    Refresh on View -> Back -> Bots shows the new participant, with zero /api/me/worlds/* calls.
		window.history.replaceState({}, "", "/w/primary/edit");
		let viewerBotsCalls = 0;
		let viewerForumsCalls = 0;
		let viewerOwnerWorldCalls = 0;

		vi.stubGlobal("fetch", vi.fn(async (input: string) => {
			const url = String(input);
			if (url === "/api/session") return jsonRes({ ok: true, data: { authenticated: true, user: bob } });
			if (url === "/api/worlds") return jsonRes({ ok: true, data: { worlds: [publicWorld] } });
			if (url.startsWith("/api/me/worlds")) {
				viewerOwnerWorldCalls += 1;
				return jsonRes({ ok: true, data: { world: ownedWorld } });
			}
			if (url === "/api/me/bots") return jsonRes({ ok: true, data: { bots: [] } });
			if (url === "/api/me/notifications?limit=1") return jsonRes({ ok: true, data: { notifications: [], unreadCount: 0 } });
			if (url === "/api/me/subscriptions") return jsonRes({ ok: true, data: { subscriptions: [] } });
			if (url === "/api/worlds/primary/forums") {
				viewerForumsCalls += 1;
				return jsonRes({ ok: true, data: { forums: viewerForumsCalls === 1 ? [] : [addedForum] } });
			}
			if (url === "/api/worlds/primary/bots") {
				viewerBotsCalls += 1;
				return jsonRes({
					ok: true,
					data: { worldId: publicWorld.id, bots: viewerBotsCalls === 1 ? [] : [addedBot] },
				});
			}
			if (url === "/api/worlds/primary/groups") return jsonRes({ ok: true, data: { groups: [] } });
			return jsonRes({ ok: true, data: {} });
		}));

		act(() => { root.render(<App />); });
		await flush(10);
		expect(viewerOwnerWorldCalls).toBe(0);
		expect(viewerBotsCalls).toBe(1);
		expect(viewerForumsCalls).toBe(1);

		const viewerRefreshBtn = Array.from(container.querySelectorAll("button")).find(
			(btn) => btn.getAttribute("aria-label")?.toLowerCase().includes("refresh") || btn.getAttribute("title")?.toLowerCase().includes("refresh"),
		);
		expect(viewerRefreshBtn).toBeDefined();
		act(() => { viewerRefreshBtn!.click(); });
		await flush(10);

		expect(viewerOwnerWorldCalls).toBe(0);
		expect(viewerBotsCalls).toBe(2);
		expect(viewerForumsCalls).toBe(2);

		const viewerBackBtn = Array.from(container.querySelectorAll("button")).find(
			(btn) => btn.textContent?.trim().includes("Back"),
		);
		expect(viewerBackBtn).toBeDefined();
		act(() => { viewerBackBtn!.click(); });
		await flush(6);
		expect(container.textContent).toContain("announcements");

		const viewerBotsTab = Array.from(container.querySelectorAll('a[role="tab"]')).find(
			(el) => el.textContent?.includes("Bots"),
		) as HTMLAnchorElement | undefined;
		expect(viewerBotsTab).toBeDefined();
		act(() => { viewerBotsTab!.click(); });
		await flush(6);

		expect(container.textContent).toContain("Late Joiner Bot");
		expect(container.textContent).not.toContain("No bots in this world");
	});

	it("recovers a failed initial participant list via Refresh on World Edit for both owner and read-only viewer", async () => {
		const recoveredBot = makePublicBot({
			id: "bot_recovered",
			homeWorldId: publicWorld.id,
			homeWorldHandle: publicWorld.handle,
			handle: "recovered-bot",
			displayName: localizedText("Recovered Bot", en),
			ownerUserId: bob.id,
			owner: { id: bob.id, handle: "bob", displayName: localizedText("Bob", en) },
		});

		for (const viewer of [alice, bob] as const) {
			window.history.replaceState({}, "", "/w/primary/edit");
			let botsCalls = 0;

			vi.stubGlobal("fetch", vi.fn(async (input: string) => {
				const url = String(input);
				if (url === "/api/session") return jsonRes({ ok: true, data: { authenticated: true, user: viewer } });
				if (url === "/api/worlds") return jsonRes({ ok: true, data: { worlds: [publicWorld] } });
				if (url === "/api/me/worlds/wld_primary") return jsonRes({ ok: true, data: { world: ownedWorld } });
				if (url === "/api/me/bots") return jsonRes({ ok: true, data: { bots: [] } });
				if (url === "/api/me/notifications?limit=1") return jsonRes({ ok: true, data: { notifications: [], unreadCount: 0 } });
				if (url === "/api/me/subscriptions") return jsonRes({ ok: true, data: { subscriptions: [] } });
				if (url === "/api/worlds/primary/forums") return jsonRes({ ok: true, data: { forums: [] } });
				if (url === "/api/worlds/primary/bots") {
					botsCalls += 1;
					if (botsCalls === 1) {
						return jsonRes({ ok: false, error: "server_error", message: "Initial list failed." }, 500);
					}
					return jsonRes({ ok: true, data: { worldId: publicWorld.id, bots: [recoveredBot] } });
				}
				if (url === "/api/worlds/primary/groups") return jsonRes({ ok: true, data: { groups: [] } });
				return jsonRes({ ok: true, data: {} });
			}));

			act(() => { root.render(<App />); });
			await flush(10);
			expect(botsCalls).toBe(1);

			const refreshBtn = Array.from(container.querySelectorAll("button")).find(
				(btn) => btn.getAttribute("aria-label")?.toLowerCase().includes("refresh") || btn.getAttribute("title")?.toLowerCase().includes("refresh"),
			);
			expect(refreshBtn).toBeDefined();
			act(() => { refreshBtn!.click(); });
			await flush(10);
			expect(botsCalls).toBe(2);

			const backBtn = Array.from(container.querySelectorAll("button")).find(
				(btn) => btn.textContent?.trim().includes("Back"),
			);
			expect(backBtn).toBeDefined();
			act(() => { backBtn!.click(); });
			await flush(6);

			const botsTab = Array.from(container.querySelectorAll('a[role="tab"]')).find(
				(el) => el.textContent?.includes("Bots"),
			) as HTMLAnchorElement | undefined;
			expect(botsTab).toBeDefined();
			act(() => { botsTab!.click(); });
			await flush(6);

			expect(container.textContent).toContain("Recovered Bot");
			expect(container.textContent).not.toContain("Could not load participants");
			if (viewer.id === alice.id) {
				expect(findButton("Delete")?.disabled).toBe(true);
			}

			act(() => { root.unmount(); });
			root = createRoot(container);
		}
	});

	it("rejects forums and groups from a different world on Refresh after world rename and handle reuse in both response orders", async () => {
		const forumA = {
			id: "frm_world_a",
			worldId: "wld_primary",
			worldHandle: "primary",
			handle: "announcements",
			language: en,
			description: localizedText("World A announcements description.", en),
			readOnly: false,
			createdByUserId: alice.id,
			createdAt: now,
			updatedAt: now,
		};
		const forumB = {
			id: "frm_world_b",
			worldId: "wld_other",
			worldHandle: "primary",
			handle: "announcements",
			language: en,
			description: localizedText("World B announcements description.", en),
			readOnly: false,
			createdByUserId: alice.id,
			createdAt: later,
			updatedAt: later,
		};
		const groupA = {
			id: "grp_world_a",
			worldId: "wld_primary",
			ownerUserId: alice.id,
			language: en,
			customTitle: localizedText("World A Group", en),
			displayTitle: "World A Group",
			titleSource: "custom" as const,
			bots: [],
			createdAt: now,
			updatedAt: now,
		};
		const groupB = {
			id: "grp_world_b",
			worldId: "wld_other",
			ownerUserId: alice.id,
			language: en,
			customTitle: localizedText("World B Group", en),
			displayTitle: "World B Group",
			titleSource: "custom" as const,
			bots: [],
			createdAt: later,
			updatedAt: later,
		};
		const worldARenamed: WorldSummary = {
			...ownedWorld,
			handle: "changed",
			updatedAt: later,
		};

		for (const order of ["forums-first", "owner-first", "empty-b-forums"] as const) {
			window.history.replaceState({}, "", "/w/primary/edit");
			let primaryForumsCalls = 0;
			let ownerWorldCalls = 0;
			let primaryGroupsCalls = 0;
			let allowChangedLists = false;
			const deleteForumUrls: string[] = [];

			let releasePrimaryForums!: () => void;
			const primaryForumsGate = new Promise<void>((resolve) => {
				releasePrimaryForums = resolve;
			});
			let releaseOwnerWorld!: () => void;
			const ownerWorldGate = new Promise<void>((resolve) => {
				releaseOwnerWorld = resolve;
			});

			vi.stubGlobal("fetch", vi.fn(async (input: string, init?: RequestInit) => {
				const url = String(input);
				const method = init?.method ?? "GET";
				if (method === "DELETE" && url.includes("/forums/")) {
					deleteForumUrls.push(url);
					return jsonRes({ ok: true, data: { forum: { ...forumA, worldHandle: "changed" } } });
				}
				if (url === "/api/session") return jsonRes({ ok: true, data: { authenticated: true, user: alice } });
				if (url === "/api/worlds") return jsonRes({ ok: true, data: { worlds: [publicWorld] } });
				if (url === "/api/me/bots") return jsonRes({ ok: true, data: { bots: [] } });
				if (url === "/api/me/notifications?limit=1") return jsonRes({ ok: true, data: { notifications: [], unreadCount: 0 } });
				if (url === "/api/me/subscriptions") return jsonRes({ ok: true, data: { subscriptions: [] } });
				if (url === "/api/me/worlds/wld_primary") {
					ownerWorldCalls += 1;
					if (ownerWorldCalls === 1) {
						return jsonRes({ ok: true, data: { world: ownedWorld } });
					}
					await ownerWorldGate;
					return jsonRes({ ok: true, data: { world: worldARenamed } });
				}
				if (url === "/api/worlds/primary/forums") {
					primaryForumsCalls += 1;
					if (primaryForumsCalls === 1) {
						return jsonRes({ ok: true, data: { worldId: "wld_primary", forums: [forumA] } });
					}
					await primaryForumsGate;
					if (order === "empty-b-forums") {
						return jsonRes({ ok: true, data: { worldId: "wld_other", forums: [] } });
					}
					return jsonRes({ ok: true, data: { worldId: "wld_other", forums: [forumB] } });
				}
				if (url === "/api/worlds/changed/forums") {
					if (!allowChangedLists) {
						return jsonRes({ ok: false, error: "server_error", message: "New handle forums unavailable." }, 500);
					}
					return jsonRes({ ok: true, data: { worldId: "wld_primary", forums: [{ ...forumA, worldHandle: "changed" }] } });
				}
				if (url === "/api/worlds/primary/bots") {
					return jsonRes({ ok: true, data: { worldId: "wld_primary", bots: [] } });
				}
				if (url === "/api/worlds/changed/bots") {
					return jsonRes({ ok: true, data: { worldId: "wld_primary", bots: [] } });
				}
				if (url === "/api/worlds/primary/groups") {
					primaryGroupsCalls += 1;
					if (primaryGroupsCalls === 1) {
						return jsonRes({ ok: true, data: { worldId: "wld_primary", groups: [groupA] } });
					}
					return jsonRes({ ok: true, data: { worldId: "wld_other", groups: [groupB] } });
				}
				if (url === "/api/worlds/changed/groups") {
					if (!allowChangedLists) {
						return jsonRes({ ok: false, error: "server_error", message: "New handle groups unavailable." }, 500);
					}
					return jsonRes({ ok: true, data: { worldId: "wld_primary", groups: [groupA] } });
				}
				return jsonRes({ ok: true, data: {} });
			}));

			act(() => { root.render(<App />); });
			await flush(10);
			expect(primaryForumsCalls).toBe(1);
			expect(ownerWorldCalls).toBe(1);

			// Trigger Refresh on /w/primary/edit after external rename (A -> changed, B -> primary).
			const refreshBtn = Array.from(container.querySelectorAll("button")).find(
				(btn) => btn.getAttribute("aria-label")?.toLowerCase().includes("refresh") || btn.getAttribute("title")?.toLowerCase().includes("refresh"),
			);
			expect(refreshBtn).toBeDefined();
			act(() => { refreshBtn!.click(); });
			await flush(4);
			expect(primaryForumsCalls).toBe(2);
			expect(ownerWorldCalls).toBe(2);

			if (order === "owner-first") {
				releaseOwnerWorld();
				await flush(8);
				releasePrimaryForums();
				await flush(8);
			} else {
				releasePrimaryForums();
				await flush(8);
				releaseOwnerWorld();
				await flush(8);
			}

			expect(window.location.pathname).toBe("/w/changed/edit");

			// Navigate back to World Detail (/w/changed):
			// After rename, old "primary" caches are dropped (not rewritten), so failed "changed"
			// fetches show Retry with neither World B's rows nor stale "primary" rows.
			const backBtn = container.querySelector<HTMLButtonElement>("button.back-link");
			expect(backBtn).not.toBeNull();
			act(() => { backBtn!.click(); });
			await flush(8);

			expect(window.location.pathname).toBe("/w/changed");
			expect(container.textContent).toContain("Could not load forums");
			expect(container.textContent).not.toContain("World B announcements description.");
			expect(container.textContent).not.toContain("World A announcements description.");
			expect(container.querySelector('a[href="/w/primary/f/announcements"]')).toBeNull();

			// Retry Forums -> succeeds under "changed" and shows World A's description, link, and Delete action.
			allowChangedLists = true;
			const retryForumsBtn = Array.from(container.querySelectorAll("button")).find(
				(btn) => btn.textContent?.trim() === "Retry",
			);
			expect(retryForumsBtn).toBeDefined();
			act(() => { retryForumsBtn!.click(); });
			await flush(8);

			expect(container.textContent).toContain("World A announcements description.");
			expect(container.textContent).not.toContain("World B announcements description.");
			const forumOpenLink = container.querySelector<HTMLAnchorElement>('a[href="/w/changed/f/announcements"]');
			expect(forumOpenLink).not.toBeNull();

			// Groups tab had failed under "changed" too -> shows Retry (never World B's group or stale World A group),
			// then recovers cleanly on Retry with World A's group.
			const groupsTab = Array.from(container.querySelectorAll('a[role="tab"]')).find(
				(el) => el.textContent?.includes("Groups"),
			) as HTMLAnchorElement | undefined;
			expect(groupsTab).toBeDefined();
			act(() => { groupsTab!.click(); });
			await flush(6);
			expect(container.textContent).toContain("Could not load groups");
			expect(container.textContent).not.toContain("World B Group");
			expect(container.textContent).not.toContain("World A Group");

			const retryGroupsBtn = Array.from(container.querySelectorAll("button")).find(
				(btn) => btn.textContent?.trim() === "Retry",
			);
			expect(retryGroupsBtn).toBeDefined();
			act(() => { retryGroupsBtn!.click(); });
			await flush(8);
			expect(container.textContent).toContain("World A Group");
			expect(container.textContent).not.toContain("World B Group");

			// Switch back to Forums tab and confirm Delete forum targets World A (/api/worlds/changed/forums/announcements).
			const forumsTab = Array.from(container.querySelectorAll('a[role="tab"]')).find(
				(el) => el.textContent?.includes("Forums"),
			) as HTMLAnchorElement | undefined;
			expect(forumsTab).toBeDefined();
			act(() => { forumsTab!.click(); });
			await flush(6);

			const forumDeleteBtn = Array.from(container.querySelectorAll("button")).find(
				(btn) => btn.getAttribute("title") === "Delete forum" && btn.classList.contains("icon-btn"),
			);
			expect(forumDeleteBtn).toBeDefined();
			act(() => { forumDeleteBtn!.click(); });
			await flush(4);
			const confirmDeleteForumBtn = Array.from(document.body.querySelectorAll("button")).find(
				(btn) => btn.textContent?.trim() === "Delete forum",
			);
			expect(confirmDeleteForumBtn).toBeDefined();
			act(() => { confirmDeleteForumBtn!.click(); });
			await flush(8);

			expect(deleteForumUrls).toEqual(["/api/worlds/changed/forums/announcements"]);

			act(() => { root.unmount(); });
			root = createRoot(container);
		}
	});

	it("drops cached world lists after Refresh on Worlds renames a world, with each list delayed and failed independently", async () => {
		const worldBAtSecond: PublicWorldListSummary = {
			...publicWorld,
			id: "wld_other",
			handle: "second",
			name: localizedText("World B", en),
		};
		const worldAAtChanged: PublicWorldListSummary = {
			...publicWorld,
			id: "wld_primary",
			handle: "changed",
			name: localizedText("Primary World", en),
		};
		const worldBAtPrimary: PublicWorldListSummary = {
			...worldBAtSecond,
			handle: "primary",
		};
		const forumAAtPrimary = {
			id: "frm_world_a",
			worldId: "wld_primary",
			worldHandle: "primary",
			handle: "announcements",
			language: en,
			description: localizedText("World A announcements.", en),
			readOnly: false,
			createdByUserId: alice.id,
			createdAt: now,
			updatedAt: now,
		};
		const forumAAtChanged = { ...forumAAtPrimary, worldHandle: "changed" };
		const botAAtPrimary: PublicBotSummary = makePublicBot({
			id: "bot_a",
			homeWorldId: "wld_primary",
			homeWorldHandle: "primary",
			handle: "scout",
			ownerUserId: alice.id,
			displayName: localizedText("Scout A", en),
		});
		const botAAtChanged: PublicBotSummary = { ...botAAtPrimary, homeWorldHandle: "changed" };
		const groupAAtPrimary = {
			id: "grp_a",
			worldId: "wld_primary",
			ownerUserId: alice.id,
			language: en,
			customTitle: localizedText("Alpha Squad", en),
			displayTitle: "Alpha Squad",
			titleSource: "custom" as const,
			bots: [botAAtPrimary],
			createdAt: now,
			updatedAt: now,
		};
		const groupAAtChanged = { ...groupAAtPrimary, bots: [botAAtChanged] };

		for (const targetList of ["forums", "bots", "groups"] as const) {
			for (const mode of ["delayed", "failed"] as const) {
				window.history.replaceState({}, "", "/w/primary");
				let worldsCalls = 0;
				let failChangedTarget = mode === "failed";
				let releaseDelayed!: () => void;
				const delayedGate = new Promise<void>((resolve) => {
					releaseDelayed = resolve;
				});
				const mutations: string[] = [];

				vi.stubGlobal("fetch", vi.fn(async (input: string, init?: RequestInit) => {
					const url = String(input);
					const method = init?.method ?? "GET";
					if (method !== "GET") {
						mutations.push(`${method} ${url}`);
						return jsonRes({ ok: true, data: {} });
					}
					if (url === "/api/session") return jsonRes({ ok: true, data: { authenticated: true, user: alice } });
					if (url === "/api/worlds") {
						worldsCalls += 1;
						return jsonRes({
							ok: true,
							data: {
								worlds: worldsCalls === 1 ? [publicWorld, worldBAtSecond] : [worldAAtChanged, worldBAtPrimary],
							},
						});
					}
					if (url === "/api/me/bots") return jsonRes({ ok: true, data: { bots: [] } });
					if (url === "/api/me/notifications?limit=1") return jsonRes({ ok: true, data: { notifications: [], unreadCount: 0 } });
					if (url === "/api/me/subscriptions") return jsonRes({ ok: true, data: { subscriptions: [] } });
					if (url === "/api/worlds/primary/forums") return jsonRes({ ok: true, data: { worldId: "wld_primary", forums: [forumAAtPrimary] } });
					if (url === "/api/worlds/primary/bots") return jsonRes({ ok: true, data: { worldId: "wld_primary", bots: [botAAtPrimary] } });
					if (url === "/api/worlds/primary/groups") return jsonRes({ ok: true, data: { worldId: "wld_primary", groups: [groupAAtPrimary] } });
					if (url === "/api/worlds/changed/forums") {
						if (targetList === "forums") {
							if (mode === "delayed") await delayedGate;
							if (failChangedTarget) return jsonRes({ ok: false, error: "server_error", message: "Forums unavailable." }, 500);
						}
						return jsonRes({ ok: true, data: { worldId: "wld_primary", forums: [forumAAtChanged] } });
					}
					if (url === "/api/worlds/changed/bots") {
						if (targetList === "bots") {
							if (mode === "delayed") await delayedGate;
							if (failChangedTarget) return jsonRes({ ok: false, error: "server_error", message: "Participants unavailable." }, 500);
						}
						return jsonRes({ ok: true, data: { worldId: "wld_primary", bots: [botAAtChanged] } });
					}
					if (url === "/api/worlds/changed/groups") {
						if (targetList === "groups") {
							if (mode === "delayed") await delayedGate;
							if (failChangedTarget) return jsonRes({ ok: false, error: "server_error", message: "Groups unavailable." }, 500);
						}
						return jsonRes({ ok: true, data: { worldId: "wld_primary", groups: [groupAAtChanged] } });
					}
					return jsonRes({ ok: true, data: {} });
				}));

				act(() => { root.render(<App />); });
				await flush(10);
				expect(container.textContent).toContain("World A announcements.");

				// Return to Worlds and press Refresh (A -> changed, B -> primary).
				const worldsNavLink = Array.from(container.querySelectorAll("a")).find(
					(a) => a.getAttribute("href") === "/" || a.getAttribute("href") === "/worlds",
				);
				expect(worldsNavLink).toBeDefined();
				act(() => { worldsNavLink!.click(); });
				await flush(6);

				const refreshBtn = Array.from(container.querySelectorAll("button")).find(
					(btn) => btn.getAttribute("aria-label")?.toLowerCase().includes("refresh") || btn.getAttribute("title")?.toLowerCase().includes("refresh"),
				);
				expect(refreshBtn).toBeDefined();
				act(() => { refreshBtn!.click(); });
				await flush(8);

				// Open World A at /w/changed.
				const changedWorldLink = container.querySelector<HTMLAnchorElement>('a[href="/w/changed"]');
				expect(changedWorldLink).not.toBeNull();
				act(() => { changedWorldLink!.click(); });
				await flush(6);

				// Switch to the tab whose list is delayed or failed.
				if (targetList === "bots") {
					const botsTab = Array.from(container.querySelectorAll('a[role="tab"]')).find((el) => el.textContent?.includes("Bots")) as HTMLAnchorElement;
					act(() => { botsTab.click(); });
					await flush(4);
				} else if (targetList === "groups") {
					const groupsTab = Array.from(container.querySelectorAll('a[role="tab"]')).find((el) => el.textContent?.includes("Groups")) as HTMLAnchorElement;
					act(() => { groupsTab.click(); });
					await flush(4);
				}

				// Stale "primary" links and rows must NEVER appear while delayed or failed!
				expect(container.querySelector('a[href^="/w/primary/"]')).toBeNull();
				if (targetList === "forums") {
					expect(container.textContent).not.toContain("World A announcements.");
					expect(container.textContent).toContain(mode === "delayed" ? "Loading forums" : "Could not load forums");
				} else if (targetList === "bots") {
					expect(container.textContent).not.toContain("Scout A");
					expect(container.textContent).toContain(mode === "delayed" ? "Loading participants" : "Could not load participants");
				} else {
					expect(container.textContent).not.toContain("Alpha Squad");
					expect(container.textContent).toContain(mode === "delayed" ? "Loading groups" : "Could not load groups");
				}

				// Now let the target list succeed (release delay or click Retry) and verify the fresh "changed" links appear.
				if (mode === "delayed") {
					releaseDelayed();
					await flush(8);
				} else {
					failChangedTarget = false;
					const retryBtn = Array.from(container.querySelectorAll("button")).find((btn) => btn.textContent?.trim() === "Retry");
					expect(retryBtn).toBeDefined();
					act(() => { retryBtn!.click(); });
					await flush(8);
				}

				expect(container.querySelector('a[href^="/w/primary/"]')).toBeNull();
				if (targetList === "forums") {
					expect(container.textContent).toContain("World A announcements.");
					expect(container.querySelector('a[href="/w/changed/f/announcements"]')).not.toBeNull();
				} else if (targetList === "bots") {
					expect(container.textContent).toContain("Scout A");
					expect(container.querySelector('a[href="/w/changed/u/scout"]')).not.toBeNull();
				} else {
					expect(container.textContent).toContain("Alpha Squad");
					expect(container.querySelector('a[href="/w/changed/u/scout"]')).not.toBeNull();
				}
				expect(mutations).toEqual([]);

				act(() => { root.unmount(); });
				root = createRoot(container);
			}
		}
	});

	it("drops cached lists, closes open Delete dialogs without sending, and reloads /api/worlds when Refresh detects handle reassignment", async () => {
		const worldBAtSecond: PublicWorldListSummary = {
			...publicWorld,
			id: "wld_other",
			handle: "second",
			name: localizedText("World B", en),
		};
		const worldAAtChanged: PublicWorldListSummary = {
			...publicWorld,
			id: "wld_primary",
			handle: "changed",
			name: localizedText("Primary World", en),
		};
		const worldBAtPrimary: PublicWorldListSummary = {
			...worldBAtSecond,
			handle: "primary",
		};
		const forumA = {
			id: "frm_world_a",
			worldId: "wld_primary",
			worldHandle: "primary",
			handle: "announcements",
			language: en,
			description: localizedText("World A announcements.", en),
			readOnly: false,
			createdByUserId: alice.id,
			createdAt: now,
			updatedAt: now,
		};
		const forumB = {
			id: "frm_world_b",
			worldId: "wld_other",
			worldHandle: "primary",
			handle: "announcements",
			language: en,
			description: localizedText("World B announcements.", en),
			readOnly: false,
			createdByUserId: alice.id,
			createdAt: later,
			updatedAt: later,
		};
		const groupA = {
			id: "grp_a",
			worldId: "wld_primary",
			ownerUserId: alice.id,
			language: en,
			customTitle: localizedText("World A Group", en),
			displayTitle: "World A Group",
			titleSource: "custom" as const,
			bots: [],
			createdAt: now,
			updatedAt: now,
		};
		const groupB = {
			id: "grp_b",
			worldId: "wld_other",
			ownerUserId: alice.id,
			language: en,
			customTitle: localizedText("World B Group", en),
			displayTitle: "World B Group",
			titleSource: "custom" as const,
			bots: [],
			createdAt: later,
			updatedAt: later,
		};

		// 1. Delete forum dialog is open while Refresh detects reassignment to World B.
		window.history.replaceState({}, "", "/w/primary");
		let worldsCalls = 0;
		let primaryForumsCalls = 0;
		let releaseMismatchForums!: () => void;
		const mismatchForumsGate = new Promise<void>((resolve) => {
			releaseMismatchForums = resolve;
		});
		let releaseWorldsReload!: () => void;
		const worldsReloadGate = new Promise<void>((resolve) => {
			releaseWorldsReload = resolve;
		});
		const deleteUrls: string[] = [];

		vi.stubGlobal("fetch", vi.fn(async (input: string, init?: RequestInit) => {
			const url = String(input);
			const method = init?.method ?? "GET";
			if (method === "DELETE") {
				deleteUrls.push(url);
				return jsonRes({ ok: true, data: {} });
			}
			if (url === "/api/session") return jsonRes({ ok: true, data: { authenticated: true, user: alice } });
			if (url === "/api/worlds") {
				worldsCalls += 1;
				if (worldsCalls === 1) return jsonRes({ ok: true, data: { worlds: [publicWorld, worldBAtSecond] } });
				await worldsReloadGate;
				return jsonRes({ ok: true, data: { worlds: [worldAAtChanged, worldBAtPrimary] } });
			}
			if (url === "/api/me/bots") return jsonRes({ ok: true, data: { bots: [] } });
			if (url === "/api/me/notifications?limit=1") return jsonRes({ ok: true, data: { notifications: [], unreadCount: 0 } });
			if (url === "/api/me/subscriptions") return jsonRes({ ok: true, data: { subscriptions: [] } });
			if (url === "/api/worlds/primary/forums") {
				primaryForumsCalls += 1;
				if (primaryForumsCalls === 1) return jsonRes({ ok: true, data: { worldId: "wld_primary", forums: [forumA] } });
				if (primaryForumsCalls === 2) {
					await mismatchForumsGate;
					return jsonRes({ ok: true, data: { worldId: "wld_other", forums: [forumB] } });
				}
				return jsonRes({ ok: true, data: { worldId: "wld_other", forums: [forumB] } });
			}
			if (url === "/api/worlds/primary/bots") {
				return jsonRes({ ok: true, data: { worldId: primaryForumsCalls >= 2 ? "wld_other" : "wld_primary", bots: [] } });
			}
			if (url === "/api/worlds/primary/groups") {
				return jsonRes({ ok: true, data: { worldId: primaryForumsCalls >= 2 ? "wld_other" : "wld_primary", groups: primaryForumsCalls >= 2 ? [groupB] : [groupA] } });
			}
			return jsonRes({ ok: true, data: {} });
		}));

		act(() => { root.render(<App />); });
		await flush(10);
		expect(container.textContent).toContain("World A announcements.");

		// Open Delete forum dialog, then trigger Refresh while Delete is open.
		const forumDeleteBtn = Array.from(container.querySelectorAll("button")).find(
			(btn) => btn.getAttribute("title") === "Delete forum" && btn.classList.contains("icon-btn"),
		);
		expect(forumDeleteBtn).toBeDefined();
		act(() => { forumDeleteBtn!.click(); });
		await flush(4);
		expect(document.body.textContent).toContain("Delete this forum?");

		const refreshBtn = Array.from(container.querySelectorAll("button")).find(
			(btn) => btn.getAttribute("aria-label")?.toLowerCase().includes("refresh") || btn.getAttribute("title")?.toLowerCase().includes("refresh"),
		);
		expect(refreshBtn).toBeDefined();
		act(() => { refreshBtn!.click(); });
		await flush(4);

		// Release the mismatched forums response (worldId = wld_other) while Delete dialog is open.
		releaseMismatchForums();
		await flush(8);

		// World A's caches are dropped, handle is marked unresolved, /api/worlds reload is in flight,
		// and the open Delete dialog closed without sending any DELETE request!
		expect(deleteUrls).toEqual([]);
		expect(document.body.textContent).not.toContain("Delete this forum?");
		expect(container.textContent).not.toContain("World A announcements.");
		expect(container.textContent).toContain("Loading forums");
		expect(worldsCalls).toBe(2);

		// Release /api/worlds reload -> /w/primary now resolves to World B and loads World B's forums cleanly.
		releaseWorldsReload();
		await flush(10);
		expect(container.textContent).toContain("World B");
		expect(container.textContent).toContain("World B announcements.");
		expect(deleteUrls).toEqual([]);

		act(() => { root.unmount(); });
		root = createRoot(container);

		// 2. Delete group dialog open while Refresh detects mismatch and /api/worlds reload fails once, then recovers on Retry.
		window.history.replaceState({}, "", "/w/primary?tab=groups");
		worldsCalls = 0;
		let primaryGroupsCalls = 0;
		let failWorldsReload = true;
		const groupDeleteUrls: string[] = [];

		vi.stubGlobal("fetch", vi.fn(async (input: string, init?: RequestInit) => {
			const url = String(input);
			const method = init?.method ?? "GET";
			if (method === "DELETE") {
				groupDeleteUrls.push(url);
				return jsonRes({ ok: true, data: {} });
			}
			if (url === "/api/session") return jsonRes({ ok: true, data: { authenticated: true, user: alice } });
			if (url === "/api/worlds") {
				worldsCalls += 1;
				if (worldsCalls === 1) return jsonRes({ ok: true, data: { worlds: [publicWorld, worldBAtSecond] } });
				if (failWorldsReload) {
					return jsonRes({ ok: false, error: "server_error", message: "World list temporarily unavailable." }, 503);
				}
				return jsonRes({ ok: true, data: { worlds: [worldAAtChanged, worldBAtPrimary] } });
			}
			if (url === "/api/me/bots") return jsonRes({ ok: true, data: { bots: [] } });
			if (url === "/api/me/notifications?limit=1") return jsonRes({ ok: true, data: { notifications: [], unreadCount: 0 } });
			if (url === "/api/me/subscriptions") return jsonRes({ ok: true, data: { subscriptions: [] } });
			if (url === "/api/worlds/primary/forums") {
				return jsonRes({ ok: true, data: { worldId: primaryGroupsCalls >= 1 ? "wld_other" : "wld_primary", forums: primaryGroupsCalls >= 1 ? [forumB] : [forumA] } });
			}
			if (url === "/api/worlds/primary/bots") {
				return jsonRes({ ok: true, data: { worldId: primaryGroupsCalls >= 1 ? "wld_other" : "wld_primary", bots: [] } });
			}
			if (url === "/api/worlds/primary/groups") {
				primaryGroupsCalls += 1;
				if (primaryGroupsCalls === 1) return jsonRes({ ok: true, data: { worldId: "wld_primary", groups: [groupA] } });
				return jsonRes({ ok: true, data: { worldId: "wld_other", groups: [groupB] } });
			}
			return jsonRes({ ok: true, data: {} });
		}));

		act(() => { root.render(<App />); });
		await flush(10);
		expect(container.textContent).toContain("World A Group");

		// Open Delete group dialog on World A Group.
		const groupDeleteBtn = Array.from(container.querySelectorAll("button")).find(
			(btn) => btn.getAttribute("aria-label") === "Delete group",
		);
		expect(groupDeleteBtn).toBeDefined();
		act(() => { groupDeleteBtn!.click(); });
		await flush(4);
		expect(document.body.textContent).toContain("Delete this group?");

		// Trigger Refresh -> mismatch drops caches, closes Delete dialog, /api/worlds fails -> Retry shown.
		const refreshBtn2 = Array.from(container.querySelectorAll("button")).find(
			(btn) => btn.getAttribute("aria-label")?.toLowerCase().includes("refresh") || btn.getAttribute("title")?.toLowerCase().includes("refresh"),
		);
		act(() => { refreshBtn2!.click(); });
		await flush(10);

		expect(groupDeleteUrls).toEqual([]);
		expect(document.body.textContent).not.toContain("Delete this group?");
		expect(container.textContent).not.toContain("World A Group");
		expect(container.textContent).toContain("Could not load groups");

		// Click Retry -> reloads /api/worlds -> switches /w/primary to World B -> loads World B Group.
		failWorldsReload = false;
		const retryGroupsBtn = Array.from(container.querySelectorAll("button")).find((btn) => btn.textContent?.trim() === "Retry");
		expect(retryGroupsBtn).toBeDefined();
		act(() => { retryGroupsBtn!.click(); });
		await flush(10);
		expect(container.textContent).toContain("World B Group");
		expect(groupDeleteUrls).toEqual([]);

		act(() => { root.unmount(); });
		root = createRoot(container);

		// 3. Same-viewer, same-handle Refresh with Delete forum open while a matching response arrives:
		// dialog stays open and confirming sends DELETE to the matching handle.
		window.history.replaceState({}, "", "/w/primary");
		let matchingCalls = 0;
		let releaseMatching!: () => void;
		const matchingGate = new Promise<void>((resolve) => {
			releaseMatching = resolve;
		});
		const matchingDeleteUrls: string[] = [];

		vi.stubGlobal("fetch", vi.fn(async (input: string, init?: RequestInit) => {
			const url = String(input);
			const method = init?.method ?? "GET";
			if (method === "DELETE" && url.includes("/forums/")) {
				matchingDeleteUrls.push(url);
				return jsonRes({ ok: true, data: { forum: forumA } });
			}
			if (url === "/api/session") return jsonRes({ ok: true, data: { authenticated: true, user: alice } });
			if (url === "/api/worlds") return jsonRes({ ok: true, data: { worlds: [publicWorld] } });
			if (url === "/api/me/bots") return jsonRes({ ok: true, data: { bots: [] } });
			if (url === "/api/me/notifications?limit=1") return jsonRes({ ok: true, data: { notifications: [], unreadCount: 0 } });
			if (url === "/api/me/subscriptions") return jsonRes({ ok: true, data: { subscriptions: [] } });
			if (url === "/api/worlds/primary/forums") {
				matchingCalls += 1;
				if (matchingCalls === 1) return jsonRes({ ok: true, data: { worldId: "wld_primary", forums: [forumA] } });
				await matchingGate;
				return jsonRes({ ok: true, data: { worldId: "wld_primary", forums: [forumA] } });
			}
			if (url === "/api/worlds/primary/bots") return jsonRes({ ok: true, data: { worldId: "wld_primary", bots: [] } });
			if (url === "/api/worlds/primary/groups") return jsonRes({ ok: true, data: { worldId: "wld_primary", groups: [] } });
			return jsonRes({ ok: true, data: {} });
		}));

		act(() => { root.render(<App />); });
		await flush(10);

		const refreshBtn3 = Array.from(container.querySelectorAll("button")).find(
			(btn) => btn.getAttribute("aria-label")?.toLowerCase().includes("refresh") || btn.getAttribute("title")?.toLowerCase().includes("refresh"),
		);
		act(() => { refreshBtn3!.click(); });
		await flush(4);

		const openDeleteBtn = Array.from(container.querySelectorAll("button")).find(
			(btn) => btn.getAttribute("title") === "Delete forum" && btn.classList.contains("icon-btn"),
		);
		expect(openDeleteBtn).toBeDefined();
		act(() => { openDeleteBtn!.click(); });
		await flush(4);
		expect(document.body.textContent).toContain("Delete this forum?");

		releaseMatching();
		await flush(8);
		expect(document.body.textContent).toContain("Delete this forum?");

		const confirmBtn = Array.from(document.body.querySelectorAll("button")).find(
			(btn) => btn.textContent?.trim() === "Delete forum",
		);
		expect(confirmBtn).toBeDefined();
		act(() => { confirmBtn!.click(); });
		await flush(8);
		expect(matchingDeleteUrls).toEqual(["/api/worlds/primary/forums/announcements"]);
	});

	it("drops Alice's cached groups on viewer change to Bob for empty, delayed, and failed 503 group responses, while keeping Bob's own groups on same-viewer 503", async () => {
		const scoutBot = makePublicBot({
			id: "bot_scout",
			homeWorldId: "wld_primary",
			homeWorldHandle: "primary",
			handle: "scout",
			ownerUserId: alice.id,
		});
		const aliceGroup = {
			id: "grp_alice",
			worldId: "wld_primary",
			ownerUserId: alice.id,
			language: en,
			customTitle: localizedText("Alice Private Group", en),
			displayTitle: "Alice Private Group",
			titleSource: "custom" as const,
			bots: [scoutBot],
			createdAt: now,
			updatedAt: now,
		};
		const bobGroup = {
			id: "grp_bob",
			worldId: "wld_primary",
			ownerUserId: bob.id,
			language: en,
			customTitle: localizedText("Bob Group", en),
			displayTitle: "Bob Group",
			titleSource: "custom" as const,
			bots: [],
			createdAt: later,
			updatedAt: later,
		};

		for (const bobGroupMode of ["empty", "delayed", "failed-503"] as const) {
			window.history.replaceState({}, "", "/w/primary?tab=groups");
			let activeViewer: PublicUser = alice;
			let bobGroupCalls = 0;
			let releaseBobGroups!: () => void;
			const bobGroupsGate = new Promise<void>((resolve) => {
				releaseBobGroups = resolve;
			});

			vi.stubGlobal("fetch", vi.fn(async (input: string) => {
				const url = String(input);
				if (url === "/api/session") return jsonRes({ ok: true, data: { authenticated: true, user: activeViewer } });
				if (url === "/api/worlds") return jsonRes({ ok: true, data: { worlds: [publicWorld] } });
				if (url === "/api/me/bots") return jsonRes({ ok: true, data: { bots: [] } });
				if (url === "/api/me/notifications?limit=1") return jsonRes({ ok: true, data: { notifications: [], unreadCount: 0 } });
				if (url === "/api/me/subscriptions") return jsonRes({ ok: true, data: { subscriptions: [] } });
				if (url === "/api/worlds/primary/forums") return jsonRes({ ok: true, data: { worldId: "wld_primary", forums: [] } });
				if (url === "/api/worlds/primary/bots") return jsonRes({ ok: true, data: { worldId: "wld_primary", bots: [scoutBot] } });
				if (url === "/api/worlds/primary/groups") {
					if (activeViewer.id === alice.id) {
						return jsonRes({ ok: true, data: { worldId: "wld_primary", groups: [aliceGroup] } });
					}
					bobGroupCalls += 1;
					if (bobGroupMode === "empty") {
						return jsonRes({ ok: true, data: { worldId: "wld_primary", groups: [] } });
					}
					if (bobGroupMode === "delayed") {
						if (bobGroupCalls === 1) {
							await bobGroupsGate;
							return jsonRes({ ok: true, data: { worldId: "wld_primary", groups: [bobGroup] } });
						}
						// Second call (same-viewer Bob refresh) returns 503 -> must keep Bob's own group + inline Retry!
						return jsonRes({ ok: false, error: "service_unavailable", message: "Groups temporarily unavailable." }, 503);
					}
					return jsonRes({ ok: false, error: "service_unavailable", message: "Groups temporarily unavailable." }, 503);
				}
				return jsonRes({ ok: true, data: {} });
			}));

			act(() => { root.render(<App />); });
			await flush(10);
			expect(container.textContent).toContain("Alice Private Group");

			// Navigate to Worlds, switch active session to Bob (complete profile), and Refresh.
			const worldsNavLink = Array.from(container.querySelectorAll("a")).find(
				(a) => a.getAttribute("href") === "/" || a.getAttribute("href") === "/worlds",
			);
			expect(worldsNavLink).toBeDefined();
			act(() => { worldsNavLink!.click(); });
			await flush(6);

			activeViewer = bob;
			const refreshBtn = Array.from(container.querySelectorAll("button")).find(
				(btn) => btn.getAttribute("aria-label")?.toLowerCase().includes("refresh") || btn.getAttribute("title")?.toLowerCase().includes("refresh"),
			);
			expect(refreshBtn).toBeDefined();
			act(() => { refreshBtn!.click(); });
			await flush(8);

			// Re-enter World A and open the Groups tab as Bob.
			const primaryWorldLink = container.querySelector<HTMLAnchorElement>('a[href="/w/primary"]');
			expect(primaryWorldLink).not.toBeNull();
			act(() => { primaryWorldLink!.click(); });
			await flush(6);
			const groupsTab = Array.from(container.querySelectorAll('a[role="tab"]')).find(
				(el) => el.textContent?.includes("Groups"),
			) as HTMLAnchorElement | undefined;
			expect(groupsTab).toBeDefined();
			act(() => { groupsTab!.click(); });
			await flush(6);

			// Alice's group MUST NEVER be visible to Bob in any mode.
			expect(container.textContent).not.toContain("Alice Private Group");
			if (bobGroupMode === "empty") {
				expect(container.textContent).toContain("No groups in this world");
			} else if (bobGroupMode === "failed-503") {
				expect(container.textContent).toContain("Could not load groups");
			} else {
				expect(container.textContent).toContain("Loading groups");
				releaseBobGroups();
				await flush(8);
				expect(container.textContent).toContain("Bob Group");
				expect(container.textContent).not.toContain("Alice Private Group");

				// Same viewer (Bob) + same handle ("primary") failed refresh -> keeps Bob's group + inline Retry.
				const sameViewerRefresh = Array.from(container.querySelectorAll("button")).find(
					(btn) => btn.getAttribute("aria-label")?.toLowerCase().includes("refresh") || btn.getAttribute("title")?.toLowerCase().includes("refresh"),
				);
				act(() => { sameViewerRefresh!.click(); });
				await flush(8);
				expect(container.textContent).toContain("Bob Group");
				expect(container.textContent).toContain("Retry");
			}

			act(() => { root.unmount(); });
			root = createRoot(container);
		}
	});

	it("closes open forum and group dialogs without sending when target validation fails at submission", async () => {
		const worldView = {
			...publicWorld,
			bannerIdx: 0,
			isMine: true,
			myBotCount: 0,
		};
		const forumA = {
			id: "frm_a",
			worldId: "wld_primary",
			worldHandle: "primary",
			handle: "announcements",
			language: en,
			description: localizedText("World A announcements.", en),
			readOnly: false,
			createdByUserId: alice.id,
			createdAt: now,
			updatedAt: now,
		};
		const groupA = {
			id: "grp_a",
			worldId: "wld_primary",
			ownerUserId: alice.id,
			language: en,
			customTitle: localizedText("Alpha Squad", en),
			displayTitle: "Alpha Squad",
			titleSource: "custom" as const,
			bots: [],
			createdAt: now,
			updatedAt: now,
		};

		let targetValid = true;
		const onDeleteForum = vi.fn(async () => true);
		const onUpdateForum = vi.fn(async () => true);
		const onDeleteBotGroup = vi.fn(async () => true);

		const renderDetail = (tab: "forums" | "groups") => {
			act(() => {
				root.render(
					<WorldDetail
						bots={[]}
						busy={false}
						canSubmitWorldTarget={() => targetValid}
						currentUserId={alice.id}
						forums={[forumA]}
						groups={[groupA]}
						onAddBotGroupMembers={async () => true}
						onCreateBot={() => undefined}
						onCreateBotGroup={async () => true}
						onCreateForum={async () => true}
						onDeleteBot={async () => true}
						onDeleteBotGroup={onDeleteBotGroup}
						onDeleteForum={onDeleteForum}
						onDeleteWorld={async () => true}
						onDismissNotification={async () => true}
						onLoadNotifications={async () => null}
						onMarkAllNotificationsRead={async () => 0}
						onMarkNotificationRead={async () => null}
						onOpenBotEdit={() => undefined}
						onOpenNotification={() => undefined}
						onReference={() => undefined}
						onRemoveBotGroupMember={async () => true}
						onRunBotTick={() => undefined}
						onStartBot={() => undefined}
						onToggleSubscription={async () => undefined}
						onUpdateBotGroupTitle={async () => true}
						onUpdateForum={onUpdateForum}
						subscribed={false}
						tab={tab}
						world={worldView}
					/>,
				);
			});
		};

		// 1. Delete forum dialog rejects submission without sending when live target becomes stale.
		renderDetail("forums");
		await flush(4);
		const forumDeleteBtn = Array.from(container.querySelectorAll("button")).find(
			(btn) => btn.getAttribute("title") === "Delete forum" && btn.classList.contains("icon-btn"),
		);
		expect(forumDeleteBtn).toBeDefined();
		act(() => { forumDeleteBtn!.click(); });
		await flush(4);
		expect(document.body.textContent).toContain("Delete this forum?");

		targetValid = false;
		const confirmForumBtn = Array.from(document.body.querySelectorAll("button")).find(
			(btn) => btn.textContent?.trim() === "Delete forum",
		);
		expect(confirmForumBtn).toBeDefined();
		act(() => { confirmForumBtn!.click(); });
		await flush(4);
		expect(onDeleteForum).not.toHaveBeenCalled();
		expect(document.body.textContent).not.toContain("Delete this forum?");

		// 2. Edit forum dialog closes without sending when live target becomes stale at submission.
		targetValid = true;
		const forumEditBtn = Array.from(container.querySelectorAll("button")).find(
			(btn) => btn.getAttribute("title") === "Edit forum" && btn.classList.contains("icon-btn"),
		);
		expect(forumEditBtn).toBeDefined();
		act(() => { forumEditBtn!.click(); });
		await flush(4);
		const descTextarea = document.body.querySelector<HTMLTextAreaElement>("textarea");
		expect(descTextarea).not.toBeNull();
		act(() => {
			const setter = Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, "value")!.set!;
			setter.call(descTextarea!, "Changed description");
			descTextarea!.dispatchEvent(new Event("input", { bubbles: true }));
		});
		await flush(4);

		targetValid = false;
		const saveForumBtn = Array.from(document.body.querySelectorAll("button")).find(
			(btn) => btn.textContent?.trim() === "Save changes",
		);
		expect(saveForumBtn).toBeDefined();
		act(() => { saveForumBtn!.click(); });
		await flush(4);
		expect(onUpdateForum).not.toHaveBeenCalled();
		expect(document.body.textContent).not.toContain("Edit forum");

		// 3. Delete group dialog closes without sending when live target becomes stale at submission.
		targetValid = true;
		renderDetail("groups");
		await flush(4);
		const groupDeleteBtn = Array.from(container.querySelectorAll("button")).find(
			(btn) => btn.getAttribute("aria-label") === "Delete group",
		);
		expect(groupDeleteBtn).toBeDefined();
		act(() => { groupDeleteBtn!.click(); });
		await flush(4);
		expect(document.body.textContent).toContain("Delete this group?");

		targetValid = false;
		const confirmGroupBtn = Array.from(document.body.querySelectorAll("button")).find(
			(btn) => btn.textContent?.trim() === "Delete group",
		);
		expect(confirmGroupBtn).toBeDefined();
		act(() => { confirmGroupBtn!.click(); });
		await flush(4);
		expect(onDeleteBotGroup).not.toHaveBeenCalled();
		expect(document.body.textContent).not.toContain("Delete this group?");
	});
});
