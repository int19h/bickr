import { act, useEffect, useRef, useState, type ComponentProps } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { localizedText, type ForumSummary, type LanguageTag, type ThreadSummary } from "@bickr/shared/model";
import type { ForumThreadPagination } from "@bickr/shared/social";
import App from "../../App";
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
	const requestedRef = useRef<Record<string, { sort: string; page: number; query: string; invalid?: boolean }>>({});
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
		const req = requestedRef.current[forumId];
		const shown = shownRef.current[forumId];
		if (options.invalid) {
			setLoadingByForum((current) => (current[forumId] ? { ...current, [forumId]: false } : current));
			requestedRef.current[forumId] = {
				sort: req?.sort ?? shown?.sort ?? "hot",
				page: req?.page ?? shown?.currentPage ?? 1,
				query: shown?.query ?? "",
				invalid: true,
			};
			return;
		}
		requestedRef.current[forumId] = {
			sort: options.sort ?? req?.sort ?? shown?.sort ?? "hot",
			page: options.page ?? req?.page ?? shown?.currentPage ?? 1,
			query: options.query !== undefined ? options.query : (req?.query ?? shown?.query ?? ""),
			invalid: options.query !== undefined ? false : Boolean(req?.invalid),
		};
	}

	async function loadThreads(targetForum: ForumSummary, options?: ForumThreadRefreshOptions): Promise<ThreadSummary[]> {
		const req = requestedRef.current[targetForum.id];
		if (req?.invalid && options?.query === undefined) {
			return [];
		}
		const shown = shownRef.current[targetForum.id];
		const sort = options?.sort ?? req?.sort ?? shown?.sort ?? "hot";
		const page = options?.page ?? req?.page ?? shown?.currentPage ?? 1;
		const query = options?.query !== undefined ? options.query : (req?.query ?? shown?.query ?? "");
		requestedRef.current[targetForum.id] = { sort, page, query, invalid: false };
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

		// Accepted query waits 250ms, calls onRefresh({ page: 1, pageReason: "reset", query: "alpha" }), and shows reply search link
		await setSearchInput("alpha");
		const replyLink = box.querySelector<HTMLAnchorElement>(".forum-search-replies-link a");
		expect(replyLink?.textContent).toBe("Search replies in f/general");
		expect(replyLink?.getAttribute("href")).toBe("/search?scope=posts&q=alpha&types=comment&world=public&forum=general");
		expect(onRefresh).not.toHaveBeenCalled();
		await act(async () => vi.advanceTimersByTime(250));
		expect(onRefresh).toHaveBeenCalledWith({ page: 1, pageReason: "reset", query: "alpha" });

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

	it("restores stored unfiltered page on forum re-entry without showing stale filtered matches (delayed or failed)", async () => {
		const oldPath = window.location.pathname;
		const originalMatchMedia = window.matchMedia;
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
		const threadRequests: Array<{ url: URL; resolve: (res: Response) => void }> = [];
		vi.stubGlobal("fetch", (input: string | URL) => {
			const url = new URL(typeof input === "string" ? input : input.toString(), "http://localhost");
			if (url.pathname.endsWith("/threads")) {
				return new Promise<Response>((resolve) => {
					threadRequests.push({ url, resolve });
				});
			}
			const data =
				url.pathname === "/api/session" ? { authenticated: false, user: null }
				: url.pathname === "/api/worlds" ? { worlds: [world] }
				: url.pathname.endsWith("/forums") ? { forums: [forum] }
				: url.pathname.endsWith("/bots") ? { bots: [] }
				: url.pathname.endsWith("/groups") ? { groups: [] }
				: {};
			return Promise.resolve(okJson(data));
		});
		const answerThread = async (
			index: number,
			payload: { ok: true; threads: ThreadSummary[]; currentPage: number; pageCount: number; total: number } | { ok: false; message: string },
		) => {
			await act(async () => {
				threadRequests[index]!.resolve(
					payload.ok
						? okJson({
							threads: payload.threads,
							loadedAt: now,
							pagination: {
								currentPage: payload.currentPage,
								pageCount: payload.pageCount,
								pageSize: 40,
								total: payload.total,
								offset: (payload.currentPage - 1) * 40,
								hasMore: payload.currentPage < payload.pageCount,
							},
						})
						: failJson(payload.message),
				);
				await Promise.resolve();
			});
		};
		const leaveAndReenter = async () => {
			await act(async () => {
				box.querySelector<HTMLAnchorElement>(".forum-head .crumb a")!.click();
			});
			const open = [...box.querySelectorAll<HTMLAnchorElement>("a")].find((a) => a.textContent?.trim() === "Open")!;
			await act(async () => {
				open.click();
			});
		};

		try {
			window.history.replaceState(null, "", "/w/public/f/general");
			await act(async () => {
				root.render(<App />);
			});
			// Initial unfiltered Hot page 1, switch to New (recent) page 1, then page 2 (stored unfiltered sort=recent, page=2)
			expect(threadRequests).toHaveLength(1);
			expect(threadRequests[0]!.url.search).toBe("?sort=hot&page=1&limit=40");
			await answerThread(0, { ok: true, threads: [makeThread("thr_u1", "Unfiltered Page 1")], currentPage: 1, pageCount: 2, total: 80 });
			await act(async () => {
				const newBtn = [...box.querySelectorAll<HTMLButtonElement>(".forum-head .actions .seg button")].find((b) => b.textContent?.trim() === "New")!;
				newBtn.click();
			});
			expect(threadRequests[1]!.url.search).toBe("?sort=recent&page=1&limit=40");
			await answerThread(1, { ok: true, threads: [makeThread("thr_r1", "Recent Page 1")], currentPage: 1, pageCount: 2, total: 80 });
			await act(async () => {
				const page2Btn = [...box.querySelectorAll<HTMLButtonElement>("button")].find((b) => b.textContent?.trim() === "2")!;
				page2Btn.click();
			});
			expect(threadRequests[2]!.url.search).toBe("?sort=recent&page=2&limit=40");
			await answerThread(2, { ok: true, threads: [makeThread("thr_u2", "Unfiltered Page 2")], currentPage: 2, pageCount: 2, total: 80 });

			// Filter to "needle" with 41 matches under Hot -> page 1 -> page 2
			await setSearchInput("needle");
			await act(async () => vi.advanceTimersByTime(250));
			expect(threadRequests[3]!.url.search).toBe("?sort=recent&page=1&limit=40&q=needle");
			await answerThread(3, { ok: true, threads: [makeThread("thr_n1", "Needle Page 1")], currentPage: 1, pageCount: 2, total: 41 });
			await act(async () => {
				const hotBtn = [...box.querySelectorAll<HTMLButtonElement>(".forum-head .actions .seg button")].find((b) => b.textContent?.trim() === "Hot")!;
				hotBtn.click();
			});
			expect(threadRequests[4]!.url.search).toBe("?sort=hot&page=1&limit=40&q=needle");
			await answerThread(4, { ok: true, threads: [makeThread("thr_nh1", "Needle Hot Page 1")], currentPage: 1, pageCount: 2, total: 41 });
			await act(async () => {
				const page2Btn = [...box.querySelectorAll<HTMLButtonElement>("button")].find((b) => b.textContent?.trim() === "2")!;
				page2Btn.click();
			});
			expect(threadRequests[5]!.url.search).toBe("?sort=hot&page=2&limit=40&q=needle");
			await answerThread(5, { ok: true, threads: [makeThread("thr_n2", "Needle Page 2")], currentPage: 2, pageCount: 2, total: 41 });
			expect(box.textContent).toContain("41 matching threads");
			expect(box.textContent).toContain("Needle Page 2");

			// Leave and return: must request stored unfiltered sort=recent, page=2 with NO query, show New selected & loading (no stale filtered rows/count)
			await leaveAndReenter();
			expect(threadRequests).toHaveLength(7);
			expect(threadRequests[6]!.url.search).toBe("?sort=recent&page=2&limit=40");
			expect(box.querySelector<HTMLInputElement>(".forum-search input")?.value).toBe("");
			expect(box.textContent).toContain("Loading threads");
			expect(box.textContent).not.toContain("41 matching threads");
			expect(box.textContent).not.toContain("Needle Page 2");
			const sortButtonsWhileLoading = [...box.querySelectorAll<HTMLButtonElement>(".forum-head .actions .seg button")];
			expect(sortButtonsWhileLoading.find((b) => b.textContent?.trim() === "Hot")?.getAttribute("aria-pressed")).toBe("false");
			expect(sortButtonsWhileLoading.find((b) => b.textContent?.trim() === "New")?.getAttribute("aria-pressed")).toBe("true");

			// Fail the re-entry request: must show error, keep New selected, and still NO stale filtered rows/count
			await answerThread(6, { ok: false, message: "Re-entry failed" });
			expect(box.textContent).toContain("Re-entry failed");
			expect(box.textContent).not.toContain("41 matching threads");
			expect(box.textContent).not.toContain("Needle Page 2");
			const sortButtonsAfterFailure = [...box.querySelectorAll<HTMLButtonElement>(".forum-head .actions .seg button")];
			expect(sortButtonsAfterFailure.find((b) => b.textContent?.trim() === "Hot")?.getAttribute("aria-pressed")).toBe("false");
			expect(sortButtonsAfterFailure.find((b) => b.textContent?.trim() === "New")?.getAttribute("aria-pressed")).toBe("true");

			// Within one visit, after a successful page, a failed subsequent request keeps the last successful page (B2.1)
			await setSearchInput("beacon");
			await act(async () => vi.advanceTimersByTime(250));
			await answerThread(7, { ok: true, threads: [makeThread("thr_b1", "Beacon Page 1")], currentPage: 1, pageCount: 2, total: 41 });
			await act(async () => {
				const page2Btn = [...box.querySelectorAll<HTMLButtonElement>("button")].find((b) => b.textContent?.trim() === "2")!;
				page2Btn.click();
			});
			await answerThread(8, { ok: false, message: "Page 2 failed" });
			expect(box.textContent).toContain("Page 2 failed");
			expect(box.textContent).toContain("Beacon Page 1");
		} finally {
			window.history.replaceState(null, "", oldPath);
			Object.defineProperty(window, "matchMedia", { configurable: true, value: originalMatchMedia });
		}
	});

	it("blocks sort, paging, banner, top-bar refresh, and delete refresh while NUL input is invalid, then resumes on valid edit", async () => {
		const oldPath = window.location.pathname;
		const originalMatchMedia = window.matchMedia;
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
		const threadListRequests: URL[] = [];
		const pendingThreadLists: Array<{ url: URL; resolve: (res: Response) => void }> = [];
		let deleteCalls = 0;
		vi.stubGlobal("fetch", (input: string | URL, init?: RequestInit) => {
			const url = new URL(typeof input === "string" ? input : input.toString(), "http://localhost");
			if (url.pathname.endsWith("/threads") && (!init?.method || init.method === "GET")) {
				threadListRequests.push(url);
				return new Promise<Response>((resolve) => {
					pendingThreadLists.push({ url, resolve });
				});
			}
			if (init?.method === "DELETE" && url.pathname.includes("/threads/")) {
				deleteCalls += 1;
				return Promise.resolve(okJson({ deleted: true }));
			}
			if (url.pathname.endsWith("/activity")) {
				return Promise.resolve(okJson({ activity: { newThreadCount: 2, updatedThreadCount: 0 } }));
			}
			const data =
				url.pathname === "/api/session"
					? { authenticated: true, user: { id: "usr_owner", handle: "owner", displayName: "Owner", profileComplete: true } }
				: url.pathname === "/api/me/profile"
					? { profile: { id: "usr_owner", handle: "owner", displayName: localizedText("Owner", language), language, profileComplete: true, inferenceSettings: {} } }
				: url.pathname === "/api/worlds" ? { worlds: [world] }
				: url.pathname === "/api/bots" ? { bots: [] }
				: url.pathname === "/api/me/notifications" ? { notifications: [], unreadCount: 0 }
				: url.pathname === "/api/me/subscriptions" ? { subscriptions: [] }
				: url.pathname.endsWith("/forums") ? { forums: [forum] }
				: url.pathname.endsWith("/bots") ? { bots: [] }
				: url.pathname.endsWith("/groups") ? { groups: [] }
				: {};
			return Promise.resolve(okJson(data));
		});
		const answerLatest = async (threads: ThreadSummary[], total = threads.length, pageCount = 1) => {
			const entry = pendingThreadLists.pop()!;
			await act(async () => {
				entry.resolve(
					okJson({
						threads,
						loadedAt: now,
						pagination: { currentPage: 1, pageCount, pageSize: 40, total, offset: 0, hasMore: pageCount > 1 },
					}),
				);
				await Promise.resolve();
			});
		};

		try {
			window.history.replaceState(null, "", "/w/public/f/general");
			await act(async () => {
				root.render(<App />);
			});
			await answerLatest([makeThread("thr_init", "Initial Thread")], 1, 1);

			// Search for "needle" -> 2 pages so paging buttons exist
			await setSearchInput("needle");
			await act(async () => vi.advanceTimersByTime(250));
			await answerLatest([makeThread("thr_n1", "Needle Ready")], 41, 2);

			// Trigger the 18s activity poll so the activity banner appears
			await act(async () => vi.advanceTimersByTime(18_000));
			expect(box.textContent).toContain("2 new threads");

			// Type "other" then append NUL before debounce fires
			await setSearchInput("other");
			await setSearchInput("other\u0000");
			expect(box.textContent).toContain("Search text cannot contain a NUL character.");

			const countWhileInvalid = threadListRequests.length;

			// 1. Sort button (New)
			await act(async () => {
				const newBtn = [...box.querySelectorAll<HTMLButtonElement>(".forum-head .actions .seg button")].find((b) => b.textContent?.trim() === "New")!;
				newBtn.click();
			});
			// 2. Page selector (Page 2)
			await act(async () => {
				const page2Btn = [...box.querySelectorAll<HTMLButtonElement>("button")].find((b) => b.textContent?.trim() === "2")!;
				page2Btn.click();
			});
			// 3. Activity banner
			await act(async () => {
				const banner = [...box.querySelectorAll<HTMLButtonElement>("button")].find((b) => b.textContent?.includes("2 new threads"))!;
				banner.click();
			});
			// 4. Top-bar Refresh button
			await act(async () => {
				const refreshBtn = box.querySelector<HTMLButtonElement>(".topbar-refresh")!;
				refreshBtn.click();
			});
			// 5. Delete thread refresh path
			await act(async () => {
				const delBtn = box.querySelector<HTMLButtonElement>(".thread-row button[title='Delete thread'], .thread-row button.danger, .thread-row button[aria-label*='Delete']")
					?? [...box.querySelectorAll<HTMLButtonElement>(".thread-row button")].find((b) => b.textContent?.includes("Delete"))!;
				delBtn.click();
			});
			await act(async () => {
				const confirmBtn = [...box.querySelectorAll<HTMLButtonElement>(".modal button.danger, [role='dialog'] button.danger, .modal button")].find((b) => b.textContent?.includes("Delete"))!;
				confirmBtn.click();
			});
			expect(deleteCalls).toBe(1);
			await act(async () => vi.advanceTimersByTime(300));

			// ZERO /threads list requests sent across all five refresh paths while NUL is in the box
			expect(threadListRequests).toHaveLength(countWhileInvalid);

			// Valid edit resumes searching normally
			await setSearchInput("fresh");
			await act(async () => vi.advanceTimersByTime(250));
			expect(threadListRequests).toHaveLength(countWhileInvalid + 1);
			expect(threadListRequests.at(-1)!.search).toBe("?sort=hot&page=1&limit=40&q=fresh");
		} finally {
			window.history.replaceState(null, "", oldPath);
			Object.defineProperty(window, "matchMedia", { configurable: true, value: originalMatchMedia });
		}
	});

	it("does not refresh a discarded forum search when a delete finishes after leaving the forum", async () => {
		const oldPath = window.location.pathname;
		const originalMatchMedia = window.matchMedia;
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
		const threadListRequests: URL[] = [];
		const pendingThreadLists: Array<{ url: URL; resolve: (res: Response) => void }> = [];
		const pendingDeletes: Array<{ url: URL; resolve: (res: Response) => void }> = [];
		vi.stubGlobal("fetch", (input: string | URL, init?: RequestInit) => {
			const url = new URL(typeof input === "string" ? input : input.toString(), "http://localhost");
			if (url.pathname.endsWith("/threads") && (!init?.method || init.method === "GET")) {
				threadListRequests.push(url);
				return new Promise<Response>((resolve) => {
					pendingThreadLists.push({ url, resolve });
				});
			}
			if (init?.method === "DELETE" && url.pathname.includes("/threads/")) {
				return new Promise<Response>((resolve) => {
					pendingDeletes.push({ url, resolve });
				});
			}
			const data =
				url.pathname === "/api/session"
					? { authenticated: true, user: { id: "usr_owner", handle: "owner", displayName: "Owner", profileComplete: true } }
				: url.pathname === "/api/me/profile"
					? { profile: { id: "usr_owner", handle: "owner", displayName: localizedText("Owner", language), language, profileComplete: true, inferenceSettings: {} } }
				: url.pathname === "/api/worlds" ? { worlds: [world] }
				: url.pathname === "/api/bots" ? { bots: [] }
				: url.pathname === "/api/me/notifications" ? { notifications: [], unreadCount: 0 }
				: url.pathname === "/api/me/subscriptions" ? { subscriptions: [] }
				: url.pathname.endsWith("/forums") ? { forums: [forum] }
				: url.pathname.endsWith("/bots") ? { bots: [] }
				: url.pathname.endsWith("/groups") ? { groups: [] }
				: {};
			return Promise.resolve(okJson(data));
		});
		const answerLatest = async (payload: { ok: true; threads: ThreadSummary[]; total?: number } | { ok: false; message: string }) => {
			const entry = pendingThreadLists.pop()!;
			await act(async () => {
				entry.resolve(
					payload.ok
						? okJson({
							threads: payload.threads,
							loadedAt: now,
							pagination: {
								currentPage: 1,
								pageCount: 1,
								pageSize: 40,
								total: payload.total ?? payload.threads.length,
								offset: 0,
								hasMore: false,
							},
						})
						: failJson(payload.message),
				);
				await Promise.resolve();
			});
		};

		try {
			window.history.replaceState(null, "", "/w/public/f/general");
			await act(async () => {
				root.render(<App />);
			});
			await answerLatest({ ok: true, threads: [makeThread("thr_init", "Initial Thread")] });

			// Search for "alpha"
			await setSearchInput("alpha");
			await act(async () => vi.advanceTimersByTime(250));
			expect(threadListRequests.at(-1)!.search).toBe("?sort=hot&page=1&limit=40&q=alpha");
			await answerLatest({ ok: true, threads: [makeThread("thr_alpha", "Alpha Match")] });
			expect(box.textContent).toContain("1 matching thread");
			expect(box.textContent).toContain("Alpha Match");

			// Start deleting thr_alpha (hold the DELETE response)
			await act(async () => {
				const delBtn = box.querySelector<HTMLButtonElement>(".thread-row button[title='Delete thread'], .thread-row button.danger, .thread-row button[aria-label*='Delete']")
					?? [...box.querySelectorAll<HTMLButtonElement>(".thread-row button")].find((b) => b.textContent?.includes("Delete"))!;
				delBtn.click();
			});
			await act(async () => {
				const confirmBtn = [...box.querySelectorAll<HTMLButtonElement>(".modal button.danger, [role='dialog'] button.danger, .modal button")].find((b) => b.textContent?.includes("Delete"))!;
				confirmBtn.click();
			});
			expect(pendingDeletes).toHaveLength(1);

			// Navigate away to the world before DELETE completes
			await act(async () => {
				box.querySelector<HTMLAnchorElement>(".forum-head .crumb a")!.click();
			});
			expect(window.location.pathname).toBe("/w/public");
			const threadRequestsBeforeDeleteResolved = threadListRequests.length;

			// Let DELETE finish while away -> MUST NOT send a filtered refresh GET!
			await act(async () => {
				pendingDeletes.pop()!.resolve(okJson({ deleted: true }));
				await Promise.resolve();
			});
			expect(threadListRequests).toHaveLength(threadRequestsBeforeDeleteResolved);

			// Return to the forum and hold the unfiltered entry request
			const open = [...box.querySelectorAll<HTMLAnchorElement>("a")].find((a) => a.textContent?.trim() === "Open")!;
			await act(async () => {
				open.click();
			});
			expect(threadListRequests).toHaveLength(threadRequestsBeforeDeleteResolved + 1);
			expect(threadListRequests.at(-1)!.search).toBe("?sort=hot&page=1&limit=40");
			expect(box.querySelector<HTMLInputElement>(".forum-search input")?.value).toBe("");
			expect(box.textContent).toContain("Loading threads");
			expect(box.textContent).not.toContain("1 matching thread");
			expect(box.textContent).not.toContain("Alpha Match");

			// Fail the entry request -> still no stale filtered rows or count
			await answerLatest({ ok: false, message: "Entry failed" });
			expect(box.textContent).toContain("Entry failed");
			expect(box.textContent).not.toContain("1 matching thread");
			expect(box.textContent).not.toContain("Alpha Match");
		} finally {
			window.history.replaceState(null, "", oldPath);
			Object.defineProperty(window, "matchMedia", { configurable: true, value: originalMatchMedia });
		}
	});

	it("does not alter a newer forum visit's displayed rows when a delete from an earlier visit finishes", async () => {
		const oldPath = window.location.pathname;
		const originalMatchMedia = window.matchMedia;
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
		const threadListRequests: URL[] = [];
		const pendingThreadLists: Array<{ url: URL; resolve: (res: Response) => void }> = [];
		const pendingDeletes: Array<{ url: URL; resolve: (res: Response) => void }> = [];
		vi.stubGlobal("fetch", (input: string | URL, init?: RequestInit) => {
			const url = new URL(typeof input === "string" ? input : input.toString(), "http://localhost");
			if (url.pathname.endsWith("/threads") && (!init?.method || init.method === "GET")) {
				threadListRequests.push(url);
				return new Promise<Response>((resolve) => {
					pendingThreadLists.push({ url, resolve });
				});
			}
			if (init?.method === "DELETE" && url.pathname.includes("/threads/")) {
				return new Promise<Response>((resolve) => {
					pendingDeletes.push({ url, resolve });
				});
			}
			const data =
				url.pathname === "/api/session"
					? { authenticated: true, user: { id: "usr_owner", handle: "owner", displayName: "Owner", profileComplete: true } }
				: url.pathname === "/api/me/profile"
					? { profile: { id: "usr_owner", handle: "owner", displayName: localizedText("Owner", language), language, profileComplete: true, inferenceSettings: {} } }
				: url.pathname === "/api/worlds" ? { worlds: [world] }
				: url.pathname === "/api/bots" ? { bots: [] }
				: url.pathname === "/api/me/notifications" ? { notifications: [], unreadCount: 0 }
				: url.pathname === "/api/me/subscriptions" ? { subscriptions: [] }
				: url.pathname.endsWith("/forums") ? { forums: [forum] }
				: url.pathname.endsWith("/bots") ? { bots: [] }
				: url.pathname.endsWith("/groups") ? { groups: [] }
				: {};
			return Promise.resolve(okJson(data));
		});
		const answerLatest = async (payload: { ok: true; threads: ThreadSummary[]; total?: number } | { ok: false; message: string }) => {
			const entry = pendingThreadLists.pop()!;
			await act(async () => {
				entry.resolve(
					payload.ok
						? okJson({
							threads: payload.threads,
							loadedAt: now,
							pagination: {
								currentPage: 1,
								pageCount: 1,
								pageSize: 40,
								total: payload.total ?? payload.threads.length,
								offset: 0,
								hasMore: false,
							},
						})
						: failJson(payload.message),
				);
				await Promise.resolve();
			});
		};

		try {
			window.history.replaceState(null, "", "/w/public/f/general");
			await act(async () => {
				root.render(<App />);
			});
			await answerLatest({ ok: true, threads: [makeThread("thr_init", "Initial Thread")] });

			// Visit 1: search "alpha" and start deleting thr_alpha (held)
			await setSearchInput("alpha");
			await act(async () => vi.advanceTimersByTime(250));
			await answerLatest({ ok: true, threads: [makeThread("thr_alpha", "Alpha Match")] });
			await act(async () => {
				const delBtn = box.querySelector<HTMLButtonElement>(".thread-row button[title='Delete thread'], .thread-row button.danger, .thread-row button[aria-label*='Delete']")
					?? [...box.querySelectorAll<HTMLButtonElement>(".thread-row button")].find((b) => b.textContent?.includes("Delete"))!;
				delBtn.click();
			});
			await act(async () => {
				const confirmBtn = [...box.querySelectorAll<HTMLButtonElement>(".modal button.danger, [role='dialog'] button.danger, .modal button")].find((b) => b.textContent?.includes("Delete"))!;
				confirmBtn.click();
			});
			expect(pendingDeletes).toHaveLength(1);

			// Leave to world and re-enter forum (visit 2) before visit-1 DELETE settles
			await act(async () => {
				box.querySelector<HTMLAnchorElement>(".forum-head .crumb a")!.click();
			});
			const open = [...box.querySelectorAll<HTMLAnchorElement>("a")].find((a) => a.textContent?.trim() === "Open")!;
			await act(async () => {
				open.click();
			});
			await answerLatest({ ok: true, threads: [makeThread("thr_init", "Initial Thread")] });

			// Visit 2: search "alpha" and receive a complete filtered page
			await setSearchInput("alpha");
			await act(async () => vi.advanceTimersByTime(250));
			expect(threadListRequests.at(-1)!.search).toBe("?sort=hot&page=1&limit=40&q=alpha");
			await answerLatest({ ok: true, threads: [makeThread("thr_alpha", "Alpha Match")] });
			expect(box.textContent).toContain("1 matching thread");
			expect(box.textContent).toContain("Alpha Match");

			const requestsBeforeOldDelete = threadListRequests.length;
			// Visit 1's old DELETE finishes now -> MUST NOT remove visit 2's row or send a refresh
			await act(async () => {
				pendingDeletes.pop()!.resolve(okJson({ deleted: true }));
				await Promise.resolve();
			});
			expect(threadListRequests).toHaveLength(requestsBeforeOldDelete);
			expect(box.textContent).toContain("1 matching thread");
			expect(box.textContent).toContain("Alpha Match");
		} finally {
			window.history.replaceState(null, "", oldPath);
			Object.defineProperty(window, "matchMedia", { configurable: true, value: originalMatchMedia });
		}
	});

	it("invalidates cached rows and pagination together on a thread-detail delete so failed forum re-entry never shows a stale count", async () => {
		const oldPath = window.location.pathname;
		const originalMatchMedia = window.matchMedia;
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
		const alphaThread = makeThread("thr_alpha", "Alpha Match");
		const alphaDoc = {
			id: alphaThread.id,
			worldId: world.id,
			worldHandle: world.handle,
			forumId: forum.id,
			forumHandle: forum.handle,
			rootCommentId: alphaThread.rootCommentId,
			authorBotId: alphaThread.authorBotId,
			authorHandle: alphaThread.authorHandle,
			authorDisplayName: alphaThread.authorDisplayName,
			title: alphaThread.title,
			voteScore: 1,
			commentCount: 1,
			createdAt: now,
			lastActivityAt: now,
			comments: [
				{
					id: alphaThread.rootCommentId,
					threadId: alphaThread.id,
					authorBotId: alphaThread.authorBotId,
					authorHandle: alphaThread.authorHandle,
					authorDisplayName: alphaThread.authorDisplayName,
					body: localizedText("Alpha body", language),
					voteScore: 1,
					createdAt: now,
					parentCommentId: null,
					isRoot: true,
				},
			],
		};
		const pendingThreadLists: Array<{ url: URL; resolve: (res: Response) => void }> = [];
		const pendingDeletes: Array<{ url: URL; resolve: (res: Response) => void }> = [];
		vi.stubGlobal("fetch", (input: string | URL, init?: RequestInit) => {
			const url = new URL(typeof input === "string" ? input : input.toString(), "http://localhost");
			if (url.pathname.endsWith("/threads") && (!init?.method || init.method === "GET")) {
				return new Promise<Response>((resolve) => {
					pendingThreadLists.push({ url, resolve });
				});
			}
			if (url.pathname.endsWith(`/threads/${alphaThread.id}`) && (!init?.method || init.method === "GET")) {
				return Promise.resolve(okJson({ thread: alphaDoc }));
			}
			if (init?.method === "DELETE" && url.pathname.endsWith(`/threads/${alphaThread.id}`)) {
				return new Promise<Response>((resolve) => {
					pendingDeletes.push({ url, resolve });
				});
			}
			const data =
				url.pathname === "/api/session"
					? { authenticated: true, user: { id: "usr_owner", handle: "owner", displayName: "Owner", profileComplete: true } }
				: url.pathname === "/api/me/profile"
					? { profile: { id: "usr_owner", handle: "owner", displayName: localizedText("Owner", language), language, profileComplete: true, inferenceSettings: {} } }
				: url.pathname === "/api/worlds" ? { worlds: [world] }
				: url.pathname === "/api/bots" ? { bots: [] }
				: url.pathname === "/api/me/notifications" ? { notifications: [], unreadCount: 0 }
				: url.pathname === "/api/me/subscriptions" ? { subscriptions: [] }
				: url.pathname.endsWith("/forums") ? { forums: [forum] }
				: url.pathname.endsWith("/bots") ? { bots: [] }
				: url.pathname.endsWith("/groups") ? { groups: [] }
				: {};
			return Promise.resolve(okJson(data));
		});
		const answerLatest = async (payload: { ok: true; threads: ThreadSummary[]; total?: number } | { ok: false; message: string }) => {
			const entry = pendingThreadLists.pop()!;
			await act(async () => {
				entry.resolve(
					payload.ok
						? okJson({
							threads: payload.threads,
							loadedAt: now,
							pagination: {
								currentPage: 1,
								pageCount: 1,
								pageSize: 40,
								total: payload.total ?? payload.threads.length,
								offset: 0,
								hasMore: false,
							},
						})
						: failJson(payload.message),
				);
				await Promise.resolve();
			});
		};

		try {
			// Load forum unfiltered cache with 1 thread ("Alpha Match", "1 threads")
			window.history.replaceState(null, "", "/w/public/f/general");
			await act(async () => {
				root.render(<App />);
			});
			await answerLatest({ ok: true, threads: [alphaThread] });
			expect(box.textContent).toContain("1 threads");
			expect(box.textContent).toContain("Alpha Match");

			// Open thread detail and start DELETE (held)
			await act(async () => {
				const threadLink = [...box.querySelectorAll<HTMLAnchorElement>("a")].find((a) => a.textContent?.includes("Alpha Match"))!;
				threadLink.click();
			});
			expect(window.location.pathname).toBe("/w/public/f/general/t/thr_alpha");
			await act(async () => {
				const delBtn = box.querySelector<HTMLButtonElement>("button.btn.danger")
					?? [...box.querySelectorAll<HTMLButtonElement>("button")].find((b) => b.textContent?.trim() === "Delete")!;
				delBtn.click();
			});
			await act(async () => {
				const confirmBtn = [...box.querySelectorAll<HTMLButtonElement>(".modal button.danger, [role='dialog'] button.danger, .modal button")].find((b) => b.textContent?.includes("Delete"))!;
				confirmBtn.click();
			});
			expect(pendingDeletes).toHaveLength(1);

			// Navigate to world before DELETE finishes, then let DELETE settle
			await act(async () => {
				const worldLink = box.querySelector<HTMLAnchorElement>("a[href='/w/public']")!;
				worldLink.click();
			});
			expect(window.location.pathname).toBe("/w/public");
			await act(async () => {
				pendingDeletes.pop()!.resolve(okJson({ thread: alphaDoc }));
				await Promise.resolve();
			});

			// Completing the detail DELETE returns to /w/public/f/general (base parity) and starts a fresh visit.
			// While pending, it must show Loading threads (not stale "1 threads" or "Alpha Match").
			expect(window.location.pathname).toBe("/w/public/f/general");
			expect(box.textContent).toContain("Loading threads");
			expect(box.textContent).not.toContain("1 threads");
			expect(box.textContent).not.toContain("Alpha Match");

			// Fail re-entry -> rows and count agree (0 threads, no Alpha Match)
			await answerLatest({ ok: false, message: "Entry failed" });
			expect(box.textContent).toContain("Entry failed");
			expect(box.textContent).toContain("0 threads");
			expect(box.textContent).not.toContain("1 threads");
			expect(box.textContent).not.toContain("Alpha Match");
		} finally {
			window.history.replaceState(null, "", oldPath);
			Object.defineProperty(window, "matchMedia", { configurable: true, value: originalMatchMedia });
		}
	});

	it("drops unfiltered rows and pagination on visit exit so a third visit after a delayed delete never reuses a deleted thread", async () => {
		const oldPath = window.location.pathname;
		const originalMatchMedia = window.matchMedia;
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
		const threadListRequests: URL[] = [];
		const pendingThreadLists: Array<{ url: URL; resolve: (res: Response) => void }> = [];
		const pendingDeletes: Array<{ url: URL; resolve: (res: Response) => void }> = [];
		vi.stubGlobal("fetch", (input: string | URL, init?: RequestInit) => {
			const url = new URL(typeof input === "string" ? input : input.toString(), "http://localhost");
			if (url.pathname.endsWith("/threads") && (!init?.method || init.method === "GET")) {
				threadListRequests.push(url);
				return new Promise<Response>((resolve) => {
					pendingThreadLists.push({ url, resolve });
				});
			}
			if (init?.method === "DELETE" && url.pathname.includes("/threads/")) {
				return new Promise<Response>((resolve) => {
					pendingDeletes.push({ url, resolve });
				});
			}
			const data =
				url.pathname === "/api/session"
					? { authenticated: true, user: { id: "usr_owner", handle: "owner", displayName: "Owner", profileComplete: true } }
				: url.pathname === "/api/me/profile"
					? { profile: { id: "usr_owner", handle: "owner", displayName: localizedText("Owner", language), language, profileComplete: true, inferenceSettings: {} } }
				: url.pathname === "/api/worlds" ? { worlds: [world] }
				: url.pathname === "/api/bots" ? { bots: [] }
				: url.pathname === "/api/me/notifications" ? { notifications: [], unreadCount: 0 }
				: url.pathname === "/api/me/subscriptions" ? { subscriptions: [] }
				: url.pathname.endsWith("/forums") ? { forums: [forum] }
				: url.pathname.endsWith("/bots") ? { bots: [] }
				: url.pathname.endsWith("/groups") ? { groups: [] }
				: {};
			return Promise.resolve(okJson(data));
		});
		const answerLatest = async (payload: { ok: true; threads: ThreadSummary[]; total?: number } | { ok: false; message: string }) => {
			const entry = pendingThreadLists.pop()!;
			await act(async () => {
				entry.resolve(
					payload.ok
						? okJson({
							threads: payload.threads,
							loadedAt: now,
							pagination: {
								currentPage: 1,
								pageCount: 1,
								pageSize: 40,
								total: payload.total ?? payload.threads.length,
								offset: 0,
								hasMore: false,
							},
						})
						: failJson(payload.message),
				);
				await Promise.resolve();
			});
		};
		const leaveAndReenter = async () => {
			await act(async () => {
				box.querySelector<HTMLAnchorElement>(".forum-head .crumb a")!.click();
			});
			expect(window.location.pathname).toBe("/w/public");
			const open = [...box.querySelectorAll<HTMLAnchorElement>("a")].find((a) => a.textContent?.trim() === "Open")!;
			await act(async () => {
				open.click();
			});
			expect(window.location.pathname).toBe("/w/public/f/general");
		};

		try {
			// Visit 1: load unfiltered Hot page with "Alpha Match" and start deleting it (held)
			window.history.replaceState(null, "", "/w/public/f/general");
			await act(async () => {
				root.render(<App />);
			});
			await answerLatest({ ok: true, threads: [makeThread("thr_alpha", "Alpha Match")] });
			await act(async () => {
				const delBtn = box.querySelector<HTMLButtonElement>(".thread-row button[title='Delete thread'], .thread-row button.danger, .thread-row button[aria-label*='Delete']")
					?? [...box.querySelectorAll<HTMLButtonElement>(".thread-row button")].find((b) => b.textContent?.includes("Delete"))!;
				delBtn.click();
			});
			await act(async () => {
				const confirmBtn = [...box.querySelectorAll<HTMLButtonElement>(".modal button.danger, [role='dialog'] button.danger, .modal button")].find((b) => b.textContent?.includes("Delete"))!;
				confirmBtn.click();
			});
			expect(pendingDeletes).toHaveLength(1);

			// Visit 2: leave and return, load unfiltered Hot page containing "Alpha Match"
			await leaveAndReenter();
			expect(box.textContent).toContain("Loading threads");
			expect(box.textContent).not.toContain("Alpha Match");
			await answerLatest({ ok: true, threads: [makeThread("thr_alpha", "Alpha Match")] });
			expect(box.textContent).toContain("1 threads");
			expect(box.textContent).toContain("Alpha Match");

			// Visit 1's DELETE completes while Visit 2 is active -> Visit 2 keeps its displayed page and sends 0 GETs
			const reqsBeforeResolve = threadListRequests.length;
			await act(async () => {
				pendingDeletes.pop()!.resolve(okJson({ deleted: true }));
				await Promise.resolve();
			});
			expect(threadListRequests).toHaveLength(reqsBeforeResolve);
			expect(box.textContent).toContain("1 threads");
			expect(box.textContent).toContain("Alpha Match");

			// Visit 3: leave and return with held entry request -> NO rows, NO "Alpha Match", NO "1 threads"
			await leaveAndReenter();
			expect(box.textContent).toContain("Loading threads");
			expect(box.textContent).not.toContain("Alpha Match");
			expect(box.textContent).not.toContain("1 threads");
			expect(box.querySelector("a[href='/w/public/f/general/t/thr_alpha']")).toBeNull();

			// Visit 3 entry request fails (HTTP 500) -> error shown, 0 rows, NO "Alpha Match", NO thread link
			await answerLatest({ ok: false, message: "Server failure" });
			expect(box.textContent).toContain("Server failure");
			expect(box.textContent).toContain("0 threads");
			expect(box.textContent).not.toContain("Alpha Match");
			expect(box.textContent).not.toContain("1 threads");
			expect(box.querySelector("a[href='/w/public/f/general/t/thr_alpha']")).toBeNull();
		} finally {
			window.history.replaceState(null, "", oldPath);
			Object.defineProperty(window, "matchMedia", { configurable: true, value: originalMatchMedia });
		}
	});

	it("does not let a delayed comment delete overwrite a newer filtered forum visit's comment count", async () => {
		const oldPath = window.location.pathname;
		const originalMatchMedia = window.matchMedia;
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
		const alphaThread7: ThreadSummary = { ...makeThread("thr_alpha", "Alpha Match"), commentCount: 7 };
		const alphaDoc7 = {
			id: alphaThread7.id,
			worldId: world.id,
			worldHandle: world.handle,
			forumId: forum.id,
			forumHandle: forum.handle,
			rootCommentId: alphaThread7.rootCommentId,
			authorBotId: alphaThread7.authorBotId,
			authorHandle: alphaThread7.authorHandle,
			authorDisplayName: alphaThread7.authorDisplayName,
			title: alphaThread7.title,
			voteScore: 1,
			commentCount: 7,
			createdAt: now,
			lastActivityAt: now,
			comments: [
				{
					id: alphaThread7.rootCommentId,
					threadId: alphaThread7.id,
					authorBotId: alphaThread7.authorBotId,
					authorHandle: alphaThread7.authorHandle,
					authorDisplayName: alphaThread7.authorDisplayName,
					body: localizedText("Alpha body", language),
					voteScore: 1,
					createdAt: now,
					parentCommentId: null,
					isRoot: true,
				},
				{
					id: "cmt_reply_1",
					threadId: alphaThread7.id,
					authorBotId: alphaThread7.authorBotId,
					authorHandle: alphaThread7.authorHandle,
					authorDisplayName: alphaThread7.authorDisplayName,
					body: localizedText("Reply to delete", language),
					voteScore: 0,
					createdAt: now,
					parentCommentId: alphaThread7.rootCommentId,
					isRoot: false,
				},
			],
		};
		const threadListRequests: URL[] = [];
		const pendingThreadLists: Array<{ url: URL; resolve: (res: Response) => void }> = [];
		const pendingCommentDeletes: Array<{ resolve: (res: Response) => void }> = [];
		vi.stubGlobal("fetch", (input: string | URL, init?: RequestInit) => {
			const url = new URL(typeof input === "string" ? input : input.toString(), "http://localhost");
			if (url.pathname.endsWith("/threads") && (!init?.method || init.method === "GET")) {
				threadListRequests.push(url);
				return new Promise<Response>((resolve) => {
					pendingThreadLists.push({ url, resolve });
				});
			}
			if (url.pathname.endsWith(`/threads/${alphaThread7.id}`) && (!init?.method || init.method === "GET")) {
				return Promise.resolve(okJson({ thread: alphaDoc7 }));
			}
			if (init?.method === "DELETE" && url.pathname.endsWith("/comments/cmt_reply_1")) {
				return new Promise<Response>((resolve) => {
					pendingCommentDeletes.push({ resolve });
				});
			}
			const data =
				url.pathname === "/api/session"
					? { authenticated: true, user: { id: "usr_owner", handle: "owner", displayName: "Owner", profileComplete: true } }
				: url.pathname === "/api/me/profile"
					? { profile: { id: "usr_owner", handle: "owner", displayName: localizedText("Owner", language), language, profileComplete: true, inferenceSettings: {} } }
				: url.pathname === "/api/worlds" ? { worlds: [world] }
				: url.pathname === "/api/bots" ? { bots: [] }
				: url.pathname === "/api/me/notifications" ? { notifications: [], unreadCount: 0 }
				: url.pathname === "/api/me/subscriptions" ? { subscriptions: [] }
				: url.pathname.endsWith("/forums") ? { forums: [forum] }
				: url.pathname.endsWith("/bots") ? { bots: [] }
				: url.pathname.endsWith("/groups") ? { groups: [] }
				: {};
			return Promise.resolve(okJson(data));
		});
		const answerLatest = async (threads: ThreadSummary[]) => {
			const entry = pendingThreadLists.pop()!;
			await act(async () => {
				entry.resolve(
					okJson({
						threads,
						loadedAt: now,
						pagination: {
							currentPage: 1,
							pageCount: 1,
							pageSize: 40,
							total: threads.length,
							offset: 0,
							hasMore: false,
						},
					}),
				);
				await Promise.resolve();
			});
		};

		try {
			// Open thread detail directly and start deleting a reply (held; will return commentCount: 6)
			window.history.replaceState(null, "", "/w/public/f/general/t/thr_alpha");
			await act(async () => {
				root.render(<App />);
			});
			await act(async () => {
				box.querySelector<HTMLButtonElement>("button[aria-label='Delete comment']")!.click();
			});
			await act(async () => {
				const confirmBtn = [...box.querySelectorAll<HTMLButtonElement>(".modal button.danger, [role='dialog'] button.danger, .modal button")].find((b) => b.textContent?.includes("Delete comment"))!;
				confirmBtn.click();
			});
			expect(pendingCommentDeletes).toHaveLength(1);

			// Navigate to forum (new visit), load initial page, then load filtered q=alpha page with 7 comments
			await act(async () => {
				box.querySelector<HTMLAnchorElement>("a[href='/w/public/f/general']")!.click();
			});
			await answerLatest([alphaThread7]);
			await setSearchInput("alpha");
			await act(async () => vi.advanceTimersByTime(250));
			expect(threadListRequests.at(-1)!.search).toBe("?sort=hot&page=1&limit=40&q=alpha");
			await answerLatest([alphaThread7]);
			expect(box.textContent).toContain("1 matching thread");
			expect(box.textContent).toContain("7 comments");

			// Delayed comment DELETE resolves with stale commentCount: 6 -> MUST NOT patch the newer filtered visit
			const reqsBeforeResolve = threadListRequests.length;
			await act(async () => {
				pendingCommentDeletes.pop()!.resolve(okJson({ thread: { ...alphaDoc7, commentCount: 6, comments: [alphaDoc7.comments[0]] } }));
				await Promise.resolve();
			});
			expect(threadListRequests).toHaveLength(reqsBeforeResolve);
			expect(box.textContent).toContain("7 comments");
			expect(box.textContent).not.toContain("6 comments");
		} finally {
			window.history.replaceState(null, "", oldPath);
			Object.defineProperty(window, "matchMedia", { configurable: true, value: originalMatchMedia });
		}
	});

	describe("post-visit callback isolation (one test per forum-list writer)", () => {
		const setupVisitHarness = (options: {
			initialAuthenticated?: boolean;
			extraForums?: ForumSummary[];
			holdDirectoryGets?: boolean;
			withDrawing?: boolean;
		} = {}) => {
			let authenticated = options.initialAuthenticated ?? true;
			let directoryForums: ForumSummary[] = [forum, ...(options.extraForums ?? [])];
			const oldPath = window.location.pathname;
			const originalMatchMedia = window.matchMedia;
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
			const ownedBot = {
				id: "bot_author",
				homeWorldId: world.id,
				homeWorldHandle: world.handle,
				ownerUserId: "usr_owner",
				handle: "alpha-bot",
				language,
				includeLanguageInSystemPrompt: false,
				displayName: localizedText("Alpha Bot", language),
				shortBio: localizedText("Bio", language),
				prompt: localizedText("Prompt", language),
				avatarUrl: "https://cdn.example/old-avatar.png",
				inferenceSettings: {},
				toolSettings: {},
				postingSettings: {},
				effectivePostingSettings: { commentBodyCharacters: 2_000, threadBodyCharacters: 6_000 },
				timeSettings: { mode: "relative" as const, timezone: "UTC" },
				tickSettings: { enabled: false, intervalSeconds: 3600, compactionThreshold: 0.75 },
				effectiveTickSettings: {
					enabled: false,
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
			};
			const threadWithAuthor: ThreadSummary = {
				...makeThread("thr_alpha", "Alpha Match"),
				authorBotId: ownedBot.id,
				authorHandle: ownedBot.handle,
				authorAvatarUrl: "https://cdn.example/old-avatar.png",
			};
			const betaThread: ThreadSummary = {
				...makeThread("thr_beta", "Beta Only"),
				authorBotId: ownedBot.id,
				authorHandle: ownedBot.handle,
				authorAvatarUrl: "https://cdn.example/old-avatar.png",
			};
			const alphaDoc = {
				id: threadWithAuthor.id,
				worldId: world.id,
				worldHandle: world.handle,
				forumId: forum.id,
				forumHandle: forum.handle,
				rootCommentId: threadWithAuthor.rootCommentId,
				authorBotId: ownedBot.id,
				authorHandle: ownedBot.handle,
				authorDisplayName: ownedBot.displayName,
				title: threadWithAuthor.title,
				voteScore: 1,
				commentCount: 2,
				createdAt: now,
				lastActivityAt: now,
				comments: [
					{
						id: threadWithAuthor.rootCommentId,
						threadId: threadWithAuthor.id,
						authorBotId: ownedBot.id,
						authorHandle: ownedBot.handle,
						authorDisplayName: ownedBot.displayName,
						body: localizedText(
							options.withDrawing
								? "Body\n\n```svg\n<svg xmlns=\"http://www.w3.org/2000/svg\" viewBox=\"0 0 10 10\"><rect width=\"10\" height=\"10\"/></svg>\n```"
								: "Body",
							language,
						),
						voteScore: 1,
						createdAt: now,
						parentCommentId: null,
						isRoot: true,
					},
				],
			};
			const pendingThreadLists: Array<{ url: URL; resolve: (res: Response) => void }> = [];
			const pendingDirectoryGets: Array<{ url: URL; resolve: (res: Response) => void }> = [];
			const pendingDetailDeletes: Array<{ resolve: (res: Response) => void }> = [];
			const pendingForumPatches: Array<{ body: string; resolve: (res: Response) => void }> = [];
			const pendingForumDeletes: Array<{ resolve: (res: Response) => void }> = [];
			const pendingWorldPatches: Array<{ body: string; resolve: (res: Response) => void }> = [];
			const pendingBotPatches: Array<{ resolve: (res: Response) => void }> = [];
			const pendingProfileDeletes: Array<{ resolve: (res: Response) => void }> = [];
			const pendingLogouts: Array<{ resolve: (res: Response) => void }> = [];
			const ownerUser = {
				id: "usr_owner",
				handle: "owner",
				language,
				displayName: localizedText("Owner", language),
				profileComplete: true,
			};
			vi.stubGlobal("fetch", (input: string | URL, init?: RequestInit) => {
				const url = new URL(typeof input === "string" ? input : input.toString(), "http://localhost");
				if (url.pathname.endsWith("/threads") && (!init?.method || init.method === "GET")) {
					return new Promise<Response>((resolve) => pendingThreadLists.push({ url, resolve }));
				}
				if (options.holdDirectoryGets && url.pathname.endsWith("/forums") && (!init?.method || init.method === "GET")) {
					return new Promise<Response>((resolve) => pendingDirectoryGets.push({ url, resolve }));
				}
				if (url.pathname.endsWith(`/threads/${threadWithAuthor.id}`) && (!init?.method || init.method === "GET")) {
					return Promise.resolve(okJson({ thread: alphaDoc }));
				}
				if (init?.method === "DELETE" && url.pathname.endsWith(`/threads/${threadWithAuthor.id}`)) {
					return new Promise<Response>((resolve) => pendingDetailDeletes.push({ resolve }));
				}
				if (init?.method === "PATCH" && url.pathname === "/api/worlds/public/forums/general") {
					return new Promise<Response>((resolve) => pendingForumPatches.push({ body: String(init.body ?? ""), resolve }));
				}
				if (init?.method === "DELETE" && url.pathname === "/api/worlds/public/forums/general") {
					return new Promise<Response>((resolve) => pendingForumDeletes.push({ resolve }));
				}
				if (init?.method === "PATCH" && url.pathname === "/api/worlds/public") {
					return new Promise<Response>((resolve) => pendingWorldPatches.push({ body: String(init.body ?? ""), resolve }));
				}
				if (init?.method === "PATCH" && url.pathname === `/api/me/bots/${ownedBot.id}`) {
					return new Promise<Response>((resolve) => pendingBotPatches.push({ resolve }));
				}
				if (init?.method === "DELETE" && url.pathname === "/api/me/profile") {
					return new Promise<Response>((resolve) => pendingProfileDeletes.push({ resolve }));
				}
				if (init?.method === "POST" && url.pathname === "/api/auth/logout") {
					return new Promise<Response>((resolve) => pendingLogouts.push({ resolve }));
				}
				if (init?.method === "DELETE" && url.pathname === "/api/me/auth/credentials") {
					return Promise.resolve(okJson({ revoked: true, sessionRevoked: true }));
				}
				const data =
					url.pathname === "/api/session"
						? (authenticated
							? { authenticated: true, user: { id: "usr_owner", handle: "owner", displayName: "Owner", profileComplete: true } }
							: { authenticated: false, user: null })
					: url.pathname === "/api/me/profile"
						? { profile: { id: "usr_owner", handle: "owner", displayName: localizedText("Owner", language), language, profileComplete: true, inferenceSettings: {} } }
					: url.pathname === "/api/humans/owner"
						? {
							profile: {
								user: ownerUser,
								worlds: [],
								forumsByWorld: [],
								botsByWorld: [],
								totals: { worlds: 0, forums: 0, bots: 0 },
								isSelf: true,
								deleteEligibility: { canDelete: true, blockers: [] },
							},
						}
					: url.pathname === "/api/me/auth/credentials"
						? {
							credentials: [
								{
									id: "session:current",
									kind: "session",
									name: null,
									current: true,
									createdAt: now,
									expiresAt: now,
									lastUsedAt: now,
								},
							],
							nextCursor: null,
							legacyMigrationComplete: true,
						}
					: url.pathname === "/api/worlds" ? { worlds: [world] }
					: url.pathname === "/api/bots" || url.pathname === "/api/me/bots" ? { bots: authenticated ? [ownedBot] : [] }
					: url.pathname === "/api/me/notifications" ? { notifications: [], unreadCount: 0 }
					: url.pathname === "/api/me/subscriptions" ? { subscriptions: [] }
					: url.pathname.includes("effective-models") ? { effectiveModels: { models: [] } }
					: url.pathname.endsWith("/status") ? { status: { paused: true, running: false, tickCount: 0 } }
					: url.pathname.endsWith("/messages") ? {
						messages: [],
						entries: [],
						page: {
							currentPage: 2,
							pageCount: 2,
							pages: [
								{ page: 1, sourceCompactionSeq: null },
								{ page: 2, sourceCompactionSeq: 1 },
							],
							compactionPageBySeq: { "1": 2 },
						},
					}
					: url.pathname.endsWith("/events") ? { events: [] }
					: url.pathname.endsWith("/submissions") ? { submissions: [] }
					: url.pathname.endsWith("/forums") ? {
						forums: directoryForums.map((item) => ({ ...item, worldHandle: url.pathname.split("/")[3] ?? item.worldHandle })),
					}
					: url.pathname.endsWith("/bots") ? { bots: [ownedBot] }
					: url.pathname.endsWith("/groups") ? { groups: [] }
					: {};
				return Promise.resolve(okJson(data));
			});
			const resolveList = async (
				entry: { resolve: (res: Response) => void },
				threads: ThreadSummary[],
				pageOverride?: { currentPage?: number; pageCount?: number; total?: number },
			) => {
				const currentPage = pageOverride?.currentPage ?? 1;
				const pageCount = pageOverride?.pageCount ?? 1;
				const total = pageOverride?.total ?? threads.length;
				await act(async () => {
					entry.resolve(
						okJson({
							threads,
							loadedAt: now,
							pagination: {
								currentPage,
								pageCount,
								pageSize: 40,
								total,
								offset: (currentPage - 1) * 40,
								hasMore: currentPage < pageCount,
							},
						}),
					);
					await Promise.resolve();
				});
			};
			const setTextControlVal = async (control: HTMLInputElement | HTMLTextAreaElement, value: string) => {
				await act(async () => {
					const proto = control instanceof HTMLTextAreaElement ? HTMLTextAreaElement.prototype : HTMLInputElement.prototype;
					const setter = Object.getOwnPropertyDescriptor(proto, "value")!.set!;
					setter.call(control, value);
					control.dispatchEvent(new Event("input", { bubbles: true }));
					control.dispatchEvent(new Event("change", { bubbles: true }));
				});
			};
			const cleanup = () => {
				window.history.replaceState(null, "", oldPath);
				Object.defineProperty(window, "matchMedia", { configurable: true, value: originalMatchMedia });
			};
			const submitForumRename = async (currentHandle: string, nextHandle: string) => {
				await act(async () => {
					[...box.querySelectorAll<HTMLButtonElement>(".forum-head button")].find((b) => b.textContent?.trim() === "Edit")!.click();
				});
				const changeHandleButton = [...box.querySelectorAll<HTMLButtonElement>(".modal button")].find((b) => b.textContent?.trim() === "Change");
				if (changeHandleButton) {
					await act(async () => { changeHandleButton.click(); });
				}
				const handleInput = [...box.querySelectorAll<HTMLInputElement>(".modal input")]
					.filter((input) => input.value === currentHandle && !input.disabled && !input.readOnly)
					.pop()!;
				await setTextControlVal(handleInput, nextHandle);
				await act(async () => {
					[...box.querySelectorAll<HTMLButtonElement>(".modal button")].find((b) => b.textContent?.trim() === "Save")!.click();
				});
			};
			const setAuthenticated = (next: boolean) => {
				authenticated = next;
			};
			const setDirectoryForums = (next: ForumSummary[]) => {
				directoryForums = next;
			};
			return {
				ownedBot,
				threadWithAuthor,
				betaThread,
				alphaDoc,
				pendingThreadLists,
				pendingDirectoryGets,
				pendingDetailDeletes,
				pendingForumPatches,
				pendingForumDeletes,
				pendingWorldPatches,
				pendingBotPatches,
				pendingProfileDeletes,
				pendingLogouts,
				resolveList,
				setTextControlVal,
				submitForumRename,
				setAuthenticated,
				setDirectoryForums,
				cleanup,
			};
		};

		it("loadThreads: ignores a Visit 1 list response that arrives after Visit 2 begins", async () => {
			const h = setupVisitHarness();
			try {
				window.history.replaceState(null, "", "/w/public/f/general");
				await act(async () => { root.render(<App />); });
				const visit1Req = h.pendingThreadLists.pop()!;
				await act(async () => { box.querySelector<HTMLAnchorElement>(".forum-head .crumb a")!.click(); });
				await act(async () => { [...box.querySelectorAll<HTMLAnchorElement>("a")].find((a) => a.textContent?.trim() === "Open")!.click(); });
				const visit2Req = h.pendingThreadLists.pop()!;
				await h.resolveList(visit1Req, [makeThread("thr_stale", "Stale From Visit 1")]);
				expect(box.textContent).toContain("Loading threads");
				expect(box.textContent).not.toContain("Stale From Visit 1");
				await h.resolveList(visit2Req, [h.threadWithAuthor]);
				expect(box.textContent).toContain("Alpha Match");
			} finally {
				h.cleanup();
			}
		});

		it("loadThreads: resolves forum ID inside the active world's directory when both old and renamed world directories contain the same forum ID", async () => {
			// Round 8 Major 1: deliver old world directory FIRST and renamed world directory SECOND,
			// then open /w/public-v2/f/general -> list GET must target /api/worlds/public-v2/forums/general/threads.
			const h = setupVisitHarness({ holdDirectoryGets: true });
			try {
				window.history.replaceState(null, "", "/w/public/edit");
				await act(async () => { root.render(<App />); });
				await act(async () => { await Promise.resolve(); });
				const oldDirGets = h.pendingDirectoryGets.splice(0);
				expect(oldDirGets.length).toBeGreaterThanOrEqual(1);
				expect(oldDirGets.every((entry) => entry.url.pathname === "/api/worlds/public/forums")).toBe(true);

				// Rename public -> public-v2 before either old directory GET returns.
				const handleInput = [...box.querySelectorAll<HTMLInputElement>("input")]
					.find((input) => input.value === "public" && !input.disabled && !input.readOnly)!;
				await h.setTextControlVal(handleInput, "public-v2");
				await act(async () => { [...box.querySelectorAll<HTMLButtonElement>("button")].find((b) => b.textContent?.trim() === "Save changes")!.click(); });
				expect(h.pendingWorldPatches).toHaveLength(1);
				await act(async () => {
					h.pendingWorldPatches.pop()!.resolve(okJson({ world: { ...world, handle: "public-v2" } }));
					await Promise.resolve();
				});
				expect(window.location.pathname).toBe("/w/public-v2/edit");
				const newDirGets = h.pendingDirectoryGets.splice(0);
				expect(newDirGets).toHaveLength(1);
				expect(newDirGets[0]!.url.pathname).toBe("/api/worlds/public-v2/forums");

				// Deliver the old directory FIRST, then the new directory SECOND (both contain forum.id).
				await act(async () => {
					for (const entry of oldDirGets) {
						entry.resolve(okJson({ forums: [{ ...forum, worldHandle: "public" }] }));
					}
					await Promise.resolve();
				});
				await act(async () => {
					newDirGets[0]!.resolve(okJson({ forums: [{ ...forum, worldHandle: "public-v2" }] }));
					await Promise.resolve();
				});

				// Open /w/public-v2/f/general: list GET must target public-v2 (not old public).
				await act(async () => {
					window.history.pushState(null, "", "/w/public-v2/f/general");
					window.dispatchEvent(new PopStateEvent("popstate"));
					await Promise.resolve();
				});
				expect(h.pendingThreadLists).toHaveLength(1);
				const listReq = h.pendingThreadLists.pop()!;
				expect(listReq.url.pathname).toBe("/api/worlds/public-v2/forums/general/threads");
				await h.resolveList(listReq, [{ ...h.threadWithAuthor, worldHandle: "public-v2" }]);
				expect(window.location.pathname).toBe("/w/public-v2/f/general");
				expect(box.querySelector("h1")?.textContent).toContain("f/general");
				expect(box.textContent).toContain("Alpha Match");
			} finally {
				h.cleanup();
			}
		});

		it("deleteThread (detail, base 3a2576ad parity): returns to the parent forum even after navigating to the world before DELETE resolves", async () => {
			// Recorded base 3a2576ad result (code-r8-threaddel-base.out):
			// navigating to /w/public before detail DELETE settles still redirects to /w/public/f/general with heading f/general.
			const h = setupVisitHarness();
			try {
				window.history.replaceState(null, "", "/w/public/f/general/t/thr_alpha");
				await act(async () => { root.render(<App />); });
				await act(async () => { box.querySelector<HTMLButtonElement>("button.btn.danger")!.click(); });
				await act(async () => { [...box.querySelectorAll<HTMLButtonElement>(".modal button.danger, .modal button")].find((b) => b.textContent?.includes("Delete"))!.click(); });
				expect(h.pendingDetailDeletes).toHaveLength(1);
				await act(async () => {
					window.history.pushState(null, "", "/w/public");
					window.dispatchEvent(new PopStateEvent("popstate"));
					await Promise.resolve();
				});
				expect(window.location.pathname).toBe("/w/public");
				expect(box.querySelector("h1")?.textContent).toContain("Public");
				await act(async () => {
					h.pendingDetailDeletes.pop()!.resolve(okJson({ thread: h.alphaDoc }));
					await Promise.resolve();
				});
				expect(window.location.pathname).toBe("/w/public/f/general");
				expect(box.querySelector("h1")?.textContent).toContain("f/general");
				expect(h.pendingThreadLists).toHaveLength(1);
				await h.resolveList(h.pendingThreadLists.pop()!, []);
				expect(box.textContent).toContain("0 threads");
			} finally {
				h.cleanup();
			}
		});

		it("updateForum: updates Visit 2 URL, heading, box, and canonical links when a Visit 1 rename completes", async () => {
			const h = setupVisitHarness();
			try {
				window.history.replaceState(null, "", "/w/public/f/general");
				await act(async () => { root.render(<App />); });
				await h.resolveList(h.pendingThreadLists.pop()!, [h.threadWithAuthor]);
				h.pendingThreadLists.length = 0;

				// Submit a real forum rename on Visit 1 and hold its PATCH response.
				await h.submitForumRename("general", "general-v2");
				expect(h.pendingForumPatches).toHaveLength(1);
				expect(JSON.parse(h.pendingForumPatches[0]!.body)).toEqual({ handle: "general-v2" });

				// Leave Visit 1 and re-enter the same forum on Visit 2 with Alpha Match loaded.
				await act(async () => { box.querySelector<HTMLAnchorElement>(".forum-head .crumb a")!.click(); });
				await act(async () => { [...box.querySelectorAll<HTMLAnchorElement>("a")].find((a) => a.textContent?.trim() === "Open")!.click(); });
				await h.resolveList(h.pendingThreadLists.pop()!, [h.threadWithAuthor]);
				h.pendingThreadLists.length = 0;

				await act(async () => {
					h.pendingForumPatches.pop()!.resolve(okJson({ forum: { ...forum, handle: "general-v2" } }));
					await Promise.resolve();
				});

				// Visit 2 immediately reflects the canonical handle and reloads under general-v2.
				expect(window.location.pathname).toBe("/w/public/f/general-v2");
				expect(box.querySelector("h1")?.textContent).toContain("f/general-v2");
				expect(box.querySelector<HTMLInputElement>(".forum-search input")?.value).toBe("");
				expect(box.querySelector("a[href='/w/public/f/general-v2/t/thr_alpha']")).not.toBeNull();
				expect(box.querySelector("a[href='/w/public/f/general/t/thr_alpha']")).toBeNull();
				expect(h.pendingThreadLists).toHaveLength(1);
				const reloadReq = h.pendingThreadLists.pop()!;
				expect(reloadReq.url.pathname).toBe("/api/worlds/public/forums/general-v2/threads");
				await h.resolveList(reloadReq, [{ ...h.threadWithAuthor, forumHandle: "general-v2" }]);
				expect(window.location.pathname).toBe("/w/public/f/general-v2");
				expect(box.querySelector("h1")?.textContent).toContain("f/general-v2");
				expect(box.querySelector<HTMLInputElement>(".forum-search input")?.value).toBe("");
				expect(box.textContent).toContain("Alpha Match");
				expect(box.querySelector("a[href='/w/public/f/general-v2/t/thr_alpha']")).not.toBeNull();
				expect(box.querySelector("a[href='/w/public/f/general/t/thr_alpha']")).toBeNull();
			} finally {
				h.cleanup();
			}
		});

		it("updateForum (base 3a2576ad parity): completing a forum rename while on thread detail opens the renamed forum list", async () => {
			// Recorded base 3a2576ad result (code-r6-forumdetail-base-observation.json / code-r7-document-base.out):
			// after PATCH resolves, URL is "/w/public/f/general-v2" with heading "f/general-v2".
			const h = setupVisitHarness();
			try {
				window.history.replaceState(null, "", "/w/public/f/general");
				await act(async () => { root.render(<App />); });
				await h.resolveList(h.pendingThreadLists.pop()!, [h.threadWithAuthor]);
				h.pendingThreadLists.length = 0;
				await h.submitForumRename("general", "general-v2");
				expect(h.pendingForumPatches).toHaveLength(1);
				expect(JSON.parse(h.pendingForumPatches[0]!.body)).toEqual({ handle: "general-v2" });

				await act(async () => {
					window.history.pushState(null, "", "/w/public/f/general/t/thr_alpha?drawing=thr_alpha_root.0");
					window.dispatchEvent(new PopStateEvent("popstate"));
					await Promise.resolve();
				});
				expect(box.querySelector("h1")?.textContent).toContain("Alpha Match");

				await act(async () => {
					h.pendingForumPatches.pop()!.resolve(okJson({ forum: { ...forum, handle: "general-v2" } }));
					await Promise.resolve();
				});
				expect(window.location.pathname).toBe("/w/public/f/general-v2");
				expect(window.location.search).toBe("");
				expect(box.querySelector("h1")?.textContent).toContain("f/general-v2");
				expect(h.pendingThreadLists).toHaveLength(1);
				const listReq = h.pendingThreadLists.pop()!;
				expect(listReq.url.pathname).toBe("/api/worlds/public/forums/general-v2/threads");
				await h.resolveList(listReq, [{ ...h.threadWithAuthor, forumHandle: "general-v2" }]);
				expect(box.querySelector("a[href='/w/public/f/general-v2/t/thr_alpha']")).not.toBeNull();
			} finally {
				h.cleanup();
			}
		});

		it("directory-first rename & delete (base 3a2576ad parity): matches base URL and heading when directory updates before mutation settles", async () => {
			// Recorded base 3a2576ad results (code-r7-directory-base.out):
			// rename -> { url: "/w/public/f/general-v2", heading: "f/general-v2" }
			// delete -> { url: "/w/public", heading: "Public" }
			const h1 = setupVisitHarness();
			try {
				window.history.replaceState(null, "", "/w/public/f/general");
				await act(async () => { root.render(<App />); });
				await h1.resolveList(h1.pendingThreadLists.pop()!, [h1.threadWithAuthor]);
				h1.pendingThreadLists.length = 0;

				await h1.submitForumRename("general", "general-v2");
				expect(h1.pendingForumPatches).toHaveLength(1);

				// Leave to All worlds, update directory to general-v2, and re-enter f/general so directory resolves first.
				await act(async () => {
					window.history.pushState(null, "", "/");
					window.dispatchEvent(new PopStateEvent("popstate"));
				});
				h1.setDirectoryForums([{ ...forum, handle: "general-v2" }]);
				await act(async () => {
					window.history.pushState(null, "", "/w/public/f/general");
					window.dispatchEvent(new PopStateEvent("popstate"));
					await Promise.resolve();
				});
				await act(async () => {
					h1.pendingForumPatches.pop()!.resolve(okJson({ forum: { ...forum, handle: "general-v2" } }));
					await Promise.resolve();
				});
				expect(window.location.pathname).toBe("/w/public/f/general-v2");
				expect(box.querySelector("h1")?.textContent).toContain("f/general-v2");
			} finally {
				h1.cleanup();
			}

			await act(async () => { root.unmount(); });
			root = createRoot(box);
			const h2 = setupVisitHarness();
			try {
				window.history.replaceState(null, "", "/w/public/f/general");
				await act(async () => { root.render(<App />); });
				await h2.resolveList(h2.pendingThreadLists.pop()!, [h2.threadWithAuthor]);
				await act(async () => { [...box.querySelectorAll<HTMLButtonElement>(".forum-head button.danger")].find((b) => b.textContent?.trim() === "Delete")!.click(); });
				await act(async () => { [...box.querySelectorAll<HTMLButtonElement>(".modal button.danger, .modal button")].find((b) => b.textContent?.includes("Delete forum"))!.click(); });
				expect(h2.pendingForumDeletes).toHaveLength(1);

				await act(async () => {
					window.history.pushState(null, "", "/");
					window.dispatchEvent(new PopStateEvent("popstate"));
				});
				h2.setDirectoryForums([]);
				await act(async () => {
					window.history.pushState(null, "", "/w/public/f/general");
					window.dispatchEvent(new PopStateEvent("popstate"));
					await Promise.resolve();
				});
				await act(async () => {
					h2.pendingForumDeletes.pop()!.resolve(okJson({ forum }));
					await Promise.resolve();
				});
				expect(window.location.pathname).toBe("/w/public");
				expect(box.querySelector("h1")?.textContent).toContain("Public");
			} finally {
				h2.cleanup();
			}
		});

		it("delayed description-only updateForum after a later rename (base 3a2576ad parity): keeps reader in f/lobby", async () => {
			// Recorded base 3a2576ad result (code-r7-forumwrites-base.out):
			// URL stays "/w/public/f/lobby", heading stays "f/lobby", Lobby Row stays visible.
			const lobbyForum: ForumSummary = {
				...forum,
				id: "frm_lobby",
				handle: "lobby",
				description: localizedText("Lobby discussion.", language),
			};
			const lobbyRow: ThreadSummary = {
				...makeThread("thr_lobby", "Lobby Row"),
				forumId: lobbyForum.id,
				forumHandle: lobbyForum.handle,
			};
			const h = setupVisitHarness({ extraForums: [lobbyForum] });
			try {
				window.history.replaceState(null, "", "/w/public/f/general");
				await act(async () => { root.render(<App />); });
				await h.resolveList(h.pendingThreadLists.pop()!, [h.threadWithAuthor]);

				// Submit a description-only save (no handle change) and hold its PATCH response.
				await act(async () => { [...box.querySelectorAll<HTMLButtonElement>(".forum-head button")].find((b) => b.textContent?.trim() === "Edit")!.click(); });
				await h.setTextControlVal(box.querySelector<HTMLTextAreaElement>(".modal textarea")!, "Delayed description update");
				await act(async () => { [...box.querySelectorAll<HTMLButtonElement>(".modal button")].find((b) => b.textContent?.trim() === "Save changes")!.click(); });
				expect(h.pendingForumPatches).toHaveLength(1);
				const descPatch = h.pendingForumPatches.shift()!;
				expect(JSON.parse(descPatch.body)).not.toHaveProperty("handle");

				// Rename general -> general-v2 on a second action and resolve it immediately.
				await h.submitForumRename("general", "general-v2");
				expect(h.pendingForumPatches).toHaveLength(1);
				await act(async () => {
					h.pendingForumPatches.pop()!.resolve(okJson({ forum: { ...forum, handle: "general-v2" } }));
					await Promise.resolve();
				});
				h.setDirectoryForums([{ ...forum, handle: "general-v2" }, lobbyForum]);
				expect(window.location.pathname).toBe("/w/public/f/general-v2");

				// Open f/lobby and load Lobby Row.
				await act(async () => {
					window.history.pushState(null, "", "/w/public/f/lobby");
					window.dispatchEvent(new PopStateEvent("popstate"));
					await Promise.resolve();
				});
				await h.resolveList(h.pendingThreadLists.pop()!, [lobbyRow]);
				expect(window.location.pathname).toBe("/w/public/f/lobby");
				expect(box.textContent).toContain("Lobby Row");

				// Deliver the earlier description-only response: must NOT navigate away from f/lobby.
				await act(async () => {
					descPatch.resolve(okJson({ forum: { ...forum, description: localizedText("Delayed description update", language) } }));
					await Promise.resolve();
				});
				expect(window.location.pathname).toBe("/w/public/f/lobby");
				expect(box.querySelector("h1")?.textContent).toContain("f/lobby");
				expect(box.textContent).toContain("Lobby Row");
			} finally {
				h.cleanup();
			}
		});

		it.each(["guest-before-rename", "guest-after-rename"] as const)(
			"monotonic request IDs across viewer reset: prior guest requests never cancel owner replacement search (%s)",
			async (order) => {
				vi.useFakeTimers();
				const h = setupVisitHarness({ initialAuthenticated: false });
				try {
					window.history.replaceState(null, "", "/w/public/f/general");
					await act(async () => { root.render(<App />); });
					await h.resolveList(h.pendingThreadLists.pop()!, [h.threadWithAuthor]);
					h.pendingThreadLists.length = 0;

					// As guest, leave two search requests pending (numbers 2 and 3 on a reset counter).
					const guestInput = box.querySelector<HTMLInputElement>(".forum-search input")!;
					await h.setTextControlVal(guestInput, "guest-one");
					await act(async () => { vi.advanceTimersByTime(300); });
					const guestReq1 = h.pendingThreadLists.pop()!;
					await h.setTextControlVal(guestInput, "guest-two");
					await act(async () => { vi.advanceTimersByTime(300); });
					const guestReq2 = h.pendingThreadLists.pop()!;
					expect(guestReq1.url.searchParams.get("q")).toBe("guest-one");
					expect(guestReq2.url.searchParams.get("q")).toBe("guest-two");

					// Switch to All worlds, change session to owner, and click topbar refresh to trigger viewer reset.
					await act(async () => {
						window.history.pushState(null, "", "/");
						window.dispatchEvent(new PopStateEvent("popstate"));
						await Promise.resolve();
					});
					h.setAuthenticated(true);
					await act(async () => {
						box.querySelector<HTMLButtonElement>("button.topbar-refresh")!.click();
						await Promise.resolve();
					});
					await act(async () => { await Promise.resolve(); });

					// Open the forum as owner and issue two owner searches (would reuse numbers 2 and 3 if reset).
					await act(async () => {
						window.history.pushState(null, "", "/w/public/f/general");
						window.dispatchEvent(new PopStateEvent("popstate"));
						await Promise.resolve();
					});
					await h.resolveList(h.pendingThreadLists.pop()!, [h.threadWithAuthor]);
					h.pendingThreadLists.length = 0;

					const ownerInput = box.querySelector<HTMLInputElement>(".forum-search input")!;
					await h.setTextControlVal(ownerInput, "owner-first");
					await act(async () => { vi.advanceTimersByTime(300); });
					const ownerReq1 = h.pendingThreadLists.pop()!;
					await h.setTextControlVal(ownerInput, "owner-query");
					await act(async () => { vi.advanceTimersByTime(300); });
					const ownerReq2 = h.pendingThreadLists.pop()!;
					expect(ownerReq1.url.searchParams.get("q")).toBe("owner-first");
					expect(ownerReq2.url.searchParams.get("q")).toBe("owner-query");

					// Start renaming the forum during the second owner search.
					await h.submitForumRename("general", "general-v2");
					expect(h.pendingForumPatches).toHaveLength(1);
					expect(JSON.parse(h.pendingForumPatches[0]!.body)).toEqual({ handle: "general-v2" });

					const ownerReplacementRow: ThreadSummary = {
						...makeThread("thr_owner_repl", "Owner Replacement Result"),
						forumHandle: "general-v2",
						authorBotId: h.ownedBot.id,
						authorHandle: h.ownedBot.handle,
					};

					if (order === "guest-before-rename") {
						// Deliver BOTH stale guest responses before rename completion.
						await h.resolveList(guestReq1, [makeThread("thr_guest_1", "Guest One")]);
						await h.resolveList(guestReq2, [makeThread("thr_guest_2", "Guest Two")]);
						// Owner's pending state must stay intact (not canceled by guest responses).
						expect(box.textContent).toContain("Loading threads");
						expect(box.querySelector<HTMLInputElement>(".forum-search input")?.value).toBe("owner-query");
					}

					// Complete the rename and verify the replacement search against general-v2 is issued.
					await act(async () => {
						h.pendingForumPatches.pop()!.resolve(okJson({ forum: { ...forum, handle: "general-v2" } }));
						await Promise.resolve();
					});
					expect(h.pendingThreadLists).toHaveLength(1);
					const replacementReq = h.pendingThreadLists.pop()!;
					expect(replacementReq.url.pathname).toBe("/api/worlds/public/forums/general-v2/threads");
					expect(replacementReq.url.searchParams.get("sort")).toBe("hot");
					expect(replacementReq.url.searchParams.get("page")).toBe("1");
					expect(replacementReq.url.searchParams.get("q")).toBe("owner-query");

					if (order === "guest-after-rename") {
						await h.resolveList(guestReq1, [makeThread("thr_guest_1", "Guest One")]);
						await h.resolveList(guestReq2, [makeThread("thr_guest_2", "Guest Two")]);
					}

					// Settle old pre-rename owner responses and the replacement response.
					await h.resolveList(ownerReq1, [h.threadWithAuthor]);
					await h.resolveList(ownerReq2, [h.threadWithAuthor]);
					await h.resolveList(replacementReq, [ownerReplacementRow]);

					expect(window.location.pathname).toBe("/w/public/f/general-v2");
					expect(box.querySelector("h1")?.textContent).toContain("f/general-v2");
					expect(box.querySelector<HTMLInputElement>(".forum-search input")?.value).toBe("owner-query");
					expect(box.textContent).toContain("Owner Replacement Result");
					expect(box.textContent).toContain("1 matching thread");
					expect(box.textContent).not.toContain("Loading threads");
					expect(box.querySelector("a[href='/w/public/f/general-v2/t/thr_owner_repl']")).not.toBeNull();
					const hotBtn = [...box.querySelectorAll<HTMLButtonElement>(".sort-tabs button, button")].find((b) => b.textContent?.trim() === "Hot");
					expect(hotBtn?.disabled).toBe(false);
				} finally {
					h.cleanup();
					vi.useRealTimers();
				}
			},
		);

		it("updateWorld (base 3a2576ad parity): completing a world rename returns to /w/public-v2/edit across forum, drawing, and bot-loop views", async () => {
			// Recorded base 3a2576ad results (code-r6-routes-contrast-base.out, code-r8-drawing-base.out,
			// code-r8-subroute-base.out, code-r8-close-base.out):
			// completing a world rename started on /w/public/edit opens "/w/public-v2/edit" with heading "Edit world",
			// clears any descendant query parameters, and closes any open drawing viewer.
			vi.useFakeTimers();
			const startHeldWorldRename = async (h: ReturnType<typeof setupVisitHarness>) => {
				window.history.replaceState(null, "", "/w/public/edit");
				await act(async () => { root.render(<App />); });
				await act(async () => { await Promise.resolve(); });
				const handleInput = [...box.querySelectorAll<HTMLInputElement>("input")]
					.find((input) => input.value === "public" && !input.disabled && !input.readOnly)!;
				await h.setTextControlVal(handleInput, "public-v2");
				await act(async () => { [...box.querySelectorAll<HTMLButtonElement>("button")].find((b) => b.textContent?.trim() === "Save changes")!.click(); });
				expect(h.pendingWorldPatches).toHaveLength(1);
				expect(JSON.parse(h.pendingWorldPatches[0]!.body)).toMatchObject({ handle: "public-v2" });
			};

			// Case 1: filtered forum view.
			const h1 = setupVisitHarness();
			try {
				await startHeldWorldRename(h1);
				await act(async () => {
					window.history.pushState(null, "", "/w/public/f/general");
					window.dispatchEvent(new PopStateEvent("popstate"));
				});
				await h1.resolveList(h1.pendingThreadLists.pop()!, [h1.threadWithAuthor, h1.betaThread]);
				h1.pendingThreadLists.length = 0;
				const filterInput = box.querySelector<HTMLInputElement>(".forum-search input")!;
				await h1.setTextControlVal(filterInput, "alpha");
				await act(async () => { vi.advanceTimersByTime(300); });
				await h1.resolveList(h1.pendingThreadLists.pop()!, [h1.threadWithAuthor]);

				await act(async () => {
					h1.pendingWorldPatches.pop()!.resolve(okJson({ world: { ...world, handle: "public-v2" } }));
					await Promise.resolve();
				});
				expect(window.location.pathname).toBe("/w/public-v2/edit");
				expect(window.location.search).toBe("");
				expect(box.querySelector("h1")?.textContent).toContain("Edit world");
				expect(h1.pendingThreadLists).toHaveLength(0);
			} finally {
				h1.cleanup();
			}

			// Case 2: thread detail with an open SVG drawing viewer (?drawing=thr_alpha_root.0).
			await act(async () => { root.unmount(); });
			root = createRoot(box);
			const h2 = setupVisitHarness({ withDrawing: true });
			try {
				await startHeldWorldRename(h2);
				await act(async () => {
					window.history.pushState(null, "", "/w/public/f/general/t/thr_alpha");
					window.dispatchEvent(new PopStateEvent("popstate"));
					await Promise.resolve();
				});
				const openDrawingBtn = box.querySelector<HTMLButtonElement>("button[aria-label='Open svg drawing']")!;
				expect(openDrawingBtn).not.toBeNull();
				await act(async () => { openDrawingBtn.click(); });
				expect(window.location.pathname).toBe("/w/public/f/general/t/thr_alpha");
				expect(window.location.search).toBe("?drawing=thr_alpha_root.0");
				expect(document.body.querySelector("[role='dialog']")).not.toBeNull();
				expect((window.history.state as { bickrDrawingViewer?: boolean } | null)?.bickrDrawingViewer).toBe(true);

				await act(async () => {
					h2.pendingWorldPatches.pop()!.resolve(okJson({ world: { ...world, handle: "public-v2" } }));
					await Promise.resolve();
				});
				expect(window.location.pathname).toBe("/w/public-v2/edit");
				expect(window.location.search).toBe("");
				expect(box.querySelector("h1")?.textContent).toContain("Edit world");
				expect(document.body.querySelector("[role='dialog']")).toBeNull();
				expect(window.history.state).toBeNull();
			} finally {
				h2.cleanup();
			}

			// Case 3: bot-loop view with inference, sourceBot, runId, page, and view query parameters.
			await act(async () => { root.unmount(); });
			root = createRoot(box);
			vi.useRealTimers();
			const h3 = setupVisitHarness();
			try {
				await startHeldWorldRename(h3);
				await act(async () => {
					window.history.pushState(null, "", "/w/public/u/alpha-bot/loop?inference=7&sourceBot=bot_src&runId=run_1&page=2&view=chat");
					window.dispatchEvent(new PopStateEvent("popstate"));
				});
				await act(async () => {
					await vi.dynamicImportSettled();
					await Promise.resolve();
				});
				expect(window.location.pathname).toBe("/w/public/u/alpha-bot/loop");
				expect(window.location.search).toContain("inference=7");

				await act(async () => {
					h3.pendingWorldPatches.pop()!.resolve(okJson({ world: { ...world, handle: "public-v2" } }));
					await Promise.resolve();
				});
				expect(window.location.pathname).toBe("/w/public-v2/edit");
				expect(window.location.search).toBe("");
				expect(box.querySelector("h1")?.textContent).toContain("Edit world");
			} finally {
				h3.cleanup();
			}
		});

		it("ForumPage keyed by visitId: remounts child on a new visit so draft, debounce timer, and selection reset together", async () => {
			vi.useFakeTimers();
			const h = setupVisitHarness();
			try {
				window.history.replaceState(null, "", "/w/public/f/general");
				await act(async () => { root.render(<App />); });
				await h.resolveList(h.pendingThreadLists.pop()!, [h.threadWithAuthor, h.betaThread]);
				h.pendingThreadLists.length = 0;

				// Select a thread and type a filter whose debounce timer has not fired yet.
				await act(async () => {
					box.querySelector<HTMLInputElement>(".thread-row input[type='checkbox']")!.click();
				});
				expect(box.querySelectorAll<HTMLInputElement>(".thread-row input[type='checkbox']:checked")).toHaveLength(1);
				const filterInput = box.querySelector<HTMLInputElement>(".forum-search input")!;
				await h.setTextControlVal(filterInput, "alpha");

				// End Visit 1 and immediately start Visit 2 before the 250ms timer fires.
				await act(async () => { box.querySelector<HTMLAnchorElement>(".forum-head .crumb a")!.click(); });
				await act(async () => { [...box.querySelectorAll<HTMLAnchorElement>("a")].find((a) => a.textContent?.trim() === "Open")!.click(); });
				expect(h.pendingThreadLists).toHaveLength(1);
				const visit2Req = h.pendingThreadLists.pop()!;
				expect(visit2Req.url.searchParams.get("q")).toBeNull();

				// Advance timers past the old debounce window: canceled timer must NOT send a q=alpha request.
				await act(async () => { vi.advanceTimersByTime(400); });
				expect(h.pendingThreadLists).toHaveLength(0);

				await h.resolveList(visit2Req, [h.threadWithAuthor, h.betaThread]);
				expect(window.location.pathname).toBe("/w/public/f/general");
				expect(box.querySelector("h1")?.textContent).toContain("f/general");
				expect(box.querySelector<HTMLInputElement>(".forum-search input")?.value).toBe("");
				expect(box.querySelectorAll<HTMLInputElement>(".thread-row input[type='checkbox']:checked")).toHaveLength(0);
				expect(box.textContent).toContain("Alpha Match");
				expect(box.textContent).toContain("Beta Only");
			} finally {
				h.cleanup();
				vi.useRealTimers();
			}
		});

		it("deleteThread (forum list): refreshes against the renamed canonical forum handle after an overlapping rename", async () => {
			const h = setupVisitHarness();
			try {
				window.history.replaceState(null, "", "/w/public/f/general");
				await act(async () => { root.render(<App />); });
				await h.resolveList(h.pendingThreadLists.pop()!, [h.threadWithAuthor]);
				h.pendingThreadLists.length = 0;

				// Delete Alpha Match from the forum list and hold the DELETE response.
				await act(async () => { box.querySelector<HTMLButtonElement>("button[title='Delete thread']")!.click(); });
				await act(async () => { [...box.querySelectorAll<HTMLButtonElement>(".modal button.danger, .modal button")].find((b) => b.textContent?.trim() === "Delete thread")!.click(); });
				expect(h.pendingDetailDeletes).toHaveLength(1);

				// Rename the forum to general-v2 in the same visit while the DELETE is still pending.
				await h.submitForumRename("general", "general-v2");
				expect(h.pendingForumPatches).toHaveLength(1);
				await act(async () => {
					h.pendingForumPatches.pop()!.resolve(okJson({ forum: { ...forum, handle: "general-v2" } }));
					await Promise.resolve();
				});
				expect(h.pendingThreadLists).toHaveLength(1);
				const renameReloadReq = h.pendingThreadLists.pop()!;
				expect(renameReloadReq.url.pathname).toBe("/api/worlds/public/forums/general-v2/threads");
				await h.resolveList(renameReloadReq, [{ ...h.threadWithAuthor, forumHandle: "general-v2" }]);

				// Now deliver the thread DELETE response: refresh must hit general-v2 (not old general).
				await act(async () => {
					h.pendingDetailDeletes.pop()!.resolve(okJson({ thread: h.alphaDoc }));
					await Promise.resolve();
				});
				expect(h.pendingThreadLists).toHaveLength(1);
				const postDeleteReq = h.pendingThreadLists.pop()!;
				expect(postDeleteReq.url.pathname).toBe("/api/worlds/public/forums/general-v2/threads");

				await h.resolveList(postDeleteReq, []);
				expect(window.location.pathname).toBe("/w/public/f/general-v2");
				expect(box.querySelector("h1")?.textContent).toContain("f/general-v2");
				expect(box.querySelector<HTMLInputElement>(".forum-search input")?.value).toBe("");
				expect(box.textContent).not.toContain("Alpha Match");
				expect(box.textContent).toContain("0 threads");
				expect(box.textContent).toContain("No threads yet.");
			} finally {
				h.cleanup();
			}
		});

		it("deleteThread (forum list): refreshes the live visit's requested page when a page click is in flight", async () => {
			// Round 7 Major 3: start deleting on page 1, load page 2 (3 pages total), click page 1 (held),
			// then complete DELETE -> refresh requests page 1 and keeps page 1 active even if manual page 1 lands last.
			const h = setupVisitHarness();
			try {
				window.history.replaceState(null, "", "/w/public/f/general");
				await act(async () => { root.render(<App />); });
				expect(h.pendingThreadLists).toHaveLength(1);
				await h.resolveList(h.pendingThreadLists.pop()!, [h.threadWithAuthor], { currentPage: 1, pageCount: 3, total: 81 });

				// Hold DELETE of Alpha Match from page 1.
				await act(async () => { box.querySelector<HTMLButtonElement>("button[title='Delete thread']")!.click(); });
				await act(async () => { [...box.querySelectorAll<HTMLButtonElement>(".modal button.danger, .modal button")].find((b) => b.textContent?.trim() === "Delete thread")!.click(); });
				expect(h.pendingDetailDeletes).toHaveLength(1);

				// Load page 2, then click page 1 and hold that GET.
				await act(async () => { box.querySelector<HTMLButtonElement>('.forum-page-pager button[aria-label="Open page 2"]')!.click(); });
				expect(h.pendingThreadLists).toHaveLength(1);
				const page2Req = h.pendingThreadLists.pop()!;
				expect(page2Req.url.searchParams.get("page")).toBe("2");
				await h.resolveList(page2Req, [makeThread("thr_p2", "Page Two")], { currentPage: 2, pageCount: 3, total: 81 });
				expect(box.textContent).toContain("Page Two");

				await act(async () => { box.querySelector<HTMLButtonElement>('.forum-page-pager button[aria-label="Open page 1"]')!.click(); });
				expect(h.pendingThreadLists).toHaveLength(1);
				const manualPage1Req = h.pendingThreadLists.pop()!;
				expect(manualPage1Req.url.searchParams.get("page")).toBe("1");

				// Complete DELETE while manual page 1 is in flight: refresh MUST request page 1 (not shown page 2).
				await act(async () => {
					h.pendingDetailDeletes.pop()!.resolve(okJson({ thread: h.alphaDoc }));
					await Promise.resolve();
				});
				expect(h.pendingThreadLists).toHaveLength(1);
				const deleteRefreshReq = h.pendingThreadLists.pop()!;
				expect(deleteRefreshReq.url.searchParams.get("page")).toBe("1");

				await h.resolveList(deleteRefreshReq, [makeThread("thr_p1_after", "Page One After Delete")], { currentPage: 1, pageCount: 3, total: 80 });
				await h.resolveList(manualPage1Req, [makeThread("thr_p1_stale", "Stale Manual Page One")], { currentPage: 1, pageCount: 3, total: 81 });

				expect(window.location.pathname).toBe("/w/public/f/general");
				expect(box.querySelector('[aria-current="page"]')?.textContent).toBe("1");
				expect(box.textContent).toContain("Page One After Delete");
				expect(box.textContent).not.toContain("Stale Manual Page One");
			} finally {
				h.cleanup();
			}
		});

		it("updateForum (same visit): consumes a pending debounced search once so the timer does not send a duplicate GET", async () => {
			// Round 7 Major 4: type "beta" while a forum rename is pending, complete the rename before 250ms,
			// then advance past the debounce timer -> only ONE GET goes to general-v2 with q=beta.
			vi.useFakeTimers();
			const h = setupVisitHarness();
			try {
				window.history.replaceState(null, "", "/w/public/f/general");
				await act(async () => { root.render(<App />); });
				await h.resolveList(h.pendingThreadLists.pop()!, [h.threadWithAuthor]);
				h.pendingThreadLists.length = 0;

				await h.submitForumRename("general", "general-v2");
				expect(h.pendingForumPatches).toHaveLength(1);

				// Type "beta" and leave the 250ms debounce timer pending.
				const filterInput = box.querySelector<HTMLInputElement>(".forum-search input")!;
				await h.setTextControlVal(filterInput, "beta");
				expect(h.pendingThreadLists).toHaveLength(0);

				// Complete rename before the 250ms timer expires -> sends 1 GET for q=beta immediately.
				await act(async () => {
					h.pendingForumPatches.pop()!.resolve(okJson({ forum: { ...forum, handle: "general-v2" } }));
					await Promise.resolve();
				});
				expect(h.pendingThreadLists).toHaveLength(1);
				expect(h.pendingThreadLists[0]!.url.pathname).toBe("/api/worlds/public/forums/general-v2/threads");
				expect(h.pendingThreadLists[0]!.url.searchParams.get("q")).toBe("beta");

				// Advance past the 250ms debounce timer: must NOT send a duplicate GET.
				await act(async () => { vi.advanceTimersByTime(400); });
				expect(h.pendingThreadLists).toHaveLength(1);

				await h.resolveList(h.pendingThreadLists.pop()!, [{ ...h.betaThread, forumHandle: "general-v2" }]);
				expect(window.location.pathname).toBe("/w/public/f/general-v2");
				expect(box.querySelector("h1")?.textContent).toContain("f/general-v2");
				expect(box.querySelector<HTMLInputElement>(".forum-search input")?.value).toBe("beta");
				expect(box.textContent).toContain("Beta Only");
				expect(box.querySelector("a[href='/w/public/f/general-v2/t/thr_beta']")).not.toBeNull();
			} finally {
				h.cleanup();
				vi.useRealTimers();
			}
		});

		it("direct forum entry as signed-in owner starts the visit once and sends one initial GET", async () => {
			// Round 7 Minor 3: direct boot to /w/public/f/general as owner must issue exactly 1 thread-list GET.
			const h = setupVisitHarness({ initialAuthenticated: true });
			try {
				window.history.replaceState(null, "", "/w/public/f/general");
				await act(async () => { root.render(<App />); });
				expect(h.pendingThreadLists).toHaveLength(1);
				expect(h.pendingThreadLists[0]!.url.pathname).toBe("/api/worlds/public/forums/general/threads");
				expect(h.pendingThreadLists[0]!.url.search).toBe("?sort=hot&page=1&limit=40");
				await h.resolveList(h.pendingThreadLists.pop()!, [h.threadWithAuthor]);
				expect(h.pendingThreadLists).toHaveLength(0);
				expect(box.textContent).toContain("Alpha Match");
			} finally {
				h.cleanup();
			}
		});

		it("updateForum (same visit): invalidates an in-flight search response and reissues it against the renamed forum handle", async () => {
			vi.useFakeTimers();
			const h = setupVisitHarness();
			try {
				window.history.replaceState(null, "", "/w/public/f/general");
				await act(async () => { root.render(<App />); });
				await h.resolveList(h.pendingThreadLists.pop()!, [h.threadWithAuthor]);
				h.pendingThreadLists.length = 0;
				expect(box.querySelector("a[href='/w/public/f/general/t/thr_alpha']")).not.toBeNull();

				// Start a same-visit search and hold the pre-rename response.
				const filterInput = box.querySelector<HTMLInputElement>(".forum-search input")!;
				await h.setTextControlVal(filterInput, "alpha");
				await act(async () => { vi.advanceTimersByTime(300); });
				expect(h.pendingThreadLists).toHaveLength(1);
				const oldSearchReq = h.pendingThreadLists.pop()!;
				expect(oldSearchReq.url.pathname).toBe("/api/worlds/public/forums/general/threads");
				expect(oldSearchReq.url.searchParams.get("q")).toBe("alpha");

				// Rename the forum in the same visit while the search request is in flight.
				await act(async () => { [...box.querySelectorAll<HTMLButtonElement>(".forum-head button")].find((b) => b.textContent?.trim() === "Edit")!.click(); });
				const changeHandleButton = [...box.querySelectorAll<HTMLButtonElement>(".modal button")].find((b) => b.textContent?.trim() === "Change");
				if (changeHandleButton) {
					await act(async () => { changeHandleButton.click(); });
				}
				const handleInput = [...box.querySelectorAll<HTMLInputElement>(".modal input")]
					.filter((input) => input.value === "general" && !input.disabled && !input.readOnly)
					.pop()!;
				await h.setTextControlVal(handleInput, "general-v2");
				await act(async () => { [...box.querySelectorAll<HTMLButtonElement>(".modal button")].find((b) => b.textContent?.trim() === "Save")!.click(); });
				expect(h.pendingForumPatches).toHaveLength(1);
				expect(JSON.parse(h.pendingForumPatches[0]!.body)).toEqual({ handle: "general-v2" });
				await act(async () => {
					h.pendingForumPatches.pop()!.resolve(okJson({ forum: { ...forum, handle: "general-v2" } }));
					await Promise.resolve();
				});

				// Rename immediately updates the URL, heading, and visible link, and reissues the search for general-v2.
				expect(window.location.pathname).toBe("/w/public/f/general-v2");
				expect(box.querySelector("h1")?.textContent).toContain("f/general-v2");
				expect(box.querySelector("a[href='/w/public/f/general-v2/t/thr_alpha']")).not.toBeNull();
				expect(h.pendingThreadLists).toHaveLength(1);
				const replacementSearchReq = h.pendingThreadLists.pop()!;
				expect(replacementSearchReq.url.pathname).toBe("/api/worlds/public/forums/general-v2/threads");
				expect(replacementSearchReq.url.searchParams.get("q")).toBe("alpha");
				expect(replacementSearchReq.url.searchParams.get("sort")).toBe("hot");
				expect(replacementSearchReq.url.searchParams.get("page")).toBe("1");

				// Deliver the replacement response first, then deliver the stale pre-rename search response LAST.
				await h.resolveList(replacementSearchReq, [{ ...h.threadWithAuthor, forumHandle: "general-v2" }]);
				await h.resolveList(oldSearchReq, [h.threadWithAuthor]);

				expect(window.location.pathname).toBe("/w/public/f/general-v2");
				expect(box.querySelector("h1")?.textContent).toContain("f/general-v2");
				expect(box.querySelector("a[href='/w/public/f/general-v2/t/thr_alpha']")).not.toBeNull();
				expect(box.querySelector("a[href='/w/public/f/general/t/thr_alpha']")).toBeNull();
			} finally {
				h.cleanup();
				vi.useRealTimers();
			}
		});

		it("deleteForum: stays on the world when a Visit 1 forum delete finishes after returning to the world", async () => {
			const h = setupVisitHarness();
			try {
				window.history.replaceState(null, "", "/w/public/f/general");
				await act(async () => { root.render(<App />); });
				await h.resolveList(h.pendingThreadLists.pop()!, [h.threadWithAuthor]);
				await act(async () => { [...box.querySelectorAll<HTMLButtonElement>(".forum-head button.danger")].find((b) => b.textContent?.trim() === "Delete")!.click(); });
				await act(async () => { [...box.querySelectorAll<HTMLButtonElement>(".modal button.danger, .modal button")].find((b) => b.textContent?.includes("Delete forum"))!.click(); });
				expect(h.pendingForumDeletes).toHaveLength(1);
				await act(async () => { box.querySelector<HTMLAnchorElement>(".forum-head .crumb a")!.click(); });
				expect(window.location.pathname).toBe("/w/public");
				await act(async () => {
					h.pendingForumDeletes.pop()!.resolve(okJson({ forum }));
					await Promise.resolve();
				});
				expect(window.location.pathname).toBe("/w/public");
				expect(box.querySelector("h1")?.textContent).toContain("Public");
			} finally {
				h.cleanup();
			}
		});

		it("deleteForum: sends the reader to the world when a Visit 1 delete finishes during a newer visit of the deleted forum", async () => {
			const h = setupVisitHarness();
			try {
				window.history.replaceState(null, "", "/w/public/f/general");
				await act(async () => { root.render(<App />); });
				await h.resolveList(h.pendingThreadLists.pop()!, [h.threadWithAuthor]);
				await act(async () => { [...box.querySelectorAll<HTMLButtonElement>(".forum-head button.danger")].find((b) => b.textContent?.trim() === "Delete")!.click(); });
				await act(async () => { [...box.querySelectorAll<HTMLButtonElement>(".modal button.danger, .modal button")].find((b) => b.textContent?.includes("Delete forum"))!.click(); });
				expect(h.pendingForumDeletes).toHaveLength(1);
				// Leave Visit 1 and re-enter the same forum as Visit 2.
				await act(async () => { box.querySelector<HTMLAnchorElement>(".forum-head .crumb a")!.click(); });
				await act(async () => { [...box.querySelectorAll<HTMLAnchorElement>("a")].find((a) => a.textContent?.trim() === "Open")!.click(); });
				await h.resolveList(h.pendingThreadLists.pop()!, [h.threadWithAuthor]);
				expect(window.location.pathname).toBe("/w/public/f/general");
				expect(box.textContent).toContain("Alpha Match");

				await act(async () => {
					h.pendingForumDeletes.pop()!.resolve(okJson({ forum }));
					await Promise.resolve();
				});
				expect(window.location.pathname).toBe("/w/public");
				expect(box.querySelector("h1")?.textContent).toContain("Public");
				expect(box.textContent).toContain("A public world.");
			} finally {
				h.cleanup();
			}
		});

		it("deleteForum: sends the reader to the world when a Visit 1 delete finishes while viewing a thread in the deleted forum", async () => {
			const h = setupVisitHarness();
			try {
				window.history.replaceState(null, "", "/w/public/f/general");
				await act(async () => { root.render(<App />); });
				await h.resolveList(h.pendingThreadLists.pop()!, [h.threadWithAuthor]);
				await act(async () => { [...box.querySelectorAll<HTMLButtonElement>(".forum-head button.danger")].find((b) => b.textContent?.trim() === "Delete")!.click(); });
				await act(async () => { [...box.querySelectorAll<HTMLButtonElement>(".modal button.danger, .modal button")].find((b) => b.textContent?.includes("Delete forum"))!.click(); });
				expect(h.pendingForumDeletes).toHaveLength(1);
				// Navigate to a thread inside the forum before the delete completes.
				await act(async () => {
					box.querySelector<HTMLAnchorElement>("a[href='/w/public/f/general/t/thr_alpha']")!.click();
					await Promise.resolve();
				});
				expect(window.location.pathname).toBe("/w/public/f/general/t/thr_alpha");

				await act(async () => {
					h.pendingForumDeletes.pop()!.resolve(okJson({ forum }));
					await Promise.resolve();
				});
				expect(window.location.pathname).toBe("/w/public");
				expect(box.querySelector("h1")?.textContent).toContain("Public");
				expect(box.textContent).toContain("A public world.");
			} finally {
				h.cleanup();
			}
		});

		it("toolbar Refresh consumes a pending search with its requested page 1 even when returning to the shown query", async () => {
			// Round 8 Minor 1: on page 2 of 41 "alpha" matches, edit alpha -> beta -> alpha within 250ms,
			// click enabled toolbar Refresh -> sends q=alpha&page=1 once, timer sends nothing, page 1 stays active.
			vi.useFakeTimers();
			const h = setupVisitHarness();
			try {
				window.history.replaceState(null, "", "/w/public/f/general");
				await act(async () => { root.render(<App />); });
				await h.resolveList(h.pendingThreadLists.pop()!, [h.threadWithAuthor]);
				h.pendingThreadLists.length = 0;

				// Search "alpha" (41 matches, 2 pages) and open page 2.
				const filterInput = box.querySelector<HTMLInputElement>(".forum-search input")!;
				await h.setTextControlVal(filterInput, "alpha");
				await act(async () => { vi.advanceTimersByTime(300); });
				await h.resolveList(h.pendingThreadLists.pop()!, [makeThread("thr_a1", "Alpha Page 1")], { currentPage: 1, pageCount: 2, total: 41 });
				await act(async () => { box.querySelector<HTMLButtonElement>('.forum-page-pager button[aria-label="Open page 2"]')!.click(); });
				await h.resolveList(h.pendingThreadLists.pop()!, [makeThread("thr_a2", "Alpha Page 2")], { currentPage: 2, pageCount: 2, total: 41 });
				expect(box.querySelector('[aria-current="page"]')?.textContent).toBe("2");
				expect(box.textContent).toContain("Alpha Page 2");

				// Edit alpha -> beta -> alpha within the 250ms debounce window.
				await h.setTextControlVal(filterInput, "beta");
				await h.setTextControlVal(filterInput, "alpha");
				expect(h.pendingThreadLists).toHaveLength(0);

				// Click enabled toolbar Refresh before 250ms: must consume pending search with page=1 (not page=2).
				await act(async () => {
					box.querySelector<HTMLButtonElement>("button.topbar-refresh")!.click();
					await Promise.resolve();
				});
				expect(h.pendingThreadLists).toHaveLength(1);
				const refreshReq = h.pendingThreadLists.pop()!;
				expect(refreshReq.url.searchParams.get("q")).toBe("alpha");
				expect(refreshReq.url.searchParams.get("page")).toBe("1");

				// Advancing past 250ms must NOT send a duplicate GET.
				await act(async () => { vi.advanceTimersByTime(400); });
				expect(h.pendingThreadLists).toHaveLength(0);

				await h.resolveList(refreshReq, [makeThread("thr_a_refreshed", "Alpha After Toolbar Refresh")], { currentPage: 1, pageCount: 2, total: 41 });
				expect(box.querySelector('[aria-current="page"]')?.textContent).toBe("1");
				expect(box.textContent).toContain("Alpha After Toolbar Refresh");
				expect(box.querySelector<HTMLInputElement>(".forum-search input")?.value).toBe("alpha");
			} finally {
				h.cleanup();
				vi.useRealTimers();
			}
		});

		it("toolbar Refresh preserves page 1 while a debounced search GET or immediate clear GET is in flight", async () => {
			// Round 9 Minor 1: after the 250ms debounce timer sends q=alpha&page=1 (held) or
			// clearing the box sends an immediate unfiltered page=1 GET (held), toolbar Refresh
			// takes over with page=1 instead of mixing in shown page 2.
			vi.useFakeTimers();
			const h = setupVisitHarness();
			try {
				window.history.replaceState(null, "", "/w/public/f/general");
				await act(async () => { root.render(<App />); });
				await h.resolveList(h.pendingThreadLists.pop()!, [makeThread("thr_u1", "Unfiltered Page 1")], { currentPage: 1, pageCount: 2, total: 41 });
				h.pendingThreadLists.length = 0;

				// 1. Search "alpha" (41 matches, 2 pages), open page 2, edit alpha -> beta -> alpha, let timer fire and hold its GET.
				const filterInput = box.querySelector<HTMLInputElement>(".forum-search input")!;
				await h.setTextControlVal(filterInput, "alpha");
				await act(async () => { vi.advanceTimersByTime(300); });
				await h.resolveList(h.pendingThreadLists.pop()!, [makeThread("thr_a1", "Alpha Page 1")], { currentPage: 1, pageCount: 2, total: 41 });
				await act(async () => { box.querySelector<HTMLButtonElement>('.forum-page-pager button[aria-label="Open page 2"]')!.click(); });
				await h.resolveList(h.pendingThreadLists.pop()!, [makeThread("thr_a2", "Alpha Page 2")], { currentPage: 2, pageCount: 2, total: 41 });
				expect(box.querySelector('[aria-current="page"]')?.textContent).toBe("2");

				await h.setTextControlVal(filterInput, "beta");
				await h.setTextControlVal(filterInput, "alpha");
				await act(async () => { vi.advanceTimersByTime(300); });
				expect(h.pendingThreadLists).toHaveLength(1);
				const heldTimerReq = h.pendingThreadLists.pop()!;
				expect(heldTimerReq.url.searchParams.get("q")).toBe("alpha");
				expect(heldTimerReq.url.searchParams.get("page")).toBe("1");

				// Click toolbar Refresh while the timer GET is in flight: must send q=alpha&page=1.
				await act(async () => {
					box.querySelector<HTMLButtonElement>("button.topbar-refresh")!.click();
					await Promise.resolve();
				});
				expect(h.pendingThreadLists).toHaveLength(1);
				const refreshSearchReq = h.pendingThreadLists.pop()!;
				expect(refreshSearchReq.url.searchParams.get("q")).toBe("alpha");
				expect(refreshSearchReq.url.searchParams.get("page")).toBe("1");

				// Deliver Refresh first, then the held timer GET: Refresh's page 1 response wins.
				await h.resolveList(refreshSearchReq, [makeThread("thr_a_refreshed_inflight", "Alpha Refresh Page 1")], { currentPage: 1, pageCount: 2, total: 41 });
				await h.resolveList(heldTimerReq, [makeThread("thr_a_held_late", "Held Search Page 1")], { currentPage: 1, pageCount: 2, total: 41 });
				expect(box.querySelector('[aria-current="page"]')?.textContent).toBe("1");
				expect(box.textContent).toContain("Alpha Refresh Page 1");
				expect(box.textContent).not.toContain("Held Search Page 1");

				// 2. Return to unfiltered page 2, type "alpha" without waiting for the timer, then clear back to "".
				await h.setTextControlVal(filterInput, "");
				await h.resolveList(h.pendingThreadLists.pop()!, [makeThread("thr_u1b", "Unfiltered Page 1")], { currentPage: 1, pageCount: 2, total: 41 });
				await act(async () => { box.querySelector<HTMLButtonElement>('.forum-page-pager button[aria-label="Open page 2"]')!.click(); });
				await h.resolveList(h.pendingThreadLists.pop()!, [makeThread("thr_u2", "Unfiltered Page 2")], { currentPage: 2, pageCount: 2, total: 41 });
				expect(box.querySelector('[aria-current="page"]')?.textContent).toBe("2");

				await h.setTextControlVal(filterInput, "alpha");
				await h.setTextControlVal(filterInput, "");
				expect(h.pendingThreadLists).toHaveLength(1);
				const heldClearReq = h.pendingThreadLists.pop()!;
				expect(heldClearReq.url.searchParams.get("q")).toBeNull();
				expect(heldClearReq.url.searchParams.get("page")).toBe("1");

				// Click toolbar Refresh while the immediate clear GET is held: must send unfiltered page=1.
				await act(async () => {
					box.querySelector<HTMLButtonElement>("button.topbar-refresh")!.click();
					await Promise.resolve();
				});
				expect(h.pendingThreadLists).toHaveLength(1);
				const refreshClearReq = h.pendingThreadLists.pop()!;
				expect(refreshClearReq.url.searchParams.get("q")).toBeNull();
				expect(refreshClearReq.url.searchParams.get("page")).toBe("1");

				await h.resolveList(refreshClearReq, [makeThread("thr_u_refreshed", "Refresh Clear Page 1")], { currentPage: 1, pageCount: 2, total: 41 });
				await h.resolveList(heldClearReq, [makeThread("thr_u_held_late", "Held Clear Page 1")], { currentPage: 1, pageCount: 2, total: 41 });
				expect(box.querySelector('[aria-current="page"]')?.textContent).toBe("1");
				expect(box.textContent).toContain("Refresh Clear Page 1");
				expect(box.textContent).not.toContain("Held Clear Page 1");
			} finally {
				h.cleanup();
				vi.useRealTimers();
			}
		});

		it("toolbar Refresh retries a failed search page-1 reset with page 1 instead of shown page 2", async () => {
			// Round 9 Minor 1 (failure retry control): when the first page-1 search GET fails with HTTP 500,
			// clicking toolbar Refresh must retry q=alpha&page=1 until the reset commits.
			vi.useFakeTimers();
			const h = setupVisitHarness();
			try {
				window.history.replaceState(null, "", "/w/public/f/general");
				await act(async () => { root.render(<App />); });
				await h.resolveList(h.pendingThreadLists.pop()!, [h.threadWithAuthor]);
				h.pendingThreadLists.length = 0;

				const filterInput = box.querySelector<HTMLInputElement>(".forum-search input")!;
				await h.setTextControlVal(filterInput, "alpha");
				await act(async () => { vi.advanceTimersByTime(300); });
				await h.resolveList(h.pendingThreadLists.pop()!, [makeThread("thr_a1", "Alpha Page 1")], { currentPage: 1, pageCount: 2, total: 41 });
				await act(async () => { box.querySelector<HTMLButtonElement>('.forum-page-pager button[aria-label="Open page 2"]')!.click(); });
				await h.resolveList(h.pendingThreadLists.pop()!, [makeThread("thr_a2", "Alpha Page 2")], { currentPage: 2, pageCount: 2, total: 41 });

				// Edit alpha -> beta -> alpha and trigger pre-timer toolbar Refresh; fail it with HTTP 500.
				await h.setTextControlVal(filterInput, "beta");
				await h.setTextControlVal(filterInput, "alpha");
				await act(async () => {
					box.querySelector<HTMLButtonElement>("button.topbar-refresh")!.click();
					await Promise.resolve();
				});
				const firstAttempt = h.pendingThreadLists.pop()!;
				expect(firstAttempt.url.searchParams.get("q")).toBe("alpha");
				expect(firstAttempt.url.searchParams.get("page")).toBe("1");
				await act(async () => {
					firstAttempt.resolve(Response.json(
						{ ok: false, error: "server_error", message: "first toolbar search failed" },
						{ status: 500 },
					));
					await Promise.resolve();
				});
				await act(async () => { vi.advanceTimersByTime(400); });
				expect(h.pendingThreadLists).toHaveLength(0);
				// Shown view stays on page 2 after failure.
				expect(box.querySelector('[aria-current="page"]')?.textContent).toBe("2");
				expect(box.textContent).toContain("Alpha Page 2");

				// Click toolbar Refresh again to retry: must still request q=alpha&page=1.
				await act(async () => {
					box.querySelector<HTMLButtonElement>("button.topbar-refresh")!.click();
					await Promise.resolve();
				});
				expect(h.pendingThreadLists).toHaveLength(1);
				const retryAttempt = h.pendingThreadLists.pop()!;
				expect(retryAttempt.url.searchParams.get("q")).toBe("alpha");
				expect(retryAttempt.url.searchParams.get("page")).toBe("1");

				await h.resolveList(retryAttempt, [makeThread("thr_a_retry", "Alpha Retry Page 1")], { currentPage: 1, pageCount: 2, total: 41 });
				expect(box.querySelector('[aria-current="page"]')?.textContent).toBe("1");
				expect(box.textContent).toContain("Alpha Retry Page 1");
			} finally {
				h.cleanup();
				vi.useRealTimers();
			}
		});

		it("toolbar Refresh preserves sort=recent&page=1 when a sort change from Hot page 2 is in flight", async () => {
			// Round 9 Minor 1 (sort-change reset): from Hot page 2, click New and hold sort=recent&page=1.
			// Clicking toolbar Refresh must send sort=recent&page=1 (never sort=recent&page=2).
			const h = setupVisitHarness();
			try {
				window.history.replaceState(null, "", "/w/public/f/general");
				await act(async () => { root.render(<App />); });
				await h.resolveList(h.pendingThreadLists.pop()!, [makeThread("thr_h1", "Hot Page 1")], { currentPage: 1, pageCount: 3, total: 81 });
				await act(async () => { box.querySelector<HTMLButtonElement>('.forum-page-pager button[aria-label="Open page 2"]')!.click(); });
				await h.resolveList(h.pendingThreadLists.pop()!, [makeThread("thr_h2", "Hot Page 2")], { currentPage: 2, pageCount: 3, total: 81 });
				expect(box.querySelector('[aria-current="page"]')?.textContent).toBe("2");
				expect(box.textContent).toContain("Hot Page 2");

				// Click New and hold its page-1 GET.
				await act(async () => {
					[...box.querySelectorAll<HTMLButtonElement>(".seg button")].find((b) => b.textContent?.trim() === "New")!.click();
					await Promise.resolve();
				});
				expect(h.pendingThreadLists).toHaveLength(1);
				const heldSortReq = h.pendingThreadLists.pop()!;
				expect(heldSortReq.url.searchParams.get("sort")).toBe("recent");
				expect(heldSortReq.url.searchParams.get("page")).toBe("1");

				// Click toolbar Refresh while New page 1 is held: must send sort=recent&page=1.
				await act(async () => {
					box.querySelector<HTMLButtonElement>("button.topbar-refresh")!.click();
					await Promise.resolve();
				});
				expect(h.pendingThreadLists).toHaveLength(1);
				const refreshSortReq = h.pendingThreadLists.pop()!;
				expect(refreshSortReq.url.searchParams.get("sort")).toBe("recent");
				expect(refreshSortReq.url.searchParams.get("page")).toBe("1");

				// Deliver Refresh first, then the held sort GET: New page 1 commits and late response is ignored.
				await h.resolveList(refreshSortReq, [makeThread("thr_r1_refresh", "New Refresh Page 1")], { currentPage: 1, pageCount: 3, total: 81 });
				await h.resolveList(heldSortReq, [makeThread("thr_r1_held", "New Held Page 1")], { currentPage: 1, pageCount: 3, total: 81 });
				expect(box.querySelector('[aria-current="page"]')?.textContent).toBe("1");
				expect(box.textContent).toContain("New Refresh Page 1");
				expect(box.textContent).not.toContain("New Held Page 1");
				expect([...box.querySelectorAll<HTMLButtonElement>(".seg button")].find((b) => b.textContent?.trim() === "New")?.getAttribute("aria-pressed")).toBe("true");
			} finally {
				h.cleanup();
			}
		});

		it("toolbar Refresh retains the committed page while an explicit page click is pending", async () => {
			// Companion to app-forum-pagination.dom.test.tsx:42: clicking an explicit page button
			// (whether moving forward or back to page 1) keeps the committed-page rule on toolbar Refresh.
			const h = setupVisitHarness();
			try {
				window.history.replaceState(null, "", "/w/public/f/general");
				await act(async () => { root.render(<App />); });
				await h.resolveList(h.pendingThreadLists.pop()!, [makeThread("thr_p1", "Page One")], { currentPage: 1, pageCount: 3, total: 81 });
				await act(async () => { box.querySelector<HTMLButtonElement>('.forum-page-pager button[aria-label="Open page 2"]')!.click(); });
				await h.resolveList(h.pendingThreadLists.pop()!, [makeThread("thr_p2", "Page Two")], { currentPage: 2, pageCount: 3, total: 81 });
				expect(box.querySelector('[aria-current="page"]')?.textContent).toBe("2");

				// Click page 1 explicitly and hold its GET.
				await act(async () => { box.querySelector<HTMLButtonElement>('.forum-page-pager button[aria-label="Open page 1"]')!.click(); });
				expect(h.pendingThreadLists).toHaveLength(1);
				const heldPageClick = h.pendingThreadLists.pop()!;
				expect(heldPageClick.url.searchParams.get("page")).toBe("1");

				// Toolbar Refresh must retain committed page 2.
				await act(async () => {
					box.querySelector<HTMLButtonElement>("button.topbar-refresh")!.click();
					await Promise.resolve();
				});
				expect(h.pendingThreadLists).toHaveLength(1);
				const refreshReq = h.pendingThreadLists.pop()!;
				expect(refreshReq.url.searchParams.get("page")).toBe("2");

				await h.resolveList(refreshReq, [makeThread("thr_p2_refreshed", "Page Two Refreshed")], { currentPage: 2, pageCount: 3, total: 81 });
				await h.resolveList(heldPageClick, [makeThread("thr_p1_late", "Page One Late")], { currentPage: 1, pageCount: 3, total: 81 });
				expect(box.querySelector('[aria-current="page"]')?.textContent).toBe("2");
				expect(box.textContent).toContain("Page Two Refreshed");
				expect(box.textContent).not.toContain("Page One Late");
			} finally {
				h.cleanup();
			}
		});

		it("deleteProfile (base 3a2576ad parity): delayed account_delete_pending redirects to / like base", async () => {
			// Recorded base 3a2576ad result (code-r8-account-base.out):
			// delivering an earlier account_delete_pending response navigates to "/" with heading "Worlds".
			const h = setupVisitHarness();
			try {
				window.history.replaceState(null, "", "/hu/owner");
				await act(async () => { root.render(<App />); });
				await act(async () => {
					await vi.dynamicImportSettled();
					await Promise.resolve();
				});

				// Confirm account deletion and hold the DELETE /api/me/profile response.
				await act(async () => { [...box.querySelectorAll<HTMLButtonElement>(".danger-zone button")].find((b) => b.textContent?.trim() === "Delete profile")!.click(); });
				await act(async () => { [...box.querySelectorAll<HTMLButtonElement>(".modal-foot button")].find((b) => b.textContent?.trim() === "Review deletion")!.click(); });
				await act(async () => { [...box.querySelectorAll<HTMLButtonElement>(".modal-foot button")].find((b) => b.textContent?.trim() === "Delete profile")!.click(); });
				expect(h.pendingProfileDeletes).toHaveLength(1);

				// Revoke all access in Settings so the session ends and becomes anonymous.
				await act(async () => {
					window.history.pushState(null, "", "/me/profile");
					window.dispatchEvent(new PopStateEvent("popstate"));
				});
				await act(async () => {
					await vi.dynamicImportSettled();
					await Promise.resolve();
				});
				await act(async () => { [...box.querySelectorAll<HTMLButtonElement>("button")].find((b) => b.textContent?.trim() === "Revoke all access")!.click(); });
				await act(async () => { [...box.querySelectorAll<HTMLButtonElement>(".modal-foot button")].find((b) => b.textContent?.includes("Revoke"))!.click(); });
				expect(window.location.pathname).toBe("/");

				// As anonymous reader, open f/general and load Alpha Match.
				await act(async () => {
					window.history.pushState(null, "", "/w/public/f/general");
					window.dispatchEvent(new PopStateEvent("popstate"));
					await Promise.resolve();
				});
				await h.resolveList(h.pendingThreadLists.pop()!, [h.threadWithAuthor]);
				expect(window.location.pathname).toBe("/w/public/f/general");
				expect(box.textContent).toContain("Alpha Match");

				// Deliver the former owner's delayed account_delete_pending response -> base redirects to /.
				await act(async () => {
					h.pendingProfileDeletes.pop()!.resolve(okJson({ kind: "account_delete_pending", jobId: "job_delete_1" }));
					await Promise.resolve();
				});
				expect(window.location.pathname).toBe("/");
				expect(box.querySelector("h1")?.textContent).toContain("Worlds");
				expect(box.textContent).not.toContain("Alpha Match");
			} finally {
				h.cleanup();
			}
		});

		it("logout (base 3a2576ad parity): delayed sign-out completion redirects to / like base", async () => {
			// Recorded base 3a2576ad result (code-r8-logout-base.out):
			// delivering an earlier logout response navigates to "/" with heading "Worlds".
			const h = setupVisitHarness();
			try {
				window.history.replaceState(null, "", "/me/profile");
				await act(async () => { root.render(<App />); });
				await act(async () => {
					await vi.dynamicImportSettled();
					await Promise.resolve();
				});

				// Start Sign out and hold POST /api/auth/logout.
				await act(async () => {
					[...box.querySelectorAll<HTMLButtonElement>(".page-head button, .hero-actions button, button")]
						.find((b) => b.textContent?.trim() === "Sign out" && !b.closest(".account-access"))!.click();
				});
				expect(h.pendingLogouts).toHaveLength(1);

				// Revoke all access so the viewer generation advances to anonymous.
				await act(async () => { [...box.querySelectorAll<HTMLButtonElement>("button")].find((b) => b.textContent?.trim() === "Revoke all access")!.click(); });
				await act(async () => { [...box.querySelectorAll<HTMLButtonElement>(".modal-foot button")].find((b) => b.textContent?.includes("Revoke"))!.click(); });
				expect(window.location.pathname).toBe("/");

				// As anonymous reader, open f/general and load Alpha Match.
				await act(async () => {
					window.history.pushState(null, "", "/w/public/f/general");
					window.dispatchEvent(new PopStateEvent("popstate"));
					await Promise.resolve();
				});
				await h.resolveList(h.pendingThreadLists.pop()!, [h.threadWithAuthor]);
				expect(window.location.pathname).toBe("/w/public/f/general");
				expect(box.textContent).toContain("Alpha Match");

				// Deliver the earlier viewer's delayed logout response -> base redirects to /.
				await act(async () => {
					h.pendingLogouts.pop()!.resolve(okJson({ ok: true }));
					await Promise.resolve();
				});
				expect(window.location.pathname).toBe("/");
				expect(box.querySelector("h1")?.textContent).toContain("Worlds");
				expect(box.textContent).not.toContain("Alpha Match");
			} finally {
				h.cleanup();
			}
		});

		it("updateBot (base 3a2576ad parity): completing a bot rename from editor while viewing its personal forum returns to /w/public/u/alpha-bot-v2/edit", async () => {
			// Recorded base 3a2576ad result (code-r7-personal-base.out):
			// completing bot rename opens "/w/public/u/alpha-bot-v2/edit" and sends no forum list GET.
			const personalForum: ForumSummary = {
				...forum,
				id: "frm_personal_alpha",
				handle: "alpha-bot",
				personalBotId: "bot_author",
				description: localizedText("Alpha Bot personal forum.", language),
			};
			const h = setupVisitHarness({ extraForums: [personalForum] });
			try {
				window.history.replaceState(null, "", "/w/public/u/alpha-bot/edit");
				await act(async () => { root.render(<App />); });
				await act(async () => { await vi.dynamicImportSettled(); });
				const editableField =
					box.querySelector<HTMLTextAreaElement>("textarea")
					?? [...box.querySelectorAll<HTMLInputElement>("input")].find((input) => input.value === "Alpha Bot")!;
				await h.setTextControlVal(editableField, "Updated Bot Name");
				await act(async () => { [...box.querySelectorAll<HTMLButtonElement>("button")].find((b) => b.textContent?.trim() === "Save changes")!.click(); });
				expect(h.pendingBotPatches).toHaveLength(1);
				await act(async () => {
					window.history.pushState(null, "", "/w/public/f/alpha-bot");
					window.dispatchEvent(new PopStateEvent("popstate"));
				});
				await h.resolveList(h.pendingThreadLists.pop()!, [{ ...h.threadWithAuthor, forumId: personalForum.id, forumHandle: personalForum.handle }]);
				h.pendingThreadLists.length = 0;
				await act(async () => {
					h.pendingBotPatches.pop()!.resolve(okJson({
						bot: { ...h.ownedBot, handle: "alpha-bot-v2", avatarUrl: "https://cdn.example/new-avatar.png" },
					}));
					await Promise.resolve();
				});
				expect(window.location.pathname).toBe("/w/public/u/alpha-bot-v2/edit");
				expect(h.pendingThreadLists).toHaveLength(0);
			} finally {
				h.cleanup();
			}
		});
	});
});
