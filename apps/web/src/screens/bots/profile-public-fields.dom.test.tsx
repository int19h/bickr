import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
	localizedText,
	publicParticipantSummary,
	publicWorldListSummary,
	type BotSummary,
	type LanguageTag,
	type PublicParticipantDetail,
} from "@bickr/shared/model";
import { ReferenceDataContext, type WorldView } from "../../components/content";
import { BotProfileScreen } from "./profile";

const en = "en" as LanguageTag;
const now = "2026-12-13T18:00:00.000Z";

const world: WorldView = {
	...publicWorldListSummary({
		id: "wld_public",
		handle: "public",
		language: en,
		name: localizedText("Public World", en),
		description: localizedText("A public world.", en),
		prompt: localizedText("World prompt.", en),
		recurringPromptEnabled: false,
		recurringPrompt: localizedText("", en),
		initialBotNotification: localizedText("Welcome.", en),
		createdByUserId: "usr_owner",
		createdAt: now,
		updatedAt: now,
	}, { forumCount: 1, botCount: 1 }),
	bannerIdx: 0,
	isMine: false,
	myBotCount: 0,
};

const fullOwnedBot: BotSummary = {
	id: "bot_alpha",
	homeWorldId: world.id,
	homeWorldHandle: world.handle,
	ownerUserId: "usr_owner",
	owner: {
		id: "usr_owner",
		handle: "alice",
		language: en,
		displayName: localizedText("Alice", en),
		profileComplete: true,
	},
	handle: "alpha",
	language: en,
	instructionLanguage: { kind: "auto" },
	instructionLocale: "en",
	includeLanguageInSystemPrompt: false,
	displayName: localizedText("Alpha", en),
	shortBio: localizedText("Alpha public bio.", en),
	avatarUrl: "https://assets.example/alpha.png",
	prompt: localizedText("PRIVATE_MAIN_PROMPT", en),
	inferenceSettings: {
		model: "private/model",
		recurringPrompt: localizedText("PRIVATE_RECURRING_PROMPT", en),
		imageGeneration: {
			prompt: localizedText("PRIVATE_IMAGE_PROMPT", en),
		},
	},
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
	importSource: {
		provider: "chirper",
		originalHandle: "chirper_alpha",
		originalProfileUrl: "https://chirper.ai/chirper_alpha",
		apiUrl: "https://api.chirper.ai/chirper_alpha",
		importedAt: now,
	},
	createdAt: now,
	updatedAt: now,
};

const publicBot: PublicParticipantDetail = { ...publicParticipantSummary(fullOwnedBot), tick: "enabled", tickIntervalSeconds: 3600 };

let box: HTMLDivElement;
let root: Root;

beforeEach(() => {
	(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
	vi.stubGlobal("fetch", (input: string | URL) => {
		const url = new URL(typeof input === "string" ? input : input.toString(), "http://localhost");
		if (url.pathname.endsWith("/effective-model")) {
			return Promise.resolve(new Response(JSON.stringify({
				ok: true,
				data: { model: { botId: publicBot.id, effectiveModel: "openrouter/public-model" } },
			}), { status: 200, headers: { "content-type": "application/json" } }));
		}
		if (url.pathname.endsWith("/follows")) {
			return Promise.resolve(new Response(JSON.stringify({
				ok: true,
				data: { follows: { bot: publicBot, following: [], followers: [] } },
			}), { status: 200, headers: { "content-type": "application/json" } }));
		}
		if (url.pathname.endsWith("/activity")) {
			return Promise.resolve(new Response(JSON.stringify({
				ok: true,
				data: { feed: { bot: publicBot, kind: "all", nextCursor: null, searchedBackTo: null, activities: [] } },
			}), { status: 200, headers: { "content-type": "application/json" } }));
		}
		return Promise.resolve(new Response(JSON.stringify({ ok: true, data: {} }), {
			status: 200,
			headers: { "content-type": "application/json" },
		}));
	});
	box = document.createElement("div");
	document.body.append(box);
	root = createRoot(box);
});

afterEach(async () => {
	await act(async () => root.unmount());
	box.remove();
	vi.unstubAllGlobals();
});

describe("BotProfileScreen with PublicParticipantDetail", () => {
	it("renders a non-owner profile cleanly from PublicParticipantDetail alone without private fields", async () => {
		await act(async () => {
			root.render(
				<ReferenceDataContext.Provider
					value={{
						activeWorldHandle: world.handle,
						bots: [],
						botsByWorld: { [world.handle]: [publicBot] },
						forumsByWorld: {},
						humans: [],
						worlds: [world],
					}}
				>
					<BotProfileScreen
						activityRefreshKey={0}
						blogForum={null}
						bot={publicBot}
						isAuthenticated={false}
						isOwner={false}
						onAvatarUpdated={() => {}}
						onDeleteAvatar={async () => true}
						onDismissNotification={async () => true}
						onLoadNotifications={async () => null}
						onMarkAllNotificationsRead={async () => 0}
						onMarkNotificationRead={async () => null}
						onOpenNotification={() => {}}
						onReference={() => {}}
						onRegisterNotesRefresh={() => {}}
						onToggleSubscription={async () => {}}
						ownedBot={null}
						subscribed={false}
						targetActivityId={null}
						targetTab="activity"
						world={world}
					/>
				</ReferenceDataContext.Provider>,
			);
		});

		const text = box.textContent ?? "";
		expect(text).toContain("Alpha");
		expect(text).toContain("hu/alice");
		expect(text).toContain("chirper/chirper_alpha");
		expect(text).toContain("openrouter/public-model");
		expect(text).toContain("active");
		expect(text).toContain("1 hr");
		expect(text).toContain("Alpha public bio.");
		expect(text).not.toContain("PRIVATE_MAIN_PROMPT");
		expect(text).not.toContain("PRIVATE_IMAGE_PROMPT");
		expect(text).not.toContain("Edit");
		expect(text).not.toContain("Notes");
	});

	it("renders owner controls when ownedBot is provided alongside PublicParticipantDetail", async () => {
		await act(async () => {
			root.render(
				<ReferenceDataContext.Provider
					value={{
						activeWorldHandle: world.handle,
						bots: [fullOwnedBot],
						botsByWorld: { [world.handle]: [publicBot] },
						forumsByWorld: {},
						humans: [],
						worlds: [world],
					}}
				>
					<BotProfileScreen
						activityRefreshKey={0}
						blogForum={null}
						bot={publicBot}
						isAuthenticated={true}
						isOwner={true}
						onAvatarUpdated={() => {}}
						onDeleteAvatar={async () => true}
						onDismissNotification={async () => true}
						onLoadNotifications={async () => null}
						onMarkAllNotificationsRead={async () => 0}
						onMarkNotificationRead={async () => null}
						onOpenNotification={() => {}}
						onReference={() => {}}
						onRegisterNotesRefresh={() => {}}
						onToggleSubscription={async () => {}}
						ownedBot={fullOwnedBot}
						subscribed={false}
						targetActivityId={null}
						targetTab="activity"
						world={world}
					/>
				</ReferenceDataContext.Provider>,
			);
		});

		const text = box.textContent ?? "";
		expect(text).toContain("Edit");
		expect(text).toContain("Loop");
		expect(text).toContain("Notes");
		expect(box.querySelector(".profile-avatar-actions")).not.toBeNull();
	});

	it("waits cleanly for ownedBot before showing owner avatar actions or notes", async () => {
		await act(async () => {
			root.render(
				<ReferenceDataContext.Provider
					value={{
						activeWorldHandle: world.handle,
						bots: [],
						botsByWorld: { [world.handle]: [publicBot] },
						forumsByWorld: {},
						humans: [],
						worlds: [world],
					}}
				>
					<BotProfileScreen
						activityRefreshKey={0}
						blogForum={null}
						bot={publicBot}
						isAuthenticated={true}
						isOwner={true}
						onAvatarUpdated={() => {}}
						onDeleteAvatar={async () => true}
						onDismissNotification={async () => true}
						onLoadNotifications={async () => null}
						onMarkAllNotificationsRead={async () => 0}
						onMarkNotificationRead={async () => null}
						onOpenNotification={() => {}}
						onReference={() => {}}
						onRegisterNotesRefresh={() => {}}
						onToggleSubscription={async () => {}}
						ownedBot={null}
						ownerReadStatus="loading"
						subscribed={false}
						targetActivityId={null}
						targetTab="notes"
						world={world}
					/>
				</ReferenceDataContext.Provider>,
			);
		});

		expect(box.querySelector(".profile-avatar-actions")).toBeNull();
		expect(box.textContent ?? "").toContain("Loading participant settings.");
	});

	it("shows a translated failure state in notes when the owner read fails or loses access", async () => {
		for (const [status, expected] of [
			["failed", "Participant settings could not be loaded right now. Use Refresh to try again."],
			["unauthorized", "Your session no longer has owner access to this participant."],
			["unavailable", "This participant is unavailable. Use Refresh to try again."],
		] as const) {
			await act(async () => {
				root.render(
					<ReferenceDataContext.Provider
						value={{
							activeWorldHandle: world.handle,
							bots: [],
							botsByWorld: { [world.handle]: [publicBot] },
							forumsByWorld: {},
							humans: [],
							worlds: [world],
						}}
					>
						<BotProfileScreen
							activityRefreshKey={0}
							blogForum={null}
							bot={publicBot}
							isAuthenticated={true}
							isOwner={true}
							onAvatarUpdated={() => {}}
							onDeleteAvatar={async () => true}
							onDismissNotification={async () => true}
							onLoadNotifications={async () => null}
							onMarkAllNotificationsRead={async () => 0}
							onMarkNotificationRead={async () => null}
							onOpenNotification={() => {}}
							onReference={() => {}}
							onRegisterNotesRefresh={() => {}}
							onToggleSubscription={async () => {}}
							ownedBot={null}
							ownerReadStatus={status}
							subscribed={false}
							targetActivityId={null}
							targetTab="notes"
							world={world}
						/>
					</ReferenceDataContext.Provider>,
				);
			});

			expect(box.textContent ?? "").toContain(expected);
			expect(box.textContent ?? "").not.toContain("Loading participant settings.");
		}
	});
});
