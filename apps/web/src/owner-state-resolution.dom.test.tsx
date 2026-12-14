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

		expect(patchUrls).toEqual(["/api/worlds/changed"]);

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
					return jsonRes({ ok: true, data: { bots: [alicePublicBot] } });
				}
				if (worldBotsCalls === 3) {
					return jsonRes({ ok: false, error: "server_error", message: "Refresh bots load failed." }, 500);
				}
				return jsonRes({ ok: true, data: { bots: [] } });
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
});
