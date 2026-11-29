import { act, useEffect, useRef, useState, type ComponentProps } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { localizedText, type ForumSummary, type LanguageTag, type ThreadSummary } from "@bickr/shared/model";
import type { ForumThreadPagination } from "@bickr/shared/social";
import { api } from "../../api";
import type { WorldView } from "../../components/content";
import { ForumPage, type ForumShownPagination, type ForumThreadRefreshOptions } from "./forum-page";

const language = "en" as LanguageTag;
const now = "2026-07-14T12:00:00.000Z";

const world: WorldView = {
	id: "wld_public",
	handle: "public",
	language,
	name: localizedText("Public", language),
	description: localizedText("A public world.", language),
	prompt: localizedText("Public world prompt.", language),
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

const forum: ForumSummary = {
	id: "frm_public",
	worldId: world.id,
	worldHandle: world.handle,
	handle: "general",
	language,
	description: localizedText("Public discussion.", language),
	createdByUserId: world.createdByUserId,
	readOnly: false,
	createdAt: now,
	updatedAt: now,
};

function makeThread(id: string, title: string): ThreadSummary {
	return {
		id,
		rootCommentId: `${id}_root`,
		worldId: world.id,
		worldHandle: world.handle,
		forumId: forum.id,
		forumHandle: forum.handle,
		authorBotId: "bot_author",
		authorHandle: "author",
		authorDisplayName: localizedText("Author", language),
		title: localizedText(title, language),
		bodyPreview: localizedText(`Preview for ${title}`, language),
		voteScore: 1,
		commentCount: 2,
		createdAt: now,
		lastActivityAt: now,
	};
}

type PendingFetch = {
	url: string;
	resolve: (response: Response) => void;
};

let root: Root;
let box: HTMLDivElement;
let pendingFetches: PendingFetch[];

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

async function resolveFetch(matcher: string | ((url: string) => boolean), response: Response) {
	const index = pendingFetches.findIndex((item) => (typeof matcher === "string" ? item.url === matcher : matcher(item.url)));
	expect(index, `Expected pending fetch matching ${String(matcher)}`).toBeGreaterThanOrEqual(0);
	const [entry] = pendingFetches.splice(index, 1);
	await act(async () => {
		entry!.resolve(response);
	});
}

async function setSearchInput(value: string) {
	await act(async () => {
		const input = box.querySelector<HTMLInputElement>(".forum-search input")!;
		Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value")!.set!.call(input, value);
		input.dispatchEvent(new Event("input", { bubbles: true }));
	});
}

/**
 * Mirrors App.tsx's per-forum intent ref, viewer generation, and out-of-range
 * double-retry state machine so DOM tests exercise the real App<->ForumPage contract.
 */
function ForumAppHarness({
	activeForum,
	currentUserId,
	onError,
	route = "forum",
}: {
	activeForum: ForumSummary;
	currentUserId: string | null;
	onError?: (message: string) => void;
	route?: "forum" | "world";
}) {
	const threadPageRequests = useRef(new Map<string, number>());
	const requestedRef = useRef<Record<string, { sort: string; page: number; query: string }>>({});
	const shownRef = useRef<Record<string, ForumShownPagination>>({});
	const viewerGenRef = useRef(0);
	const prevViewerRef = useRef<string | null>(currentUserId);
	const [viewerKey, setViewerKey] = useState(0);
	const [threadsByForum, setThreadsByForum] = useState<Record<string, ThreadSummary[]>>({});
	const [pagesByForum, setPagesByForum] = useState<Record<string, ForumShownPagination>>({});
	const [loadingByForum, setLoadingByForum] = useState<Record<string, boolean>>({});
	const [loadedAtByForum, setLoadedAtByForum] = useState<Record<string, string>>({});

	useEffect(() => {
		if (prevViewerRef.current === currentUserId) return;
		prevViewerRef.current = currentUserId;
		viewerGenRef.current += 1;
		setViewerKey(viewerGenRef.current);
		threadPageRequests.current.clear();
		requestedRef.current = {};
		shownRef.current = {};
		setThreadsByForum({});
		setPagesByForum({});
		setLoadingByForum({});
		setLoadedAtByForum({});
	}, [currentUserId]);

	function updateIntent(forumId: string, options: ForumThreadRefreshOptions) {
		threadPageRequests.current.set(forumId, (threadPageRequests.current.get(forumId) ?? 0) + 1);
		if (options.cancelPending) {
			setLoadingByForum((current) => (current[forumId] ? { ...current, [forumId]: false } : current));
			return;
		}
		const req = requestedRef.current[forumId];
		const shown = shownRef.current[forumId];
		requestedRef.current[forumId] = {
			sort: options.sort ?? req?.sort ?? shown?.sort ?? "hot",
			page: options.page ?? req?.page ?? shown?.currentPage ?? 1,
			query: options.query !== undefined ? options.query : (req?.query ?? shown?.query ?? ""),
		};
	}

	async function loadThreads(targetForum: ForumSummary, options?: ForumThreadRefreshOptions): Promise<ThreadSummary[]> {
		const req = requestedRef.current[targetForum.id];
		const shown = shownRef.current[targetForum.id];
		const sort = options?.sort ?? req?.sort ?? shown?.sort ?? "hot";
		const page = options?.page ?? req?.page ?? shown?.currentPage ?? 1;
		const query = options?.query !== undefined ? options.query : (req?.query ?? shown?.query ?? "");
		requestedRef.current[targetForum.id] = { sort, page, query };
		const generation = (threadPageRequests.current.get(targetForum.id) ?? 0) + 1;
		threadPageRequests.current.set(targetForum.id, generation);
		const viewerGen = viewerGenRef.current;
		const isCurrent = () => viewerGenRef.current === viewerGen && threadPageRequests.current.get(targetForum.id) === generation;

		setLoadingByForum((c) => ({ ...c, [targetForum.id]: true }));
		const fetchPage = (pageNum: number) => {
			const params = new URLSearchParams({ sort, page: String(pageNum), limit: "40" });
			if (query) params.set("q", query);
			return api<{ threads: ThreadSummary[]; loadedAt: string; pagination: ForumThreadPagination }>(
				`/api/worlds/${encodeURIComponent(targetForum.worldHandle)}/forums/${encodeURIComponent(targetForum.handle)}/threads?${params.toString()}`,
			);
		};
		let result = await fetchPage(page);
		if (!isCurrent()) return [];
		if (result.ok && result.data.pagination.currentPage > result.data.pagination.pageCount && result.data.pagination.pageCount >= 1) {
			result = await fetchPage(result.data.pagination.pageCount);
			if (!isCurrent()) return [];
			if (result.ok && result.data.pagination.currentPage > result.data.pagination.pageCount && result.data.pagination.pageCount >= 1) {
				result = await fetchPage(1);
				if (!isCurrent()) return [];
			}
		}
		setLoadingByForum((c) => ({ ...c, [targetForum.id]: false }));
		if (!result.ok) {
			onError?.(result.message);
			return [];
		}
		const shownPage: ForumShownPagination = { ...result.data.pagination, sort, query };
		requestedRef.current[targetForum.id] = { sort, page: shownPage.currentPage, query };
		shownRef.current = { ...shownRef.current, [targetForum.id]: shownPage };
		setThreadsByForum((c) => ({ ...c, [targetForum.id]: result.data.threads }));
		setPagesByForum((c) => ({ ...c, [targetForum.id]: shownPage }));
		setLoadedAtByForum((c) => ({ ...c, [targetForum.id]: result.data.loadedAt }));
		return result.data.threads;
	}

	useEffect(() => {
		if (route === "forum") {
			void loadThreads(activeForum, { query: "" });
		}
	}, [route, activeForum.id, viewerKey]);

	if (route !== "forum") {
		return <div className="world-placeholder">World view</div>;
	}
	return (
		<ForumPage
			currentUserId={currentUserId}
			forum={activeForum}
			loadedAt={loadedAtByForum[activeForum.id]}
			loading={Boolean(loadingByForum[activeForum.id])}
			onDeleteForum={async () => true}
			onDeleteThread={async () => true}
			onIntentChange={(intent) => updateIntent(activeForum.id, intent)}
			onReference={() => {}}
			onRefresh={(options) => loadThreads(activeForum, options)}
			onToggleSubscription={async () => {}}
			onUpdateForum={async () => true}
			ownedBots={[]}
			pagination={pagesByForum[activeForum.id]}
			subscribed={false}
			threads={threadsByForum[activeForum.id] ?? []}
			viewerKey={viewerKey}
			world={world}
		/>
	);
}

async function renderPage(extra: Partial<ComponentProps<typeof ForumPage>> = {}) {
	await act(async () => {
		root.render(
			<ForumPage
				currentUserId={null}
				forum={forum}
				loading={false}
				onDeleteForum={async () => true}
				onDeleteThread={async () => true}
				onReference={() => {}}
				onRefresh={async () => []}
				onToggleSubscription={async () => {}}
				onUpdateForum={async () => true}
				ownedBots={[]}
				subscribed={false}
				threads={[]}
				world={world}
				{...extra}
			/>,
		);
	});
}

beforeEach(() => {
	(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
	vi.useFakeTimers();
	pendingFetches = [];
	vi.stubGlobal("fetch", (url: string) => new Promise<Response>((resolve) => {
		pendingFetches.push({ url, resolve });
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

describe("Forum thread filter and pagination (B2, T10)", () => {
	it("filters threads, shows reply search link, Hot hint on empty page, and selects only filtered threads", async () => {
		const t1 = makeThread("thr_1", "Alpha thread");
		const t2 = makeThread("thr_2", "Beta thread");
		const onRefresh = vi.fn(async () => [t1]);

		await renderPage({
			currentUserId: "usr_reader",
			threads: [t1, t2],
			onRefresh,
			pagination: { sort: "hot", currentPage: 1, pageCount: 1, pageSize: 40, total: 2, offset: 0, hasMore: false, query: "" },
		});

		const input = box.querySelector<HTMLInputElement>(".forum-search input")!;
		expect(input.placeholder).toBe("Search thread titles and opening posts in f/general");
		expect(box.querySelector(".search-results")).toBeNull();

		// 1-char query shows hint and does not call onRefresh
		await setSearchInput("a");
		await act(async () => vi.advanceTimersByTime(300));
		expect(box.textContent).toContain("Type at least 2 characters to search.");
		expect(onRefresh).not.toHaveBeenCalled();

		// Accepted query waits 250ms, calls onRefresh({ page: 1, query: "alpha" }), and shows reply search link
		await setSearchInput("alpha");
		const replyLink = box.querySelector<HTMLAnchorElement>(".forum-search-replies-link a");
		expect(replyLink?.textContent).toBe("Search replies in f/general");
		expect(replyLink?.getAttribute("href")).toBe("/search?scope=posts&q=alpha&types=comment&world=public&forum=general");
		expect(onRefresh).not.toHaveBeenCalled();
		await act(async () => vi.advanceTimersByTime(250));
		expect(onRefresh).toHaveBeenCalledWith({ page: 1, query: "alpha" });

		// Render filtered single match under Hot: matching count + Hot hint + spotlight select-all selects only filtered thread
		await renderPage({
			currentUserId: "usr_reader",
			threads: [t1],
			onRefresh,
			pagination: { sort: "hot", currentPage: 1, pageCount: 1, pageSize: 40, total: 1, offset: 0, hasMore: false, query: "alpha" },
		});
		expect(box.textContent).toContain("1 matching thread");
		expect(box.textContent).toContain("Hot lists threads active in the last 7 days. Choose New to search all threads.");
		await act(async () => {
			box.querySelector<HTMLInputElement>(".spot-select-head input[type='checkbox']")!.click();
		});
		expect(box.textContent).toContain("1 selected for spotlight");

		// Empty filtered page under Hot still shows Hot hint and "No threads match this search."
		await renderPage({
			currentUserId: null,
			threads: [],
			onRefresh,
			pagination: { sort: "hot", currentPage: 1, pageCount: 1, pageSize: 40, total: 0, offset: 0, hasMore: false, query: "alpha" },
		});
		expect(box.textContent).toContain("0 matching threads");
		expect(box.textContent).toContain("Hot lists threads active in the last 7 days. Choose New to search all threads.");
		expect(box.textContent).toContain("No threads match this search.");

		// Empty page with positive total shows "This page is empty." and link to page 1 (NOT "No threads match this search.")
		await renderPage({
			currentUserId: null,
			threads: [],
			onRefresh,
			pagination: { sort: "recent", currentPage: 3, pageCount: 2, pageSize: 40, total: 5, offset: 80, hasMore: false, query: "alpha" },
		});
		expect(box.textContent).toContain("This page is empty.");
		expect(box.textContent).not.toContain("No threads match this search.");
	});

	it("retries out-of-range page to pageCount then page 1 on second shrink, and preserves shown page on failure", async () => {
		const errors: string[] = [];
		await act(async () => {
			root.render(<ForumAppHarness activeForum={forum} currentUserId="usr_reader" onError={(m) => errors.push(m)} />);
		});
		const t1 = makeThread("thr_1", "Initial");
		await resolveFetch(
			"/api/worlds/public/forums/general/threads?sort=hot&page=1&limit=40",
			okJson({
				threads: [t1],
				loadedAt: now,
				pagination: { currentPage: 1, pageCount: 5, pageSize: 40, total: 180, offset: 0, hasMore: true },
			}),
		);

		// Select thread, then jump to page 5 -> shrinks to pageCount=3 -> shrinks again to pageCount=2 -> retries page 1!
		await act(async () => {
			box.querySelector<HTMLInputElement>(".thread-row input[type='checkbox']")!.click();
		});
		expect(box.textContent).toContain("1 selected for spotlight");

		await act(async () => {
			const page5Btn = box.querySelector<HTMLButtonElement>('.forum-page-pager button[aria-label="Open page 5"]')!;
			page5Btn.click();
		});
		await resolveFetch(
			"/api/worlds/public/forums/general/threads?sort=hot&page=5&limit=40",
			okJson({
				threads: [],
				loadedAt: now,
				pagination: { currentPage: 5, pageCount: 3, pageSize: 40, total: 100, offset: 160, hasMore: false },
			}),
		);
		// First clamp requests page 3
		await resolveFetch(
			"/api/worlds/public/forums/general/threads?sort=hot&page=3&limit=40",
			okJson({
				threads: [],
				loadedAt: now,
				pagination: { currentPage: 3, pageCount: 2, pageSize: 40, total: 50, offset: 80, hasMore: false },
			}),
		);
		// Second shrink requests page 1
		const tPage1 = makeThread("thr_p1", "Page One After Shrink");
		await resolveFetch(
			"/api/worlds/public/forums/general/threads?sort=hot&page=1&limit=40",
			okJson({
				threads: [tPage1],
				loadedAt: now,
				pagination: { currentPage: 1, pageCount: 2, pageSize: 40, total: 50, offset: 0, hasMore: true },
			}),
		);
		expect(box.textContent).toContain("Page One After Shrink");

		// Select tPage1, then trigger a failed search -> shown page, count, and selection remain intact
		await act(async () => {
			box.querySelector<HTMLInputElement>(".thread-row input[type='checkbox']")!.click();
		});
		await setSearchInput("broken");
		await act(async () => vi.advanceTimersByTime(250));
		await resolveFetch(
			"/api/worlds/public/forums/general/threads?sort=hot&page=1&limit=40&q=broken",
			failJson("Search failed"),
		);
		expect(errors).toEqual(["Search failed"]);
		expect(box.textContent).toContain("Page One After Shrink");
		expect(box.textContent).toContain("1 selected for spotlight");
	});

	it("keeps newer query on activity banner before & after dispatch, resets on re-entry, and clears on sign-out / session expiry", async () => {
		await act(async () => {
			root.render(<ForumAppHarness activeForum={forum} currentUserId="usr_reader" />);
		});
		await resolveFetch(
			"/api/worlds/public/forums/general/threads?sort=hot&page=1&limit=40",
			okJson({
				threads: [makeThread("thr_init", "Init")],
				loadedAt: now,
				pagination: { currentPage: 1, pageCount: 1, pageSize: 40, total: 1, offset: 0, hasMore: false },
			}),
		);

		// Trigger activity banner
		await act(async () => vi.advanceTimersByTime(18_000));
		await resolveFetch(
			(url) => url.includes("/activity?since="),
			okJson({ activity: { newThreadCount: 2, updatedThreadCount: 0 } }),
		);
		expect(box.querySelector(".activity-banner")).not.toBeNull();

		// Type "alpha" (in 250ms debounce window) -> click activity banner BEFORE dispatch -> banner uses intent "alpha" immediately!
		await setSearchInput("alpha");
		await act(async () => {
			box.querySelector<HTMLButtonElement>(".activity-banner")!.click();
		});
		expect(pendingFetches.some((f) => f.url === "/api/worlds/public/forums/general/threads?sort=hot&page=1&limit=40&q=alpha")).toBe(true);
		// Type "beta" -> advances 250ms (dispatches beta), then banner arrives and responds out-of-order (beta first, then alpha)
		await setSearchInput("beta");
		await act(async () => vi.advanceTimersByTime(250));
		await resolveFetch(
			"/api/worlds/public/forums/general/threads?sort=hot&page=1&limit=40&q=beta",
			okJson({
				threads: [makeThread("thr_beta", "Beta Match")],
				loadedAt: now,
				pagination: { currentPage: 1, pageCount: 1, pageSize: 40, total: 1, offset: 0, hasMore: false },
			}),
		);
		await resolveFetch(
			"/api/worlds/public/forums/general/threads?sort=hot&page=1&limit=40&q=alpha",
			okJson({
				threads: [makeThread("thr_alpha", "Stale Alpha Match")],
				loadedAt: now,
				pagination: { currentPage: 1, pageCount: 1, pageSize: 40, total: 1, offset: 0, hasMore: false },
			}),
		);
		expect(box.textContent).toContain("Beta Match");
		expect(box.textContent).not.toContain("Stale Alpha Match");

		// Leave forum and re-enter -> starts unfiltered with ONE load and empty search box
		await act(async () => {
			root.render(<ForumAppHarness activeForum={forum} currentUserId="usr_reader" route="world" />);
		});
		const beforeReenter = pendingFetches.length;
		await act(async () => {
			root.render(<ForumAppHarness activeForum={forum} currentUserId="usr_reader" route="forum" />);
		});
		const reenterReqs = pendingFetches.slice(beforeReenter).filter((f) => f.url.includes("/threads?"));
		expect(reenterReqs.map((f) => f.url)).toEqual([
			"/api/worlds/public/forums/general/threads?sort=hot&page=1&limit=40",
		]);
		expect(box.querySelector<HTMLInputElement>(".forum-search input")?.value).toBe("");
		await resolveFetch(
			"/api/worlds/public/forums/general/threads?sort=hot&page=1&limit=40",
			okJson({
				threads: [makeThread("thr_reenter", "Reentered Thread")],
				loadedAt: now,
				pagination: { currentPage: 1, pageCount: 1, pageSize: 40, total: 1, offset: 0, hasMore: false },
			}),
		);

		// Session expiry / sign-out while a search timer AND an in-flight request are pending:
		await setSearchInput("secret");
		await act(async () => vi.advanceTimersByTime(250));
		expect(pendingFetches.some((f) => f.url.includes("q=secret"))).toBe(true);
		await setSearchInput("pending_timer");
		// Viewer signs out / session expires -> clears query, cancels timer, invalidates old response, loads once unfiltered
		await act(async () => {
			root.render(<ForumAppHarness activeForum={forum} currentUserId={null} route="forum" />);
		});
		await act(async () => vi.advanceTimersByTime(300));
		expect(pendingFetches.some((f) => f.url.includes("q=pending_timer"))).toBe(false);
		expect(box.querySelector<HTMLInputElement>(".forum-search input")?.value).toBe("");
		// Late response from old viewer is ignored
		await resolveFetch(
			(url) => url.includes("q=secret"),
			okJson({
				threads: [makeThread("thr_secret", "Old Viewer Secret")],
				loadedAt: now,
				pagination: { currentPage: 1, pageCount: 1, pageSize: 40, total: 1, offset: 0, hasMore: false },
			}),
		);
		expect(box.textContent).not.toContain("Old Viewer Secret");
		await resolveFetch(
			"/api/worlds/public/forums/general/threads?sort=hot&page=1&limit=40",
			okJson({
				threads: [makeThread("thr_guest", "Guest Visible Thread")],
				loadedAt: now,
				pagination: { currentPage: 1, pageCount: 1, pageSize: 40, total: 1, offset: 0, hasMore: false },
			}),
		);
		expect(box.textContent).toContain("Guest Visible Thread");
	});

	it("cancels pending work, sends no request, keeps shown threads, and shows NUL error on forum page", async () => {
		await act(async () => {
			root.render(<ForumAppHarness activeForum={forum} currentUserId={null} route="forum" />);
		});
		await resolveFetch(
			"/api/worlds/public/forums/general/threads?sort=hot&page=1&limit=40",
			okJson({
				threads: [makeThread("thr_1", "Initial Forum Thread")],
				loadedAt: now,
				pagination: { currentPage: 1, pageCount: 1, pageSize: 40, total: 1, offset: 0, hasMore: false },
			}),
		);
		// Finished search for "lantern"
		await setSearchInput("lantern");
		await act(async () => vi.advanceTimersByTime(250));
		await resolveFetch(
			"/api/worlds/public/forums/general/threads?sort=hot&page=1&limit=40&q=lantern",
			okJson({
				threads: [makeThread("thr_2", "Lantern Match Thread")],
				loadedAt: now,
				pagination: { currentPage: 1, pageCount: 1, pageSize: 40, total: 1, offset: 0, hasMore: false },
			}),
		);
		expect(box.textContent).toContain("Lantern Match Thread");
		expect(pendingFetches).toHaveLength(0);

		// 1) Type NUL after finished search -> no request sent, shown rows stay, NUL message shows
		await setSearchInput("lantern\u0000");
		await act(async () => vi.advanceTimersByTime(300));
		expect(pendingFetches).toHaveLength(0);
		expect(box.textContent).toContain("Search text cannot contain a NUL character.");
		expect(box.textContent).toContain("Lantern Match Thread");

		// 2) Type NUL during a pending in-flight search -> cancels pending request, sends no new request, late response ignored
		await setSearchInput("beacon");
		await act(async () => vi.advanceTimersByTime(250));
		expect(pendingFetches).toHaveLength(1);
		expect(pendingFetches[0]!.url).toBe("/api/worlds/public/forums/general/threads?sort=hot&page=1&limit=40&q=beacon");
		await setSearchInput("beacon\u0000");
		await act(async () => vi.advanceTimersByTime(300));
		expect(pendingFetches).toHaveLength(1);
		expect(box.textContent).toContain("Search text cannot contain a NUL character.");
		expect(box.textContent).toContain("Lantern Match Thread");
		await resolveFetch(
			"/api/worlds/public/forums/general/threads?sort=hot&page=1&limit=40&q=beacon",
			okJson({
				threads: [makeThread("thr_3", "Stale Beacon Thread")],
				loadedAt: now,
				pagination: { currentPage: 1, pageCount: 1, pageSize: 40, total: 1, offset: 0, hasMore: false },
			}),
		);
		expect(box.textContent).not.toContain("Stale Beacon Thread");
		expect(box.textContent).toContain("Lantern Match Thread");
	});
});
