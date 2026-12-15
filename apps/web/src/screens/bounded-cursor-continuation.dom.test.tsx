import { act, useState, type ComponentProps } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
	localizedText,
	maxSpotlightThreads,
	publicWorldListSummary,
	type BotActivityFeed,
	type BotActivityItem,
	publicParticipantSummary,
	type BotSummary,
	type PublicBotSummary,
	type CommentDocument,
	type ForumSummary,
	type LanguageTag,
	type PostSearchResponse,
	type PostSearchResult,
	type SearchResponse,
	type ThreadDocument,
	type ThreadSummary,
	type WorldActivityFeed,
} from "@bickr/shared/model";
import App from "../App";
import { NavigationContext } from "../components/navigation";
import type { WorldView } from "../components/content";
import { defaultSearchRouteState, parsePathname, routePath, type ParsedRoute, type SearchRouteState } from "../routes";
import { botActivityDomId } from "./bots/activity-feed";
import { BotProfileScreen } from "./bots/profile";
import { formatFullDate } from "./chrome";
import { ThreadPage } from "./forums/thread-page";
import { AdvancedSearchScreen } from "./search/index";
import { WorldDetail } from "./worlds/world-detail";

const language = "en" as LanguageTag;
const now = "2026-10-01T12:00:00.000Z";
const checkedAt = "2026-09-25T08:30:00.000Z";

const world: WorldView = {
	...publicWorldListSummary({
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
	}, { forumCount: 1, botCount: 1 }),
	bannerIdx: 0,
	isMine: false,
	myBotCount: 0,
};

const forum: ForumSummary = {
	id: "frm_public",
	worldId: world.id,
	worldHandle: world.handle,
	handle: "general",
	language,
	description: localizedText("Public discussion.", language),
	createdByUserId: "usr_owner",
	readOnly: false,
	createdAt: now,
	updatedAt: now,
};

const ownedBot: BotSummary = {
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

const bot: PublicBotSummary = publicParticipantSummary(ownedBot);

function makeThreadActivity(id: string, title: string): BotActivityItem {
	return {
		type: "thread",
		id: `thread:${id}`,
		threadId: id,
		rootCommentId: `${id}_root`,
		worldHandle: world.handle,
		forumHandle: "general",
		title: localizedText(title, language),
		bodyPreview: localizedText(`Body for ${title}`, language),
		voteScore: 2,
		commentCount: 1,
		createdAt: now,
	};
}

function makeThread(id: string, title: string, extra: Partial<ThreadSummary> = {}): ThreadSummary {
	return {
		id,
		rootCommentId: `${id}_root`,
		worldId: world.id,
		worldHandle: world.handle,
		forumId: forum.id,
		forumHandle: forum.handle,
		authorBotId: bot.id,
		authorHandle: bot.handle,
		authorDisplayName: bot.displayName,
		title: localizedText(title, language),
		bodyPreview: localizedText(`Preview for ${title}`, language),
		voteScore: 1,
		commentCount: 2,
		createdAt: now,
		lastActivityAt: now,
		...extra,
	};
}

function makePostResult(id: string, title: string): PostSearchResult {
	return {
		type: "thread",
		id: `thread:${id}`,
		urlPath: `/w/public/f/general/t/${id}`,
		world: { id: world.id, handle: world.handle, name: world.name },
		forumHandle: "general",
		threadId: id,
		author: {
			kind: "participant",
			botId: bot.id,
			handle: bot.handle,
			worldHandle: world.handle,
			displayName: bot.displayName,
		},
		createdAt: now,
		voteScore: 3,
		title: localizedText(title, language),
		snippet: localizedText(`Snippet for ${title}`, language),
		commentCount: 1,
		lastActivityAt: now,
	};
}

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

type PendingRequest = {
	url: URL;
	method: string;
	resolve: (response: Response) => void;
};

let root: Root;
let box: HTMLDivElement;
let requests: PendingRequest[];
const originalMatchMedia = window.matchMedia;

function installMatchMedia(): void {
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
}

async function resolveMatching(matcher: (req: PendingRequest) => boolean, response: Response, pickFirst = true) {
	const index = pickFirst ? requests.findIndex(matcher) : requests.findLastIndex(matcher);
	expect(index, "Expected matching pending request").toBeGreaterThanOrEqual(0);
	const [entry] = requests.splice(index, 1);
	await act(async () => {
		entry!.resolve(response);
		await Promise.resolve();
	});
}

async function setInputValue(input: HTMLInputElement, value: string) {
	await act(async () => {
		Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value")!.set!.call(input, value);
		input.dispatchEvent(new Event("input", { bubbles: true }));
	});
}

function findButton(label: string): HTMLButtonElement | undefined {
	return [...box.querySelectorAll<HTMLButtonElement>("button")].find((b) => b.textContent?.trim() === label);
}

beforeEach(() => {
	(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
	vi.useFakeTimers();
	installMatchMedia();
	requests = [];
	vi.stubGlobal("fetch", (input: string | URL, init?: RequestInit) => {
		const url = new URL(typeof input === "string" ? input : input.toString(), "http://localhost");
		return new Promise<Response>((resolve) => {
			requests.push({ url, method: init?.method ?? "GET", resolve });
		});
	});
	box = document.createElement("div");
	document.body.append(box);
	root = createRoot(box);
});

afterEach(async () => {
	await act(async () => root.unmount());
	box.remove();
	vi.unstubAllGlobals();
	vi.useRealTimers();
	Object.defineProperty(window, "matchMedia", { configurable: true, value: originalMatchMedia });
});

describe("Section 12.9: Activity continuation, generation guards, and deep-link scroll", () => {
	async function renderProfile(extra: Partial<ComponentProps<typeof BotProfileScreen>> = {}) {
		await act(async () => {
			root.render(
				<BotProfileScreen
					activityRefreshKey={0}
					bot={{ ...bot, tick: "enabled", tickIntervalSeconds: 3600 }}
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

	it("blocks Show older during 250ms wait, invalid input, and A->B->A; retries failed append once without duplicate requests", async () => {
		const activityRequests = () => requests.filter((r) => r.url.pathname.endsWith("/activity"));
		await renderProfile();
		expect(activityRequests()).toHaveLength(1);
		expect(activityRequests()[0]!.url.searchParams.get("paging")).toBe("cursor");

		await resolveMatching(
			(r) => r.url.pathname.endsWith("/activity"),
			okJson({
				feed: {
					bot,
					kind: "all",
					activities: [makeThreadActivity("t1", "Page One Item")],
					nextCursor: "cur_1",
					searchedBackTo: checkedAt,
				} satisfies BotActivityFeed,
			}),
		);
		expect(box.textContent).toContain("Page One Item");
		expect(box.textContent).toContain(`Checked back to ${formatFullDate(checkedAt)}.`);
		expect(box.textContent).not.toContain("Showing the newest");
		expect(findButton("Show older")?.disabled).toBe(false);

		// 1) Click during 250ms debounce wait -> button is disabled immediately, sends no append
		const input = box.querySelector<HTMLInputElement>(".activity-tools input")!;
		await setInputValue(input, "alpha");
		const btnDuringWait = findButton("Show older");
		expect(btnDuringWait?.disabled).toBe(true);
		const reqCountDuringWait = activityRequests().length;
		await act(async () => { btnDuringWait?.click(); });
		expect(activityRequests()).toHaveLength(reqCountDuringWait);

		// Let "alpha" search fire and settle with nextCursor
		await act(async () => vi.advanceTimersByTime(250));
		await resolveMatching(
			(r) => r.url.searchParams.get("q") === "alpha",
			okJson({
				feed: {
					bot,
					kind: "all",
					activities: [makeThreadActivity("a1", "Alpha One")],
					nextCursor: "cur_alpha_1",
					searchedBackTo: checkedAt,
				} satisfies BotActivityFeed,
			}),
		);
		expect(findButton("Show older")?.disabled).toBe(false);

		// 2) Click during invalid input (NUL) -> button disabled immediately, sends no append
		await setInputValue(input, "alpha\u0000");
		expect(findButton("Show older")?.disabled).toBe(true);
		const reqCountInvalid = activityRequests().length;
		await act(async () => { findButton("Show older")?.click(); });
		expect(activityRequests()).toHaveLength(reqCountInvalid);

		// Recover back to "alpha" -> new search dispatches after 250ms
		await setInputValue(input, "alpha");
		expect(findButton("Show older")?.disabled).toBe(true);
		await act(async () => vi.advanceTimersByTime(250));
		await resolveMatching(
			(r) => r.url.searchParams.get("q") === "alpha",
			okJson({
				feed: {
					bot,
					kind: "all",
					activities: [makeThreadActivity("a1b", "Alpha Recovered")],
					nextCursor: "cur_alpha_2",
					searchedBackTo: null,
				} satisfies BotActivityFeed,
			}),
		);
		expect(findButton("Show older")?.disabled).toBe(false);

		// 3) A -> B -> A: button stays disabled until the new A lands, and late first-A response is ignored
		await setInputValue(input, "beta");
		await act(async () => vi.advanceTimersByTime(250));
		expect(activityRequests().some((r) => r.url.searchParams.get("q") === "beta")).toBe(true);
		await setInputValue(input, "alpha");
		expect(findButton("Show older")?.disabled).toBe(true);
		await act(async () => vi.advanceTimersByTime(250));
		expect(findButton("Show older")?.disabled).toBe(true);
		// Resolve late beta first -> ignored
		await resolveMatching(
			(r) => r.url.searchParams.get("q") === "beta",
			okJson({
				feed: { bot, kind: "all", nextCursor: null, searchedBackTo: null, activities: [makeThreadActivity("b_late", "Stale Beta")] } satisfies BotActivityFeed,
			}),
		);
		expect(box.textContent).not.toContain("Stale Beta");
		expect(findButton("Show older")?.disabled).toBe(true);
		// Resolve new alpha -> enables Show older for new generation
		await resolveMatching(
			(r) => r.url.searchParams.get("q") === "alpha",
			okJson({
				feed: {
					bot,
					kind: "all",
					activities: [makeThreadActivity("a_new", "Alpha Fresh")],
					nextCursor: "cur_fresh_1",
					searchedBackTo: null,
				} satisfies BotActivityFeed,
			}),
		);
		expect(box.textContent).toContain("Alpha Fresh");
		expect(findButton("Show older")?.disabled).toBe(false);

		// 4) Failed append keeps rows, cursor, button, shows error under list, and allows retry
		await act(async () => { findButton("Show older")!.click(); });
		expect(activityRequests()).toHaveLength(1);
		expect(activityRequests()[0]!.url.searchParams.get("paging")).toBe("cursor");
		expect(activityRequests()[0]!.url.searchParams.get("cursor")).toBe("cur_fresh_1");
		expect(activityRequests()[0]!.url.searchParams.get("q")).toBe("alpha");

		await resolveMatching((r) => r.url.searchParams.get("cursor") === "cur_fresh_1", failJson("Older page failed"));
		expect(box.textContent).toContain("Alpha Fresh");
		expect(box.textContent).toContain("Older page failed");
		expect(findButton("Show older")?.disabled).toBe(false);

		// 5) Double click during retry sends only ONE request for cur_fresh_1
		await act(async () => {
			const btn = findButton("Show older")!;
			btn.click();
			btn.click();
		});
		expect(requests.filter((r) => r.url.searchParams.get("cursor") === "cur_fresh_1")).toHaveLength(1);

		await resolveMatching(
			(r) => r.url.searchParams.get("cursor") === "cur_fresh_1",
			okJson({
				feed: {
					bot,
					kind: "all",
					activities: [makeThreadActivity("a_older", "Alpha Older Row")],
					nextCursor: null,
					searchedBackTo: null,
				} satisfies BotActivityFeed,
			}),
		);
		expect(box.textContent).toContain("Alpha Fresh");
		expect(box.textContent).toContain("Alpha Older Row");
		expect(box.textContent).not.toContain("Older page failed");
		expect(findButton("Show older")).toBeUndefined();
	});

	it("hides empty state when empty page still has nextCursor, and scrolls deep link once per visit", async () => {
		const scrollCalls: string[] = [];
		Element.prototype.scrollIntoView = function () {
			scrollCalls.push(this.id);
		};

		await renderProfile({ targetActivityId: "thread:t_older", activityRefreshKey: 1 });
		await resolveMatching(
			(r) => r.url.pathname.endsWith("/activity"),
			okJson({
				feed: {
					bot,
					kind: "all",
					activities: [],
					nextCursor: "cur_empty_1",
					searchedBackTo: checkedAt,
				} satisfies BotActivityFeed,
			}),
		);
		// Empty list WITH nextCursor: must NOT show empty state text
		expect(box.textContent).not.toContain("No visible activity yet.");
		expect(box.textContent).toContain(`Checked back to ${formatFullDate(checkedAt)}.`);
		expect(findButton("Show older")?.disabled).toBe(false);
		expect(scrollCalls).toEqual([]);

		// Append page 2 containing targetActivityId -> scrolls ONCE
		await act(async () => { findButton("Show older")!.click(); });
		await resolveMatching(
			(r) => r.url.searchParams.get("cursor") === "cur_empty_1",
			okJson({
				feed: {
					bot,
					kind: "all",
					activities: [makeThreadActivity("t_older", "Deep Link Target")],
					nextCursor: "cur_empty_2",
					searchedBackTo: null,
				} satisfies BotActivityFeed,
			}),
		);
		await act(async () => vi.advanceTimersByTime(60));
		expect(scrollCalls).toEqual([botActivityDomId("thread:t_older")]);

		// Append page 3 -> must NOT scroll again for the same visit
		await act(async () => { findButton("Show older")!.click(); });
		await resolveMatching(
			(r) => r.url.searchParams.get("cursor") === "cur_empty_2",
			okJson({
				feed: {
					bot,
					kind: "all",
					activities: [makeThreadActivity("t_oldest", "Oldest Row")],
					nextCursor: null,
					searchedBackTo: null,
				} satisfies BotActivityFeed,
			}),
		);
		await act(async () => vi.advanceTimersByTime(60));
		expect(scrollCalls).toEqual([botActivityDomId("thread:t_older")]);

		// WorldDetail empty page with no cursor shows empty state
		await act(async () => {
			root.render(
				<WorldDetail
					bots={[]}
					botsRead={{ kind: "current" }}
					groupsRead={{ kind: "current" }}
					onListRetry={() => {}}
					onGroupsRetry={() => {}}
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
				/>,
			);
		});
		await resolveMatching(
			(r) => r.url.pathname === "/api/worlds/public/activity",
			okJson({
				feed: {
					world: { id: world.id, handle: world.handle },
					kind: "all",
					activities: [],
					nextCursor: null,
					searchedBackTo: null,
				} satisfies WorldActivityFeed,
			}),
		);
		expect(box.textContent).toContain("No visible activity yet.");
	});

	it("invalidates continuation and rejects a held append when editing from empty to 1-char too_short and back to empty", async () => {
		const activityRequests = () => requests.filter((r) => r.url.pathname === "/api/worlds/public/bots/alpha/activity");
		await renderProfile();
		await resolveMatching(
			(r) => r.url.pathname === "/api/worlds/public/bots/alpha/activity" && !r.url.searchParams.has("cursor"),
			okJson({
				feed: {
					bot,
					kind: "all",
					activities: [makeThreadActivity("thr_1", "Initial Activity")],
					nextCursor: "cur_1",
					searchedBackTo: null,
				} satisfies BotActivityFeed,
			}),
		);
		expect(box.textContent).toContain("Initial Activity");
		expect(findButton("Show older")!.disabled).toBe(false);

		// Click Show older and hold the response
		await act(async () => { findButton("Show older")!.click(); });
		const heldAppend = activityRequests().find((r) => r.url.searchParams.get("cursor") === "cur_1")!;
		expect(heldAppend).toBeDefined();

		// Type 1-char "x" (too_short): no new request, Show older disabled, held append rejected on release
		const filterInput = box.querySelector<HTMLInputElement>(".activity-tools input")!;
		const nonCursorBefore = activityRequests().filter((r) => !r.url.searchParams.has("cursor")).length;
		await setInputValue(filterInput, "x");
		expect(activityRequests().filter((r) => !r.url.searchParams.has("cursor"))).toHaveLength(nonCursorBefore);
		expect(findButton("Show older")!.disabled).toBe(true);
		await act(async () => {
			heldAppend.resolve(okJson({
				feed: {
					bot,
					kind: "all",
					activities: [makeThreadActivity("thr_stale", "Stale Older Row")],
					nextCursor: "cur_2",
					searchedBackTo: null,
				} satisfies BotActivityFeed,
			}));
			await Promise.resolve();
		});
		expect(box.textContent).not.toContain("Stale Older Row");

		// Clear back to "": old continuation stays disabled until the fresh first page arrives!
		await setInputValue(filterInput, "");
		expect(findButton("Show older")!.disabled).toBe(true);
		const freshRequests = activityRequests().filter((r) => !r.url.searchParams.has("cursor"));
		expect(freshRequests).toHaveLength(nonCursorBefore + 1);
		const freshFirstPage = freshRequests[freshRequests.length - 1]!;
		await act(async () => {
			freshFirstPage.resolve(okJson({
				feed: {
					bot,
					kind: "all",
					activities: [makeThreadActivity("thr_fresh", "Fresh First Page")],
					nextCursor: "cur_fresh",
					searchedBackTo: null,
				} satisfies BotActivityFeed,
			}));
			await Promise.resolve();
		});
		expect(box.textContent).toContain("Fresh First Page");
		expect(findButton("Show older")!.disabled).toBe(false);
	});

	it("code-review r2 Finding 3: preserves needed first-page request across rapid short edits before first result, after accepted search, and during failed refresh", async () => {
		const activityRequests = () => requests.filter((r) => r.url.pathname.endsWith("/activity"));
		// 1. Rapid short edit before first result settles (failure path: error MUST surface, not stay loading!)
		await renderProfile();
		const initialReq = activityRequests()[0]!;
		const filterInput = box.querySelector<HTMLInputElement>(".activity-tools input")!;
		await setInputValue(filterInput, "c");
		expect(activityRequests()).toHaveLength(1);
		await act(async () => {
			initialReq.resolve(failJson("Initial activity boom"));
			await Promise.resolve();
		});
		expect(box.textContent).toContain("Initial activity boom");
		expect(box.textContent).not.toContain("Loading activity...");

		// Clear back to "" -> dispatches a fresh first page that succeeds
		await setInputValue(filterInput, "");
		const retryReq = activityRequests()[activityRequests().length - 1]!;
		expect(retryReq).not.toBe(initialReq);
		await act(async () => {
			retryReq.resolve(okJson({
				feed: {
					bot,
					kind: "all",
					activities: [makeThreadActivity("thr_init_ok", "Unfiltered Ok")],
					nextCursor: "cur_ok",
					searchedBackTo: null,
				} satisfies BotActivityFeed,
			}));
			await Promise.resolve();
		});
		expect(box.textContent).toContain("Unfiltered Ok");

		// 2. After accepted search "cat": type "c" (unfiltered GET starts), replace "c" with "x" before it resolves ->
		//    unfiltered rows MUST replace "cat" when GET settles, while Show older stays disabled for "x"!
		await setInputValue(filterInput, "cat");
		await act(async () => vi.advanceTimersByTime(250));
		await resolveMatching(
			(r) => r.url.searchParams.get("q") === "cat",
			okJson({
				feed: {
					bot,
					kind: "all",
					activities: [makeThreadActivity("thr_cat", "Cat Activity Row")],
					nextCursor: "cur_cat",
					searchedBackTo: null,
				} satisfies BotActivityFeed,
			}),
		);
		expect(box.textContent).toContain("Cat Activity Row");

		const countBeforeShort = activityRequests().length;
		await setInputValue(filterInput, "c");
		expect(activityRequests()).toHaveLength(countBeforeShort + 1);
		const unfilteredReq = activityRequests()[activityRequests().length - 1]!;
		expect(unfilteredReq.url.searchParams.get("q")).toBeNull();

		// Replace "c" with "x" while unfilteredReq is in flight: no duplicate GET, original GET stays alive!
		await setInputValue(filterInput, "x");
		expect(activityRequests()).toHaveLength(countBeforeShort + 1);

		await act(async () => {
			unfilteredReq.resolve(okJson({
				feed: {
					bot,
					kind: "all",
					activities: [makeThreadActivity("thr_unfiltered_after_cat", "Fresh Unfiltered Row")],
					nextCursor: "cur_unfiltered",
					searchedBackTo: null,
				} satisfies BotActivityFeed,
			}));
			await Promise.resolve();
		});
		await act(async () => vi.advanceTimersByTime(300));
		expect(box.textContent).toContain("Fresh Unfiltered Row");
		expect(box.textContent).not.toContain("Cat Activity Row");
		expect(findButton("Show older")!.disabled).toBe(true);

		// 3. During a failed refresh after accepted search: "dog" -> "d" (held) -> "z" -> GET fails -> error surfaces!
		await setInputValue(filterInput, "dog");
		await act(async () => vi.advanceTimersByTime(250));
		await resolveMatching(
			(r) => r.url.searchParams.get("q") === "dog",
			okJson({
				feed: {
					bot,
					kind: "all",
					activities: [makeThreadActivity("thr_dog", "Dog Activity Row")],
					nextCursor: "cur_dog",
					searchedBackTo: null,
				} satisfies BotActivityFeed,
			}),
		);
		await setInputValue(filterInput, "d");
		const failingRefresh = activityRequests()[activityRequests().length - 1]!;
		await setInputValue(filterInput, "z");
		await act(async () => {
			failingRefresh.resolve(failJson("Unfiltered refresh failed"));
			await Promise.resolve();
		});
		expect(box.textContent).toContain("Unfiltered refresh failed");
		expect(findButton("Show older")?.disabled ?? true).toBe(true);
	});

	it("code-review r3 Finding 2: clearing back to empty while the initial first page is held starts a fresh generation and ignores the old response", async () => {
		const activityRequests = () => requests.filter((r) => r.url.pathname.endsWith("/activity"));
		await renderProfile();
		expect(activityRequests()).toHaveLength(1);
		const firstReq = activityRequests()[0]!;
		const filterInput = box.querySelector<HTMLInputElement>(".activity-tools input")!;

		// Type "a" while initial GET is held -> keeps firstReq alive, sends no duplicate GET
		await setInputValue(filterInput, "a");
		expect(activityRequests()).toHaveLength(1);

		// Clear back to "" BEFORE firstReq resolves -> invalidates firstReq and starts a fresh second GET
		await setInputValue(filterInput, "");
		expect(activityRequests()).toHaveLength(2);
		const secondReq = activityRequests()[1]!;
		expect(secondReq).not.toBe(firstReq);
		expect(findButton("Show older")).toBeUndefined();

		// Release the pre-edit firstReq -> MUST be ignored (never shows Old Activity, never enables Show older)
		await act(async () => {
			firstReq.resolve(okJson({
				feed: {
					bot,
					kind: "all",
					activities: [makeThreadActivity("thr_old", "Old Activity")],
					nextCursor: "OLD",
					searchedBackTo: null,
				} satisfies BotActivityFeed,
			}));
			await Promise.resolve();
		});
		expect(box.textContent).not.toContain("Old Activity");
		expect(findButton("Show older")).toBeUndefined();

		// Release the fresh secondReq -> displays Fresh Activity and enables Show older with cursor=FRESH
		await act(async () => {
			secondReq.resolve(okJson({
				feed: {
					bot,
					kind: "all",
					activities: [makeThreadActivity("thr_fresh", "Fresh Activity")],
					nextCursor: "FRESH",
					searchedBackTo: null,
				} satisfies BotActivityFeed,
			}));
			await Promise.resolve();
		});
		expect(box.textContent).toContain("Fresh Activity");
		expect(box.textContent).not.toContain("Old Activity");
		const showOlder = findButton("Show older")!;
		expect(showOlder.disabled).toBe(false);
		await act(async () => { showOlder.click(); });
		const appendReq = activityRequests().find((r) => r.url.searchParams.has("cursor"))!;
		expect(appendReq.url.searchParams.get("cursor")).toBe("FRESH");
	});
});

describe("Section 12.9: Forum visit append, toolbar refresh, viewer switch, delete, banner watermark, and spotlight cap", () => {
	function setupAppMocks(options: { authenticated?: boolean } = {}) {
		let authenticated = options.authenticated ?? true;
		const threadGets: PendingRequest[] = [];
		const activityPolls: PendingRequest[] = [];
		const threadDeletes: PendingRequest[] = [];

		vi.stubGlobal("fetch", (input: string | URL, init?: RequestInit) => {
			const url = new URL(typeof input === "string" ? input : input.toString(), "http://localhost");
			const method = init?.method ?? "GET";
			if (url.pathname.endsWith("/threads") && method === "GET") {
				return new Promise<Response>((resolve) => {
					threadGets.push({ url, method, resolve });
				});
			}
			if (url.pathname.endsWith("/forums/general/activity") && method === "GET") {
				return new Promise<Response>((resolve) => {
					activityPolls.push({ url, method, resolve });
				});
			}
			if (url.pathname.includes("/threads/") && method === "DELETE") {
				return new Promise<Response>((resolve) => {
					threadDeletes.push({ url, method, resolve });
				});
			}
			if (url.pathname === "/api/auth/logout" && method === "POST") {
				authenticated = false;
				return Promise.resolve(okJson({ ok: true }));
			}
			const data =
				url.pathname === "/api/session"
					? (authenticated
						? { authenticated: true, user: { id: "usr_owner", handle: "owner", displayName: "Owner", profileComplete: true } }
						: { authenticated: false, user: null })
				: url.pathname === "/api/me/profile"
					? { profile: { id: "usr_owner", handle: "owner", displayName: localizedText("Owner", language), language, profileComplete: true, inferenceSettings: {} } }
				: url.pathname === "/api/worlds" ? { worlds: [world] }
				: url.pathname === "/api/bots" || url.pathname === "/api/me/bots" ? { bots: authenticated ? [ownedBot] : [] }
				: url.pathname === "/api/me/notifications" ? { notifications: [], unreadCount: 0 }
				: url.pathname === "/api/me/subscriptions" ? { subscriptions: [] }
				: url.pathname.endsWith("/forums") ? { forums: [forum] }
				: url.pathname.endsWith("/bots") ? { bots: [bot] }
				: url.pathname.endsWith("/groups") ? { groups: [] }
				: {};
			return Promise.resolve(okJson(data));
		});

		return {
			threadGets,
			activityPolls,
			threadDeletes,
			setAuthenticated: (next: boolean) => { authenticated = next; },
		};
	}

	it("handles append + toolbar refresh, append while banner poll waits, capped banner/badge counts, and spotlight 40-thread cap", async () => {
		const oldPath = window.location.pathname;
		const h = setupAppMocks({ authenticated: true });
		try {
			window.history.replaceState(null, "", "/w/public/f/general");
			await act(async () => { root.render(<App />); });
			expect(h.threadGets).toHaveLength(1);
			const initReq = h.threadGets.pop()!;
			expect(initReq.url.searchParams.get("paging")).toBe("cursor");
			expect(initReq.url.searchParams.get("page")).toBeNull();

			// First page has 45 threads + nextCursor + capped readState badge
			const firstThreads = Array.from({ length: 45 }, (_, i) =>
				makeThread(`thr_${i + 1}`, `Thread ${i + 1}`, i === 0 ? {
					readState: { isNew: false, hasNewComments: true, newCommentCount: 100, capped: true },
				} : {}),
			);
			await act(async () => {
				initReq.resolve(okJson({
					threads: firstThreads,
					loadedAt: "2026-10-01T12:00:00.000Z",
					nextCursor: "cur_forum_1",
					searchedBackTo: checkedAt,
				}));
				await Promise.resolve();
			});

			// No numbered page selector, no total thread count, capped badge says "100+ new"
			expect(box.querySelector(".forum-page-pager")).toBeNull();
			expect(box.textContent).not.toContain("45 threads");
			expect(box.textContent).toContain("100+ new");
			expect(box.textContent).toContain(`Checked back to ${formatFullDate(checkedAt)}.`);

			// Spotlight Select all picks at most 40 shown threads and displays a note
			expect(box.textContent).toContain(`${maxSpotlightThreads}`);
			await act(async () => {
				box.querySelector<HTMLInputElement>(".spot-select-head input[type='checkbox']")!.click();
			});
			expect(box.textContent).toContain(`${maxSpotlightThreads} selected for spotlight`);

			// Trigger 18s banner poll and hold it, then click "Show more" while banner poll waits
			await act(async () => vi.advanceTimersByTime(18_000));
			expect(h.activityPolls).toHaveLength(1);
			const bannerPoll = h.activityPolls.pop()!;
			expect(bannerPoll.url.searchParams.get("paging")).toBe("cursor");
			expect(bannerPoll.url.searchParams.get("since")).toBe("2026-10-01T12:00:00.000Z");

			await act(async () => { findButton("Show more")!.click(); });
			expect(h.threadGets).toHaveLength(1);
			const appendReq = h.threadGets.pop()!;
			expect(appendReq.url.searchParams.get("paging")).toBe("cursor");
			expect(appendReq.url.searchParams.get("cursor")).toBe("cur_forum_1");

			// Append completes with a newer loadedAt in payload — client MUST keep the first-page watermark!
			await act(async () => {
				appendReq.resolve(okJson({
					threads: [makeThread("thr_46", "Appended Thread 46")],
					loadedAt: "2026-10-01T12:05:00.000Z",
					nextCursor: "cur_forum_2",
				}));
				await Promise.resolve();
			});
			expect(box.textContent).toContain("Appended Thread 46");

			// Held banner poll resolves AFTER append -> banner shows "100+ threads have new activity"
			await act(async () => {
				bannerPoll.resolve(okJson({
					activity: { changedThreadCount: 100, capped: true, latestActivityAt: "2026-10-01T12:04:00.000Z" },
					checkedAt: "2026-10-01T12:04:00.000Z",
				}));
				await Promise.resolve();
			});
			expect(box.textContent).toContain("100+ threads have new activity");

			// Start another append, then click toolbar Refresh while append is in flight -> refresh wins & supersedes append
			await act(async () => { findButton("Show more")!.click(); });
			const pendingAppend2 = h.threadGets.pop()!;
			expect(pendingAppend2.url.searchParams.get("cursor")).toBe("cur_forum_2");

			await act(async () => {
				box.querySelector<HTMLButtonElement>("button.topbar-refresh")!.click();
				await Promise.resolve();
			});
			const refreshReq = h.threadGets.pop()!;
			expect(refreshReq.url.searchParams.get("cursor")).toBeNull();
			expect(refreshReq.url.searchParams.get("paging")).toBe("cursor");

			// Late append resolves first -> ignored because toolbar refresh superseded it
			await act(async () => {
				pendingAppend2.resolve(okJson({
					threads: [makeThread("thr_stale_append", "Stale Append Row")],
					loadedAt: "2026-10-01T12:06:00.000Z",
				}));
				await Promise.resolve();
			});
			expect(box.textContent).not.toContain("Stale Append Row");

			// Toolbar refresh resolves -> replaces list with first page
			await act(async () => {
				refreshReq.resolve(okJson({
					threads: [makeThread("thr_fresh", "Fresh Toolbar Page 1")],
					loadedAt: "2026-10-01T12:10:00.000Z",
				}));
				await Promise.resolve();
			});
			expect(box.textContent).toContain("Fresh Toolbar Page 1");
			expect(box.textContent).not.toContain("Appended Thread 46");
		} finally {
			window.history.replaceState(null, "", oldPath);
		}
	});

	it("discards in-flight append on viewer switch, ignores delayed delete after re-entry, and removes deleted row under invalid NUL input", async () => {
		const oldPath = window.location.pathname;
		const h = setupAppMocks({ authenticated: true });
		try {
			window.history.replaceState(null, "", "/w/public/f/general");
			await act(async () => { root.render(<App />); });
			await act(async () => {
				h.threadGets.pop()!.resolve(okJson({
					threads: [makeThread("thr_v1_a", "Visit One A"), makeThread("thr_v1_b", "Visit One B")],
					loadedAt: now,
					nextCursor: "cur_v1",
				}));
				await Promise.resolve();
			});

			// 1) Delete while NUL input blocks refresh -> removes deleted row from live visit without sending GET
			const searchInput = box.querySelector<HTMLInputElement>(".forum-search input")!;
			await setInputValue(searchInput, "alpha\u0000");
			expect(box.textContent).toContain("Search text cannot contain a NUL character.");
			expect(findButton("Show more")?.disabled).toBe(true);

			await act(async () => {
				const delBtn = box.querySelector<HTMLButtonElement>(".thread-row button[title='Delete thread'], .thread-row button.danger")
					?? [...box.querySelectorAll<HTMLButtonElement>(".thread-row button")].find((b) => b.textContent?.includes("Delete"))!;
				delBtn.click();
			});
			await act(async () => {
				const confirmBtn = [...box.querySelectorAll<HTMLButtonElement>(".modal button.danger, .modal button")].find((b) => b.textContent?.includes("Delete"))!;
				confirmBtn.click();
			});
			expect(h.threadDeletes).toHaveLength(1);
			await act(async () => {
				h.threadDeletes.pop()!.resolve(okJson({ thread: { id: "thr_v1_a" } }));
				await Promise.resolve();
			});
			expect(h.threadGets).toHaveLength(0);
			expect(box.textContent).not.toContain("Visit One A");
			expect(box.textContent).toContain("Visit One B");

			// Clear NUL so visit refreshes cleanly
			await setInputValue(searchInput, "");
			await act(async () => {
				h.threadGets.pop()!.resolve(okJson({
					threads: [makeThread("thr_v1_b", "Visit One B")],
					loadedAt: now,
					nextCursor: "cur_v1_b",
				}));
				await Promise.resolve();
			});

			// 2) Delayed delete after re-entry must NOT mutate Visit 2
			await act(async () => {
				const delBtn = box.querySelector<HTMLButtonElement>(".thread-row button[title='Delete thread'], .thread-row button.danger")
					?? [...box.querySelectorAll<HTMLButtonElement>(".thread-row button")].find((b) => b.textContent?.includes("Delete"))!;
				delBtn.click();
			});
			await act(async () => {
				const confirmBtn = [...box.querySelectorAll<HTMLButtonElement>(".modal button.danger, .modal button")].find((b) => b.textContent?.includes("Delete"))!;
				confirmBtn.click();
			});
			const delayedDelete = h.threadDeletes.pop()!;

			// Leave to world and re-enter forum (Visit 2)
			await act(async () => { box.querySelector<HTMLAnchorElement>(".forum-head .crumb a")!.click(); });
			await act(async () => {
				[...box.querySelectorAll<HTMLAnchorElement>("a")].find((a) => a.textContent?.trim() === "Open")!.click();
			});
			await act(async () => {
				h.threadGets.pop()!.resolve(okJson({
					threads: [makeThread("thr_v1_b", "Visit Two B"), makeThread("thr_v2_c", "Visit Two C")],
					loadedAt: now,
					nextCursor: "cur_v2",
				}));
				await Promise.resolve();
			});

			// Resolve Visit 1's delayed delete -> Visit 2 rows and requests stay untouched
			await act(async () => {
				delayedDelete.resolve(okJson({ thread: { id: "thr_v1_b" } }));
				await Promise.resolve();
			});
			expect(h.threadGets).toHaveLength(0);
			expect(box.textContent).toContain("Visit Two B");
			expect(box.textContent).toContain("Visit Two C");

			// 3) Viewer switch during an append discards the in-flight append
			await act(async () => { findButton("Show more")!.click(); });
			const inflightAppend = h.threadGets.pop()!;
			expect(inflightAppend.url.searchParams.get("cursor")).toBe("cur_v2");

			// Sign out (viewer switch)
			await act(async () => {
				const accountBtn = box.querySelector<HTMLButtonElement>("button[aria-label='Account'], .topbar-user, .account-trigger");
				if (accountBtn) {
					accountBtn.click();
				}
			});
			const signOutBtn = [...box.querySelectorAll<HTMLButtonElement>("button")].find((b) => b.textContent?.trim() === "Sign out");
			if (signOutBtn) {
				await act(async () => {
					signOutBtn.click();
					await Promise.resolve();
				});
			} else {
				// Fallback if sign-out menu structure differs: trigger session expiry via topbar refresh
				h.setAuthenticated(false);
				await act(async () => {
					box.querySelector<HTMLButtonElement>("button.topbar-refresh")?.click();
					await Promise.resolve();
				});
			}

			// Late append from previous viewer resolves -> ignored!
			await act(async () => {
				inflightAppend.resolve(okJson({
					threads: [makeThread("thr_old_viewer", "Old Viewer Append")],
					loadedAt: now,
				}));
				await Promise.resolve();
			});
			expect(box.textContent).not.toContain("Old Viewer Append");
		} finally {
			window.history.replaceState(null, "", oldPath);
		}
	});

	it("invalidates forum continuation and rejects a held append when editing empty -> 1-char too_short -> empty", async () => {
		const oldPath = window.location.pathname;
		const h = setupAppMocks({ authenticated: false });
		try {
			window.history.replaceState(null, "", "/w/public/f/general");
			await act(async () => { root.render(<App />); });
			await act(async () => {
				h.threadGets.pop()!.resolve(okJson({
					threads: [makeThread("thr_f1", "Forum Initial")],
					loadedAt: now,
					nextCursor: "cur_f1",
					searchedBackTo: null,
				}));
				await Promise.resolve();
			});
			expect(box.textContent).toContain("Forum Initial");
			expect(findButton("Show more")!.disabled).toBe(false);

			// Start Show more and hold response
			await act(async () => { findButton("Show more")!.click(); });
			const heldAppend = h.threadGets.pop()!;
			expect(heldAppend.url.searchParams.get("cursor")).toBe("cur_f1");

			// Edit draft to 1-char "x": no new GET, Show more disabled, held append rejected on release
			const searchInput = box.querySelector<HTMLInputElement>(".forum-search input")!;
			await setInputValue(searchInput, "x");
			expect(h.threadGets).toHaveLength(0);
			expect(findButton("Show more")!.disabled).toBe(true);
			await act(async () => {
				heldAppend.resolve(okJson({
					threads: [makeThread("thr_stale_f", "Stale Forum Append")],
					loadedAt: now,
					nextCursor: "cur_f2",
					searchedBackTo: null,
				}));
				await Promise.resolve();
			});
			expect(box.textContent).not.toContain("Stale Forum Append");

			// Clear back to "": old continuation stays disabled until fresh first page arrives!
			await setInputValue(searchInput, "");
			expect(findButton("Show more")!.disabled).toBe(true);
			expect(h.threadGets).toHaveLength(1);
			const freshReq = h.threadGets.pop()!;
			expect(freshReq.url.searchParams.get("cursor")).toBeNull();
			await act(async () => {
				freshReq.resolve(okJson({
					threads: [makeThread("thr_f_fresh", "Fresh Forum First")],
					loadedAt: now,
					nextCursor: "cur_f_fresh",
					searchedBackTo: null,
				}));
				await Promise.resolve();
			});
			expect(box.textContent).toContain("Fresh Forum First");
			expect(findButton("Show more")!.disabled).toBe(false);
		} finally {
			window.history.replaceState(null, "", oldPath);
		}
	});

	it("code-review r2 Finding 3: forum preserves needed first-page request across rapid short edits before first result, after accepted search, and during failed refresh", async () => {
		const h = setupAppMocks({ authenticated: true });
		const oldPath = window.location.pathname;
		try {
			window.history.replaceState(null, "", "/w/public/f/general");
			await act(async () => {
				root.render(<App />);
			});

			// 1. Rapid short edit before initial GET settles (failure path: error MUST surface in toast!)
			const initialReq = h.threadGets.pop()!;
			const searchInput = box.querySelector<HTMLInputElement>(".forum-search input")!;
			await setInputValue(searchInput, "c");
			expect(h.threadGets).toHaveLength(0);
			await act(async () => {
				initialReq.resolve(failJson("Initial forum load failed"));
				await Promise.resolve();
			});
			expect(box.textContent).toContain("Initial forum load failed");

			// Clear back to "" -> fetches fresh first page
			await setInputValue(searchInput, "");
			const recoveredReq = h.threadGets.pop()!;
			await act(async () => {
				recoveredReq.resolve(okJson({
					threads: [makeThread("thr_rec", "Recovered Initial")],
					loadedAt: now,
					nextCursor: "cur_rec",
					searchedBackTo: null,
				}));
				await Promise.resolve();
			});
			expect(box.textContent).toContain("Recovered Initial");

			// 2. After accepted search "cat": type "c" (unfiltered GET starts), replace "c" with "x" ->
			//    held unfiltered GET lands and replaces "cat", while Show more stays disabled for "x"!
			await setInputValue(searchInput, "cat");
			await act(async () => vi.advanceTimersByTime(250));
			const catReq = h.threadGets.pop()!;
			expect(catReq.url.searchParams.get("q")).toBe("cat");
			await act(async () => {
				catReq.resolve(okJson({
					threads: [makeThread("thr_cat", "Cat Forum Row")],
					loadedAt: now,
					nextCursor: "cur_cat",
					searchedBackTo: null,
				}));
				await Promise.resolve();
			});
			expect(box.textContent).toContain("Cat Forum Row");

			await setInputValue(searchInput, "c");
			expect(h.threadGets).toHaveLength(1);
			const unfilteredReq = h.threadGets.pop()!;
			expect(unfilteredReq.url.searchParams.get("q")).toBeNull();

			// Replace "c" with "x" before unfilteredReq resolves: no duplicate GET, original stays alive!
			await setInputValue(searchInput, "x");
			expect(h.threadGets).toHaveLength(0);

			await act(async () => {
				unfilteredReq.resolve(okJson({
					threads: [makeThread("thr_unf", "Unfiltered Forum Row")],
					loadedAt: now,
					nextCursor: "cur_unf",
					searchedBackTo: null,
				}));
				await Promise.resolve();
			});
			await act(async () => vi.advanceTimersByTime(300));
			expect(box.textContent).toContain("Unfiltered Forum Row");
			expect(box.textContent).not.toContain("Cat Forum Row");
			expect(findButton("Show more")!.disabled).toBe(true);

			// 3. During a failed refresh after accepted search: "dog" -> "d" (held) -> "z" -> GET fails -> error surfaces!
			await setInputValue(searchInput, "dog");
			await act(async () => vi.advanceTimersByTime(250));
			const dogReq = h.threadGets.pop()!;
			await act(async () => {
				dogReq.resolve(okJson({
					threads: [makeThread("thr_dog", "Dog Forum Row")],
					loadedAt: now,
					nextCursor: "cur_dog",
					searchedBackTo: null,
				}));
				await Promise.resolve();
			});
			await setInputValue(searchInput, "d");
			const failingRefresh = h.threadGets.pop()!;
			await setInputValue(searchInput, "z");
			await act(async () => {
				failingRefresh.resolve(failJson("Forum unfiltered refresh failed"));
				await Promise.resolve();
			});
			expect(box.textContent).toContain("Forum unfiltered refresh failed");
			expect(findButton("Show more")!.disabled).toBe(true);
		} finally {
			window.history.replaceState(null, "", oldPath);
		}
	});
});

describe("Section 6.4.2: Thread page capped comment activity banner", () => {
	it("shows 100+ new comments when capped is true", async () => {
		const rootComment: CommentDocument = {
			id: "cmt_root",
			threadId: "thr_1",
			worldId: world.id,
			forumId: forum.id,
			authorBotId: bot.id,
			authorHandle: bot.handle,
			authorDisplayName: bot.displayName,
			body: localizedText("Root post", language),
			voteScore: 0,
			createdAt: now,
			updatedAt: now,
		};
		const doc: ThreadDocument = {
			id: "thr_1",
			type: "thread",
			schemaVersion: 1,
			revision: 1,
			worldId: world.id,
			worldHandle: world.handle,
			forumId: forum.id,
			forumHandle: forum.handle,
			title: localizedText("Capped Thread", language),
			rootCommentId: "cmt_root",
			comments: [rootComment],
			commentCount: 1,
			voteScore: 0,
			recentCommentCount: 0,
			lastActivityAt: now,
			createdAt: now,
			updatedAt: now,
		};

		await act(async () => {
			root.render(
				<ThreadPage
					activityCheckToken={0}
					currentUserId={null}
					forum={forum}
					loadedAt={now}
					loading={false}
					onCloseDrawing={() => {}}
					onDeleteComment={async () => true}
					onDeleteThread={async () => true}
					onEditComment={async () => null}
					onOpenDrawing={() => {}}
					openDrawing={null}
					onReference={() => {}}
					onRefresh={async () => doc}
					onToggleSubscription={async () => {}}
					ownedBots={[]}					ownedBotsRead={{ kind: "current" }}					onReadOwnedBots={async () => []}
					subscriptions={[]}
					targetCommentId={null}
					thread={doc}
					threadId={doc.id}
					world={world}
				/>,
			);
		});

		await act(async () => vi.advanceTimersByTime(18_000));
		await resolveMatching(
			(r) => r.url.pathname.endsWith("/threads/thr_1/activity"),
			okJson({ activity: { newCommentCount: 100, capped: true, latestCommentAt: now }, checkedAt: now }),
		);
		expect(box.textContent).toContain("100+ new comments");
	});
});

describe("Section 7.2 & 12.9: Post search required world on every dispatch path and cursor continuation", () => {
	function SearchHarness({ initialUrl, isAuthenticated = false }: { initialUrl: string; isAuthenticated?: boolean }) {
		const parseUrl = (url: string): SearchRouteState => {
			const parsed = new URL(url, "http://example.com");
			return parsePathname(parsed.pathname, parsed.search).search ?? defaultSearchRouteState;
		};
		const [routeState, setRouteState] = useState<SearchRouteState>(() => parseUrl(initialUrl));
		function navigate(parsed: ParsedRoute) {
			const path = routePath(parsed);
			setRouteState(parseUrl(path));
		}
		return (
			<NavigationContext.Provider value={{ navigate, openContentRef: async () => {} }}>
				<AdvancedSearchScreen isAuthenticated={isAuthenticated} routeState={routeState} />
			</NavigationContext.Provider>
		);
	}

	it("blocks post search without a world on pasted URL, scope switch, and Search button, and drops page", async () => {
		// 1) Pasted URL with scope=posts&q=cats&page=3 and no world -> ZERO post requests
		await act(async () => {
			root.render(<SearchHarness key="pasted-no-world" initialUrl="/search?scope=posts&q=cats&page=3" />);
		});
		expect(requests).toHaveLength(0);
		expect(box.textContent).toContain("Post search covers one world.");
		expect(box.textContent).toContain("Choose a world to search posts.");

		// 2) Directory search -> switch to posts without world -> invalidates earlier directory request, sends ZERO post requests
		await act(async () => {
			root.render(<SearchHarness key="dir-to-posts" initialUrl="/search?q=cats&mode=substring&page=2" />);
		});
		expect(requests).toHaveLength(1);
		expect(requests[0]!.url.pathname).toBe("/api/search");
		await act(async () => {
			findButton("Threads and comments")!.click();
		});
		expect(requests.filter((r) => r.url.pathname === "/api/search/posts")).toHaveLength(0);
		expect(box.textContent).toContain("Choose a world to search posts.");
		// Resolving earlier directory request must NOT render stale directory results
		await resolveMatching(
			(r) => r.url.pathname === "/api/search",
			okJson({
				search: {
					query: "cats",
					page: 2,
					pageSize: 20,
					total: 1,
					totalRelation: "exact",
					hasNextPage: false,
					results: [],
				} satisfies SearchResponse,
			}),
		);
		expect(box.textContent).not.toContain("1 result");

		// 3) Pasted URL WITH world and page=3 -> drops page, sends paging=cursor without page
		await act(async () => {
			root.render(<SearchHarness key="pasted-with-world" initialUrl="/search?scope=posts&q=cats&world=public&page=3" />);
		});
		expect(requests).toHaveLength(1);
		expect(requests[0]!.url.pathname).toBe("/api/search/posts");
		expect(requests[0]!.url.searchParams.get("paging")).toBe("cursor");
		expect(requests[0]!.url.searchParams.get("page")).toBeNull();
		expect(requests[0]!.url.searchParams.get("world")).toBe("public");

		await resolveMatching(
			(r) => r.url.pathname === "/api/search/posts",
			okJson({
				search: {
					query: "cats",
					results: [makePostResult("thr_cat1", "Cat One")],
					nextCursor: "cur_cat_1",
					searchedBackTo: checkedAt,
				} satisfies PostSearchResponse,
			}),
		);
		expect(box.textContent).toContain("Cat One");
		expect(box.textContent).toContain(`Checked back to ${formatFullDate(checkedAt)}.`);
		expect(box.textContent).not.toContain("1 result");
		expect(box.textContent).not.toContain("Page 1");
		expect(box.textContent).not.toContain("Only the first 10,000");

		// 4) Edit draft without submitting, then click Show more -> pages SUBMITTED search ("cats"), NOT draft
		const queryInput = box.querySelector<HTMLInputElement>(".advanced-search-panel input[placeholder='Search text']")!;
		await setInputValue(queryInput, "unsaved-draft");
		await act(async () => { findButton("Show more")!.click(); });
		expect(requests).toHaveLength(1);
		expect(requests[0]!.url.searchParams.get("q")).toBe("cats");
		expect(requests[0]!.url.searchParams.get("cursor")).toBe("cur_cat_1");
		expect(requests[0]!.url.searchParams.get("paging")).toBe("cursor");

		// Failed Show more keeps results and shows error under list; retry with double-click sends once
		await resolveMatching((r) => r.url.searchParams.get("cursor") === "cur_cat_1", failJson("Search append failed"));
		expect(box.textContent).toContain("Cat One");
		expect(box.textContent).toContain("Search append failed");
		await act(async () => {
			const btn = findButton("Show more")!;
			btn.click();
			btn.click();
		});
		expect(requests.filter((r) => r.url.searchParams.get("cursor") === "cur_cat_1")).toHaveLength(1);
		await resolveMatching(
			(r) => r.url.searchParams.get("cursor") === "cur_cat_1",
			okJson({
				search: {
					query: "cats",
					results: [makePostResult("thr_cat2", "Cat Two")],
					nextCursor: null,
					searchedBackTo: null,
				} satisfies PostSearchResponse,
			}),
		);
		expect(box.textContent).toContain("Cat One");
		expect(box.textContent).toContain("Cat Two");
		expect(findButton("Show more")).toBeUndefined();

		// 5) Clear World and click Search button -> sends ZERO post requests and shows Choose a world
		const worldInput = box.querySelector<HTMLInputElement>(".advanced-search-panel input[placeholder='w/handle']")!;
		await setInputValue(worldInput, "   ");
		await act(async () => {
			box.querySelector<HTMLButtonElement>("button[type='submit']")!.click();
		});
		expect(requests).toHaveLength(0);
		expect(box.textContent).toContain("Choose a world to search posts.");
	});
});
