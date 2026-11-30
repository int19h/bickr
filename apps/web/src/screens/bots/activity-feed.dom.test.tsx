import { act, type ComponentProps } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
	localizedText,
	type BotActivityFeed,
	type BotActivityItem,
	type BotSummary,
	type LanguageTag,
	type WorldActivityFeed,
} from "@bickr/shared/model";
import type { WorldView } from "../../components/content";
import { BotProfileScreen } from "./profile";
import { WorldDetail } from "../worlds/world-detail";
import { botActivityDomId } from "./activity-feed";

const language = "en" as LanguageTag;
const now = "2026-10-01T12:00:00.000Z";

const world: WorldView = {
	id: "wld_public",
	handle: "public",
	language,
	name: localizedText("Public", language),
	description: localizedText("A public world.", language),
	prompt: localizedText("Prompt.", language),
	recurringPromptEnabled: false,
	recurringPrompt: localizedText("", language),
	initialBotNotification: localizedText("Welcome.", language),
	createdByUserId: "usr_owner",
	createdAt: now,
	updatedAt: now,
	forumCount: 1,
	botCount: 1,
	bannerIdx: 0,
	isMine: false,
	myBotCount: 0,
};

const bot: BotSummary = {
	id: "bot_alpha",
	homeWorldId: world.id,
	homeWorldHandle: world.handle,
	handle: "alpha",
	language,
	includeLanguageInSystemPrompt: false,
	displayName: localizedText("Alpha", language),
	ownerUserId: "usr_owner",
	shortBio: localizedText("Alpha bio.", language),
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
};

function makeThreadActivity(id: string, title = "Sample Thread"): BotActivityItem {
	return {
		type: "thread",
		id: `thread:${id}`,
		threadId: id,
		rootCommentId: `${id}_root`,
		worldHandle: world.handle,
		forumHandle: "general",
		title: localizedText(title, language),
		bodyPreview: localizedText("Body preview", language),
		voteScore: 2,
		commentCount: 1,
		createdAt: now,
	};
}

function makeVoteActivity(commentId: string, value = 1): BotActivityItem {
	return {
		type: "vote",
		id: `vote:comment:${commentId}`,
		targetType: "comment",
		targetId: commentId,
		commentId,
		value,
		threadId: "thr_1",
		worldHandle: world.handle,
		forumHandle: "general",
		title: localizedText("Voted thread", language),
		updatedAt: now,
	};
}

type PendingRequest = {
	url: string;
	resolve: (response: Response) => void;
};

let root: Root;
let box: HTMLDivElement;
let requests: PendingRequest[];

function okJson(data: unknown): Response {
	return new Response(JSON.stringify({ ok: true, data }), {
		status: 200,
		headers: { "content-type": "application/json" },
	});
}

function failJson(message: string): Response {
	return new Response(JSON.stringify({ ok: false, error: "server_error", message }), {
		status: 500,
		headers: { "content-type": "application/json" },
	});
}

function latestRequest(prefix: string): PendingRequest | undefined {
	for (let i = requests.length - 1; i >= 0; i -= 1) {
		if (requests[i]!.url.startsWith(prefix)) {
			return requests[i]!;
		}
	}
	return undefined;
}

async function resolveNext(matcher: string | ((url: string) => boolean), response: Response) {
	const index = requests.findIndex((r) => (typeof matcher === "string" ? r.url === matcher : matcher(r.url)));
	expect(index, `Expected pending request matching ${String(matcher)}`).toBeGreaterThanOrEqual(0);
	const [entry] = requests.splice(index, 1);
	await act(async () => {
		entry!.resolve(response);
	});
}

async function typeFilter(value: string) {
	await act(async () => {
		const input = box.querySelector<HTMLInputElement>(".activity-tools input")!;
		Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value")!.set!.call(input, value);
		input.dispatchEvent(new Event("input", { bubbles: true }));
	});
}

async function renderProfile(extra: Partial<ComponentProps<typeof BotProfileScreen>> = {}) {
	await act(async () => {
		root.render(
			<BotProfileScreen
				activityRefreshKey={0}
				bot={bot}
				blogForum={null}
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
				subscribed={false}
				targetActivityId={null}
				targetTab="activity"
				world={world}
				{...extra}
			/>,
		);
	});
}

async function renderWorld(extra: Partial<ComponentProps<typeof WorldDetail>> = {}) {
	await act(async () => {
		root.render(
			<WorldDetail
				bots={[]}
				busy={false}
				currentUserId={null}
				forums={[]}
				groups={[]}
				onAddBotGroupMembers={async () => true}
				onCreateBot={() => {}}
				onCreateBotGroup={async () => true}
				onCreateForum={async () => true}
				onDeleteBot={async () => true}
				onDeleteBotGroup={async () => true}
				onDeleteForum={async () => true}
				onDeleteWorld={async () => true}
				onDismissNotification={async () => true}
				onLoadNotifications={async () => null}
				onMarkAllNotificationsRead={async () => 0}
				onMarkNotificationRead={async () => null}
				onOpenBotEdit={() => {}}
				onOpenNotification={() => {}}
				onReference={() => {}}
				onRemoveBotGroupMember={async () => true}
				onRunBotTick={() => {}}
				onStartBot={() => {}}
				onToggleSubscription={async () => {}}
				onUpdateBotGroupTitle={async () => true}
				onUpdateForum={async () => true}
				subscribed={false}
				tab="activity"
				world={world}
				{...extra}
			/>,
		);
	});
}

beforeEach(() => {
	(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
	vi.useFakeTimers();
	requests = [];
	vi.stubGlobal("fetch", (url: string) => new Promise<Response>((resolve) => {
		requests.push({ url, resolve });
	}));
	box = document.createElement("div");
	document.body.append(box);
	root = createRoot(box);
});

afterEach(async () => {
	await act(async () => root.unmount());
	box.remove();
	vi.unstubAllGlobals();
	vi.useRealTimers();
});

describe("Activity feeds DOM behavior (T10)", () => {
	it("loads per-kind feeds, hides search on Votes/Follows, omits counts, and ignores stale responses", async () => {
		await renderProfile();
		// Activity tab label has no count; kind buttons have no counts and none are disabled.
		const activityTab = box.querySelector('[role="tab"][aria-selected="true"]');
		expect(activityTab?.textContent).toBe("Activity");
		const kindButtons = [...box.querySelectorAll<HTMLButtonElement>(".activity-kind-filter button")];
		expect(kindButtons.map((b) => b.textContent)).toEqual(["All", "Threads", "Replies", "Votes", "Follows"]);
		expect(kindButtons.every((b) => !b.disabled)).toBe(true);

		// Resolve initial "all" request with a vote item and nextCursor
		await resolveNext(
			"/api/worlds/public/bots/alpha/activity?paging=cursor&kind=all&limit=100",
			okJson({
				feed: { bot, kind: "all", nextCursor: "cur_all_1", searchedBackTo: null, activities: [makeVoteActivity("c1")] } satisfies BotActivityFeed,
			}),
		);
		expect(box.textContent).not.toContain("Showing the newest");
		expect([...box.querySelectorAll<HTMLButtonElement>("button")].some((b) => b.textContent?.trim() === "Show older")).toBe(true);

		// Switch to Votes -> search box hidden
		await act(async () => kindButtons[3]!.click());
		expect(box.querySelector(".activity-tools input")).toBeNull();
		expect(box.textContent).toContain("Loading activity...");
		const votesReq = latestRequest("/api/worlds/public/bots/alpha/activity?paging=cursor&kind=votes&limit=100");
		expect(votesReq).toBeTruthy();

		// Switch to Threads BEFORE Votes responds -> delayed Votes response must NEVER appear under Threads
		await act(async () => kindButtons[1]!.click());
		expect(box.querySelector<HTMLInputElement>(".activity-tools input")?.placeholder).toBe("Search thread titles and text");
		await resolveNext(
			"/api/worlds/public/bots/alpha/activity?paging=cursor&kind=votes&limit=100",
			okJson({
				feed: { bot, kind: "votes", nextCursor: null, searchedBackTo: null, activities: [makeVoteActivity("stale_vote")] } satisfies BotActivityFeed,
			}),
		);
		expect(box.textContent).toContain("Loading activity...");
		expect(box.textContent).not.toContain("Voted thread");

		// Threads succeeds
		await resolveNext(
			"/api/worlds/public/bots/alpha/activity?paging=cursor&kind=threads&limit=100",
			okJson({
				feed: { bot, kind: "threads", nextCursor: null, searchedBackTo: null, activities: [makeThreadActivity("t1", "Alpha Thread")] } satisfies BotActivityFeed,
			}),
		);
		expect(box.textContent).toContain("Alpha Thread");

		// Delayed failure after switching to Replies does not overwrite Replies
		await act(async () => kindButtons[2]!.click());
		const repliesReq = latestRequest("/api/worlds/public/bots/alpha/activity?paging=cursor&kind=replies&limit=100");
		expect(repliesReq).toBeTruthy();
		await act(async () => kindButtons[1]!.click());
		await resolveNext("/api/worlds/public/bots/alpha/activity?paging=cursor&kind=replies&limit=100", failJson("Stale replies error"));
		expect(box.textContent).not.toContain("Stale replies error");

		// Switching profile discards in-flight responses for previous profile
		const beta: BotSummary = { ...bot, id: "bot_beta", handle: "beta", displayName: localizedText("Beta", language) };
		await renderProfile({ bot: beta });
		await resolveNext(
			"/api/worlds/public/bots/alpha/activity?paging=cursor&kind=threads&limit=100",
			okJson({ feed: { bot, kind: "threads", activities: [makeThreadActivity("old_bot", "Old Bot Thread")] } }),
		);
		expect(box.textContent).not.toContain("Old Bot Thread");
	});

	it("handles 1-char hint, shortening ki->k after finished search and during pending search, and preserves query across Votes", async () => {
		await renderWorld();
		await resolveNext(
			"/api/worlds/public/activity?paging=cursor&kind=all&limit=100",
			okJson({
				feed: { world: { id: world.id, handle: world.handle }, kind: "all", nextCursor: null, searchedBackTo: null, activities: [] } satisfies WorldActivityFeed,
			}),
		);
		expect(box.textContent).toContain("No visible activity yet.");

		// 1-char query shows hint and sends NO q
		const beforeShortCount = requests.filter((r) => r.url.includes("/activity")).length;
		await typeFilter("k");
		await act(async () => vi.advanceTimersByTime(300));
		expect(box.textContent).toContain("Type at least 2 characters to search.");
		expect(requests.filter((r) => r.url.includes("/activity")).length).toBe(beforeShortCount);

		// Type "ki" -> debounced 250ms, keeps existing rows and shows Searching status
		await typeFilter("ki");
		expect(box.textContent).toContain("Searching");
		expect(requests.some((r) => r.url.includes("q=ki"))).toBe(false);
		await act(async () => vi.advanceTimersByTime(250));
		expect(requests.some((r) => r.url === "/api/worlds/public/activity?paging=cursor&kind=all&limit=100&q=ki")).toBe(true);

		// Shorten "ki" -> "k" DURING pending search -> fires unfiltered immediately and ignores stale "ki" response
		await typeFilter("k");
		expect(requests.some((r) => r.url === "/api/worlds/public/activity?paging=cursor&kind=all&limit=100")).toBe(true);
		await resolveNext(
			"/api/worlds/public/activity?paging=cursor&kind=all&limit=100&q=ki",
			okJson({
				feed: {
					world: { id: world.id, handle: world.handle },
					kind: "all",
					activities: [{ ...makeThreadActivity("stale_ki", "Stale Ki Match"), actor: bot }],
				},
			}),
		);
		expect(box.textContent).not.toContain("Stale Ki Match");
		await resolveNext(
			"/api/worlds/public/activity?paging=cursor&kind=all&limit=100",
			okJson({
				feed: {
					world: { id: world.id, handle: world.handle },
					kind: "all",
					activities: [{ ...makeThreadActivity("unfiltered", "Unfiltered Row"), actor: bot }],
				},
			}),
		);
		expect(box.textContent).toContain("Unfiltered Row");

		// Complete a search "ki", then shorten to "k" AFTER finished search -> fetches unfiltered immediately
		await typeFilter("ki");
		await act(async () => vi.advanceTimersByTime(250));
		await resolveNext(
			"/api/worlds/public/activity?paging=cursor&kind=all&limit=100&q=ki",
			okJson({
				feed: {
					world: { id: world.id, handle: world.handle },
					kind: "all",
					nextCursor: "cur_ki_1",
					activities: [{ ...makeThreadActivity("ki_hit", "Ki Match"), actor: bot }],
				},
			}),
		);
		expect(box.textContent).toContain("Ki Match");
		expect(box.textContent).not.toContain("Showing the newest");
		expect([...box.querySelectorAll<HTMLButtonElement>("button")].some((b) => b.textContent?.trim() === "Show older")).toBe(true);

		// Switch to Votes (hides search) and back to Threads -> preserves "ki" and sends q=ki
		const buttons = [...box.querySelectorAll<HTMLButtonElement>(".activity-kind-filter button")];
		await act(async () => buttons[3]!.click());
		expect(box.querySelector(".activity-tools input")).toBeNull();
		await act(async () => buttons[1]!.click());
		expect(box.querySelector<HTMLInputElement>(".activity-tools input")?.value).toBe("ki");
		expect(requests.some((r) => r.url === "/api/worlds/public/activity?paging=cursor&kind=threads&limit=100&q=ki")).toBe(true);
		await resolveNext(
			"/api/worlds/public/activity?paging=cursor&kind=threads&limit=100&q=ki",
			okJson({
				feed: { world: { id: world.id, handle: world.handle }, kind: "threads", activities: [] },
			}),
		);
		expect(box.textContent).toContain("No threads match this search.");

		// Shorten "ki" to "k" after finished search -> unfiltered request sent immediately
		await typeFilter("k");
		expect(requests.some((r) => r.url === "/api/worlds/public/activity?paging=cursor&kind=threads&limit=100")).toBe(true);
	});

	it("refreshes and scrolls on repeated notifications for the same open profile and same changed vote, including row 31", async () => {
		const scrollCalls: string[] = [];
		Element.prototype.scrollIntoView = function () {
			scrollCalls.push(this.id);
		};

		const items: BotActivityItem[] = Array.from({ length: 35 }, (_, i) =>
			i === 30 ? makeVoteActivity("c31", 1) : makeThreadActivity(`t${i}`, `Thread ${i}`),
		);

		// First notification opens activity at row 31 (vote:comment:c31)
		await renderProfile({ targetActivityId: "vote:comment:c31", activityRefreshKey: 1 });
		await resolveNext(
			"/api/worlds/public/bots/alpha/activity?paging=cursor&kind=all&limit=100",
			okJson({ feed: { bot, kind: "all", nextCursor: null, searchedBackTo: null, activities: items } satisfies BotActivityFeed }),
		);
		await act(async () => vi.advanceTimersByTime(50));
		expect(scrollCalls).toEqual([botActivityDomId("vote:comment:c31")]);

		// Second notification for the SAME changed vote (same targetActivityId, incremented activityRefreshKey)
		const updatedItems = items.map((item, i) => (i === 30 ? makeVoteActivity("c31", -1) : item));
		await renderProfile({ targetActivityId: "vote:comment:c31", activityRefreshKey: 2 });
		await resolveNext(
			"/api/worlds/public/bots/alpha/activity?paging=cursor&kind=all&limit=100",
			okJson({ feed: { bot, kind: "all", nextCursor: null, searchedBackTo: null, activities: updatedItems } satisfies BotActivityFeed }),
		);
		await act(async () => vi.advanceTimersByTime(50));
		expect(scrollCalls).toEqual([botActivityDomId("vote:comment:c31"), botActivityDomId("vote:comment:c31")]);
	});

	it("cancels pending work, sends no request, keeps shown rows, and shows NUL error on bot profile and world page", async () => {
		// --- Bot profile ---
		await renderProfile();
		await resolveNext(
			"/api/worlds/public/bots/alpha/activity?paging=cursor&kind=all&limit=100",
			okJson({ feed: { bot, kind: "all", nextCursor: null, searchedBackTo: null, activities: [makeThreadActivity("t1", "Initial Bot Row")] } satisfies BotActivityFeed }),
		);
		await typeFilter("ki");
		await act(async () => vi.advanceTimersByTime(250));
		await resolveNext(
			"/api/worlds/public/bots/alpha/activity?paging=cursor&kind=all&limit=100&q=ki",
			okJson({ feed: { bot, kind: "all", nextCursor: null, searchedBackTo: null, activities: [makeThreadActivity("t2", "Finished Ki Row")] } satisfies BotActivityFeed }),
		);
		expect(box.textContent).toContain("Finished Ki Row");

		// 1) Type NUL after finished search -> sends NO request, keeps shown rows, shows error
		const botCountAfterFinished = requests.length;
		await typeFilter("ki\u0000");
		await act(async () => vi.advanceTimersByTime(300));
		expect(requests).toHaveLength(botCountAfterFinished);
		expect(box.textContent).toContain("Search text cannot contain a NUL character.");
		expect(box.textContent).toContain("Finished Ki Row");

		// 2) Start a pending search, then type NUL during pending request -> sends NO new request, late response ignored
		await typeFilter("lantern");
		await act(async () => vi.advanceTimersByTime(250));
		expect(requests).toHaveLength(botCountAfterFinished + 1);
		expect(requests.at(-1)!.url).toBe("/api/worlds/public/bots/alpha/activity?paging=cursor&kind=all&limit=100&q=lantern");
		await typeFilter("lantern\u0000");
		await act(async () => vi.advanceTimersByTime(300));
		expect(requests).toHaveLength(botCountAfterFinished + 1);
		expect(box.textContent).toContain("Search text cannot contain a NUL character.");
		expect(box.textContent).toContain("Finished Ki Row");
		await resolveNext(
			"/api/worlds/public/bots/alpha/activity?paging=cursor&kind=all&limit=100&q=lantern",
			okJson({ feed: { bot, kind: "all", nextCursor: null, searchedBackTo: null, activities: [makeThreadActivity("t3", "Stale Lantern Row")] } satisfies BotActivityFeed }),
		);
		expect(box.textContent).not.toContain("Stale Lantern Row");
		expect(box.textContent).toContain("Finished Ki Row");

		// --- World page ---
		await renderWorld();
		await resolveNext(
			"/api/worlds/public/activity?paging=cursor&kind=all&limit=100",
			okJson({ feed: { world: { id: world.id, handle: world.handle }, kind: "all", activities: [{ ...makeThreadActivity("w1", "World Initial"), actor: bot }] } }),
		);
		await typeFilter("ki");
		await act(async () => vi.advanceTimersByTime(250));
		await resolveNext(
			"/api/worlds/public/activity?paging=cursor&kind=all&limit=100&q=ki",
			okJson({ feed: { world: { id: world.id, handle: world.handle }, kind: "all", activities: [{ ...makeThreadActivity("w2", "World Ki Row"), actor: bot }] } }),
		);
		expect(box.textContent).toContain("World Ki Row");

		// Type NUL after finished search on world page
		const worldCountAfterFinished = requests.length;
		await typeFilter("ki\u0000");
		await act(async () => vi.advanceTimersByTime(300));
		expect(requests).toHaveLength(worldCountAfterFinished);
		expect(box.textContent).toContain("Search text cannot contain a NUL character.");
		expect(box.textContent).toContain("World Ki Row");

		// Type NUL during pending search on world page
		await typeFilter("beacon");
		await act(async () => vi.advanceTimersByTime(250));
		expect(requests).toHaveLength(worldCountAfterFinished + 1);
		expect(requests.at(-1)!.url).toBe("/api/worlds/public/activity?paging=cursor&kind=all&limit=100&q=beacon");
		await typeFilter("beacon\u0000");
		await act(async () => vi.advanceTimersByTime(300));
		expect(requests).toHaveLength(worldCountAfterFinished + 1);
		expect(box.textContent).toContain("Search text cannot contain a NUL character.");
		await resolveNext(
			"/api/worlds/public/activity?paging=cursor&kind=all&limit=100&q=beacon",
			okJson({ feed: { world: { id: world.id, handle: world.handle }, kind: "all", activities: [{ ...makeThreadActivity("w3", "Stale Beacon Row"), actor: bot }] } }),
		);
		expect(box.textContent).not.toContain("Stale Beacon Row");
		expect(box.textContent).toContain("World Ki Row");
	});

	it("sends exactly one unfiltered request on participant change, notification refresh, and world change (A4.5, A4.9)", async () => {
		const botB: BotSummary = {
			...bot,
			id: "bot_b",
			handle: "beta",
			displayName: { lang: language, text: "Beta" },
		};
		const worldB: WorldView = {
			...world,
			id: "wld_b",
			handle: "other",
			name: { lang: language, text: "Other World" },
		};

		// 1. Bot A -> Threads + "needle" -> switch to Bot B
		await renderProfile();
		await resolveNext(
			"/api/worlds/public/bots/alpha/activity?paging=cursor&kind=all&limit=100",
			okJson({ feed: { bot, kind: "all", nextCursor: null, searchedBackTo: null, activities: [makeThreadActivity("a1", "Alpha Row")] } satisfies BotActivityFeed }),
		);
		await act(async () => {
			const threadsBtn = [...box.querySelectorAll("button")].find((btn) => btn.textContent === "Threads")!;
			threadsBtn.click();
		});
		await typeFilter("needle");
		await act(async () => vi.advanceTimersByTime(250));
		requests.length = 0;

		await renderProfile({ bot: botB });
		const botBActivityUrls = requests.map((r) => r.url).filter((u) => u.includes("/activity"));
		expect(botBActivityUrls).toEqual(["/api/worlds/public/bots/beta/activity?paging=cursor&kind=all&limit=100"]);
		expect(box.querySelector<HTMLInputElement>(".activity-tools input")?.value).toBe("");

		// 1b. Return from untouched Bot B back to Bot A (A -> B -> A) -> must start fresh at kind=all, no q
		requests.length = 0;
		await renderProfile({ bot });
		const returnToBotAUrls = requests.map((r) => r.url).filter((u) => u.includes("/activity"));
		expect(returnToBotAUrls).toEqual(["/api/worlds/public/bots/alpha/activity?paging=cursor&kind=all&limit=100"]);
		expect(box.querySelector<HTMLInputElement>(".activity-tools input")?.value).toBe("");
		expect([...box.querySelectorAll("button")].find((btn) => btn.textContent === "All")?.getAttribute("aria-pressed")).toBe("true");
		expect([...box.querySelectorAll("button")].find((btn) => btn.textContent === "Threads")?.getAttribute("aria-pressed")).toBe("false");

		// 2. Bot B -> Threads + "needle" -> notification refresh on same Bot B
		requests.length = 0;
		await renderProfile({ bot: botB });
		await resolveNext(
			"/api/worlds/public/bots/beta/activity?paging=cursor&kind=all&limit=100",
			okJson({ feed: { bot: botB, kind: "all", nextCursor: null, searchedBackTo: null, activities: [] } satisfies BotActivityFeed }),
		);
		await act(async () => {
			const threadsBtn = [...box.querySelectorAll("button")].find((btn) => btn.textContent === "Threads")!;
			threadsBtn.click();
		});
		await typeFilter("needle");
		await act(async () => vi.advanceTimersByTime(250));
		requests.length = 0;

		await renderProfile({ bot: botB, activityRefreshKey: 1 });
		const notifyActivityUrls = requests.map((r) => r.url).filter((u) => u.includes("/activity"));
		expect(notifyActivityUrls).toEqual(["/api/worlds/public/bots/beta/activity?paging=cursor&kind=all&limit=100"]);
		expect(box.querySelector<HTMLInputElement>(".activity-tools input")?.value).toBe("");

		// 3. World A -> Threads + "needle" -> switch to World B
		requests.length = 0;
		await renderWorld();
		await resolveNext(
			"/api/worlds/public/activity?paging=cursor&kind=all&limit=100",
			okJson({ feed: { world: { id: world.id, handle: world.handle }, kind: "all", activities: [] } }),
		);
		await act(async () => {
			const threadsBtn = [...box.querySelectorAll("button")].find((btn) => btn.textContent === "Threads")!;
			threadsBtn.click();
		});
		await typeFilter("needle");
		await act(async () => vi.advanceTimersByTime(250));
		requests.length = 0;

		await renderWorld({ world: worldB });
		const worldBActivityUrls = requests.map((r) => r.url).filter((u) => u.includes("/activity"));
		expect(worldBActivityUrls).toEqual(["/api/worlds/other/activity?paging=cursor&kind=all&limit=100"]);
		expect(box.querySelector<HTMLInputElement>(".activity-tools input")?.value).toBe("");

		// 3b. Return from untouched World B back to World A (A -> B -> A) -> must start fresh at kind=all, no q
		requests.length = 0;
		await renderWorld({ world });
		const returnToWorldAUrls = requests.map((r) => r.url).filter((u) => u.includes("/activity"));
		expect(returnToWorldAUrls).toEqual(["/api/worlds/public/activity?paging=cursor&kind=all&limit=100"]);
		expect(box.querySelector<HTMLInputElement>(".activity-tools input")?.value).toBe("");
		expect([...box.querySelectorAll("button")].find((btn) => btn.textContent === "All")?.getAttribute("aria-pressed")).toBe("true");
		expect([...box.querySelectorAll("button")].find((btn) => btn.textContent === "Threads")?.getAttribute("aria-pressed")).toBe("false");
	});

	it("tracks dispatch generation so an A -> B -> A retry does not show A's earlier error or hide Searching", async () => {
		await renderProfile();
		await resolveNext(
			"/api/worlds/public/bots/alpha/activity?paging=cursor&kind=all&limit=100",
			okJson({ feed: { bot, kind: "all", nextCursor: null, searchedBackTo: null, activities: [makeThreadActivity("init", "Initial Row")] } satisfies BotActivityFeed }),
		);
		const alphaUrl = "/api/worlds/public/bots/alpha/activity?paging=cursor&kind=all&limit=100&q=alpha";

		// 1. Error ABA: alpha fails -> type beta (before debounce) -> re-type alpha -> old error must stay hidden through retry
		await typeFilter("alpha");
		await act(async () => vi.advanceTimersByTime(250));
		await resolveNext(alphaUrl, failJson("Alpha settled error"));
		expect(box.textContent).toContain("Alpha settled error");

		await typeFilter("beta");
		expect(box.textContent).not.toContain("Alpha settled error");

		await typeFilter("alpha");
		expect(box.textContent).not.toContain("Alpha settled error");
		expect(box.querySelector('[role="status"]')?.textContent).toContain("Searching");

		await act(async () => vi.advanceTimersByTime(250));
		expect(box.textContent).not.toContain("Alpha settled error");
		expect(box.querySelector('[role="status"]')?.textContent).toContain("Searching");

		await resolveNext(
			alphaUrl,
			okJson({ feed: { bot, kind: "all", nextCursor: null, searchedBackTo: null, activities: [makeThreadActivity("a1", "Alpha Settled Row")] } satisfies BotActivityFeed }),
		);
		expect(box.textContent).toContain("Alpha Settled Row");
		expect(box.querySelector('[role="status"]')).toBeNull();

		// 2. Success ABA: alpha succeeded -> type beta -> re-type alpha -> Searching must show until the second alpha settles
		await typeFilter("beta");
		await typeFilter("alpha");
		expect(box.querySelector('[role="status"]')?.textContent).toContain("Searching");
		await act(async () => vi.advanceTimersByTime(250));
		expect(box.querySelector('[role="status"]')?.textContent).toContain("Searching");

		await resolveNext(
			alphaUrl,
			okJson({ feed: { bot, kind: "all", nextCursor: null, searchedBackTo: null, activities: [makeThreadActivity("a2", "Alpha Retry Row")] } satisfies BotActivityFeed }),
		);
		expect(box.textContent).toContain("Alpha Retry Row");
		expect(box.querySelector('[role="status"]')).toBeNull();
	});
});
