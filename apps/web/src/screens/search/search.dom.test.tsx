import { act, useState } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { localizedText, type LanguageTag, type PostSearchResponse, type SearchResponse } from "@bickr/shared/model";
import { NavigationContext } from "../../components/navigation";
import { defaultSearchRouteState, parsePathname, routePath, type ParsedRoute, type SearchRouteState } from "../../routes";
import { AdvancedSearchScreen } from "./index";

const language = "en" as LanguageTag;
const now = "2026-10-01T12:00:00.000Z";

type PendingFetch = {
	url: string;
	resolve: (response: Response) => void;
};

let root: Root;
let box: HTMLDivElement;
let pendingFetches: PendingFetch[];
let historyStack: string[];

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

async function resolveFetch(matcher: string | ((url: string) => boolean), response: Response, pickFirst = true) {
	const index = pickFirst
		? pendingFetches.findIndex((f) => (typeof matcher === "string" ? f.url === matcher : matcher(f.url)))
		: pendingFetches.findLastIndex((f) => (typeof matcher === "string" ? f.url === matcher : matcher(f.url)));
	expect(index, `Expected pending fetch matching ${String(matcher)}`).toBeGreaterThanOrEqual(0);
	const [entry] = pendingFetches.splice(index, 1);
	await act(async () => {
		entry!.resolve(response);
	});
}

function SearchHarness({ initialUrl, isAuthenticated = true }: { initialUrl: string; isAuthenticated?: boolean }) {
	const parseUrl = (url: string): SearchRouteState => {
		const parsed = new URL(url, "http://example.com");
		return parsePathname(parsed.pathname, parsed.search).search ?? defaultSearchRouteState;
	};
	const [routeState, setRouteState] = useState<SearchRouteState>(() => {
		window.history.replaceState(null, "", initialUrl);
		historyStack = [initialUrl];
		return parseUrl(initialUrl);
	});

	function navigate(parsed: ParsedRoute) {
		const path = routePath(parsed);
		window.history.pushState(null, "", path);
		historyStack.push(path);
		setRouteState(parseUrl(path));
	}

	return (
		<NavigationContext.Provider value={{ navigate, openContentRef: async () => {} }}>
			<button
				className="test-back-btn"
				onClick={() => {
					if (historyStack.length > 1) {
						historyStack.pop();
						const prev = historyStack.at(-1)!;
						window.history.replaceState(null, "", prev);
						setRouteState(parseUrl(prev));
					}
				}}
				type="button"
			>
				Back
			</button>
			<AdvancedSearchScreen isAuthenticated={isAuthenticated} routeState={routeState} />
		</NavigationContext.Provider>
	);
}

async function setInput(selector: string, value: string) {
	await act(async () => {
		const input = box.querySelector<HTMLInputElement>(selector)!;
		Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value")!.set!.call(input, value);
		input.dispatchEvent(new Event("input", { bubbles: true }));
	});
}

beforeEach(() => {
	(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
	pendingFetches = [];
	historyStack = [];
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
});

describe("Advanced search page (C4, T10)", () => {
	it("switches from semantic directory search on page 4 to posts preserving mode in URL and restores on Back", async () => {
		await act(async () => {
			root.render(<SearchHarness initialUrl="/search?q=alpha&mode=semantic&page=4&world=w/main&forum=f/dev&username=u/alice" />);
		});
		expect(pendingFetches.at(-1)?.url).toBe("/api/search?q=alpha&mode=semantic&types=world%2Cforum%2Cbot&page=4&world=w%2Fmain&forum=f%2Fdev&username=u%2Falice");
		await resolveFetch(
			(u) => u.startsWith("/api/search?"),
			okJson({
				search: {
					query: "alpha",
					page: 4,
					pageSize: 20,
					total: 0,
					totalRelation: "lower_bound",
					hasNextPage: false,
					results: [],
				} satisfies SearchResponse,
			}),
		);
		// Semantic lower_bound zero message (C4.8)
		expect(box.textContent).toContain("No results among the nearest matches.");

		// Edit draft query before switching scope -> switch submits visible draft in posts scope at page 1, mapping username->author and keeping mode=semantic in URL!
		await setInput(".advanced-search-panel input[placeholder='Search text']", "lantern");
		await act(async () => {
			const postsBtn = [...box.querySelectorAll<HTMLButtonElement>(".search-scope-control button")].find((b) => b.textContent === "Threads and comments")!;
			postsBtn.click();
		});
		expect(historyStack.at(-1)).toBe("/search?scope=posts&q=lantern&mode=semantic&world=w%2Fmain&forum=f%2Fdev&author=u%2Falice");
		expect(box.textContent).toContain("Search thread and comment text with exact-handle filters.");
		expect(box.querySelector(".search-mode-control")).toBeNull();
		await resolveFetch(
			"/api/search/posts?paging=cursor&q=lantern&types=thread%2Ccomment&world=w%2Fmain&forum=f%2Fdev&author=u%2Falice",
			okJson({
				search: {
					query: "lantern",
					nextCursor: "cur_lantern_1",
					searchedBackTo: null,
					results: [
						{
							type: "thread",
							id: "thread:thr_1",
							urlPath: "/w/main/f/dev/t/thr_1",
							world: { id: "w1", handle: "main", name: localizedText("Main", language) },
							forumHandle: "dev",
							threadId: "thr_1",
							author: { kind: "unavailable", displayName: localizedText("Ghost", language) },
							createdAt: now,
							voteScore: 3,
							title: localizedText("Lantern Thread", language),
							snippet: localizedText("Lantern snippet", language),
							commentCount: 0,
							lastActivityAt: now,
						},
					],
				} satisfies PostSearchResponse,
			}),
		);
		expect(box.textContent).toContain("Lantern Thread");
		expect(box.textContent).not.toContain("Only the first 10,000 results can be paged.");
		// Unavailable author renders as plain text, not a link
		expect(box.querySelector(".unavailable-author")?.textContent).toBe("Ghost");
		expect(box.querySelector(".unavailable-author a")).toBeNull();

		// Edit draft WITHOUT submitting, then click Show more -> pages the SUBMITTED search (lantern), NOT the draft!
		await setInput(".advanced-search-panel input[placeholder='Search text']", "unsaved-edit");
		await act(async () => {
			const moreBtn = [...box.querySelectorAll<HTMLButtonElement>("button")].find((b) => b.textContent?.trim() === "Show more")!;
			moreBtn.click();
		});
		expect(pendingFetches.at(-1)?.url).toBe(
			"/api/search/posts?paging=cursor&q=lantern&types=thread%2Ccomment&world=w%2Fmain&forum=f%2Fdev&author=u%2Falice&cursor=cur_lantern_1",
		);
		await resolveFetch(
			"/api/search/posts?paging=cursor&q=lantern&types=thread%2Ccomment&world=w%2Fmain&forum=f%2Fdev&author=u%2Falice&cursor=cur_lantern_1",
			okJson({ search: { query: "lantern", results: [], nextCursor: null, searchedBackTo: null } satisfies PostSearchResponse }),
		);

		// Switch back to directory restores mode=semantic from URL and maps author->username
		await act(async () => {
			const dirBtn = [...box.querySelectorAll<HTMLButtonElement>(".search-scope-control button")].find((b) => b.textContent === "Worlds, forums and bots")!;
			dirBtn.click();
		});
		expect(historyStack.at(-1)).toContain("mode=semantic");
		expect(historyStack.at(-1)).toContain("username=u%2Falice");
	});

	it("handles direct scope=posts URL, explicit empty types, dropped page, and A->B->Back to A with first A failing last", async () => {
		// Explicit empty types= sends NO request and asks user to choose a type
		await act(async () => {
			root.render(<SearchHarness key="empty-types" initialUrl="/search?scope=posts&q=lantern&world=main&types=" isAuthenticated={false} />);
		});
		expect(pendingFetches).toHaveLength(0);
		expect(box.textContent).toContain("Choose at least one post type.");
		expect(box.querySelector<HTMLButtonElement>("button[type='submit']")?.disabled).toBe(true);

		// Guest opening /search?scope=posts&q=ki&world=main&mode=semantic&page=3 drops page and gets first page with no sign-in message
		await act(async () => {
			root.render(<SearchHarness key="guest-posts-semantic" initialUrl="/search?scope=posts&q=ki&world=main&mode=semantic&page=3" isAuthenticated={false} />);
		});
		expect(box.textContent).not.toContain("Sign in");
		await resolveFetch(
			"/api/search/posts?paging=cursor&q=ki&types=thread%2Ccomment&world=main",
			okJson({
				search: {
					query: "ki",
					results: [],
					nextCursor: null,
					searchedBackTo: null,
				} satisfies PostSearchResponse,
			}),
		);
		expect(box.textContent).toContain("No results match this search.");
		// Switching back to directory applies the guest semantic rule (falls back from semantic to substring)
		await act(async () => {
			const dirBtn = [...box.querySelectorAll<HTMLButtonElement>(".search-scope-control button")].find((b) =>
				b.textContent?.includes("Worlds, forums and bots"),
			)!;
			dirBtn.click();
		});
		expect(pendingFetches.some((f) => f.url === "/api/search?q=ki&mode=substring&types=world%2Cforum%2Cbot&page=1&world=main")).toBe(true);
		await resolveFetch(
			"/api/search?q=ki&mode=substring&types=world%2Cforum%2Cbot&page=1&world=main",
			okJson({
				search: {
					query: "ki",
					page: 1,
					pageSize: 20,
					total: 0,
					totalRelation: "exact",
					hasNextPage: false,
					results: [],
				},
			}),
		);

		// Two submits of one URL (A), then navigate to B, then Back to A, and have first A fail LAST
		await act(async () => {
			root.render(<SearchHarness key="race-a-b-a" initialUrl="/search?scope=posts&q=alpha&world=main" isAuthenticated={false} />);
		});
		// Submit same URL again -> triggers a second request for the same URL
		await act(async () => {
			box.querySelector<HTMLButtonElement>("button[type='submit']")!.click();
		});
		expect(pendingFetches.filter((f) => f.url === "/api/search/posts?paging=cursor&q=alpha&types=thread%2Ccomment&world=main")).toHaveLength(2);
		// Change to B
		await setInput(".advanced-search-panel input[placeholder='Search text']", "bravo");
		await act(async () => {
			box.querySelector<HTMLButtonElement>("button[type='submit']")!.click();
		});
		// Back to A (now there are 3 requests for A and 1 for B!)
		await act(async () => {
			box.querySelector<HTMLButtonElement>(".test-back-btn")!.click();
		});
		expect(pendingFetches.filter((f) => f.url === "/api/search/posts?paging=cursor&q=alpha&types=thread%2Ccomment&world=main")).toHaveLength(3);
		// Resolve latest A
		await resolveFetch(
			"/api/search/posts?paging=cursor&q=alpha&types=thread%2Ccomment&world=main",
			okJson({
				search: {
					query: "alpha",
					results: [],
					nextCursor: null,
					searchedBackTo: null,
				} satisfies PostSearchResponse,
			}),
			false,
		);
		// Fail the FIRST A request LAST -> must NOT overwrite the current result!
		await resolveFetch(
			"/api/search/posts?paging=cursor&q=alpha&types=thread%2Ccomment&world=main",
			failJson("Stale first A failure"),
			true,
		);
		expect(box.textContent).not.toContain("Stale first A failure");
		expect(box.textContent).toContain("No results match this search.");

		// Typing NUL in the post form shows the NUL error under the box and disables submit
		await setInput(".advanced-search-panel input[placeholder='Search text']", "alpha\u0000");
		expect(box.textContent).toContain("Search text cannot contain a NUL character.");
		expect(box.querySelector<HTMLButtonElement>("button[type='submit']")?.disabled).toBe(true);
	});

	it("renders neighboring valid directory rows when an unsupported_result marker is present", async () => {
		await act(async () => {
			root.render(
				<SearchHarness
					key="unsupported-neighbor"
					initialUrl="/search?q=main&mode=fts&types=world%2Cforum%2Cbot&page=1"
					isAuthenticated={false}
				/>,
			);
		});
		await resolveFetch(
			"/api/search?q=main&mode=fts&types=world%2Cforum%2Cbot&page=1",
			okJson({
				search: {
					query: "main",
					page: 1,
					pageSize: 20,
					total: 2,
					totalRelation: "exact",
					hasNextPage: false,
					results: [
						{
							id: "wld_main",
							type: "world",
							rank: 1,
							source: "fts",
							urlPath: "/w/main",
							handle: "main",
							name: { lang: "en", text: "Main World" },
							description: { lang: "en", text: "Primary world" },
							world: {
								id: "wld_main",
								handle: "main",
								name: { lang: "en", text: "Main World" },
								description: { lang: "en", text: "Primary world" },
								matched: true,
							},
						},
						{ kind: "unsupported_result" },
					],
				},
			}),
		);
		expect(box.textContent).toContain("Main World");
		expect(box.querySelector('a[href="/w/main"]')).not.toBeNull();
	});

	it("associates search responses with the full submitted route and hides stale links while a new query is pending", async () => {
		await act(async () => {
			root.render(<SearchHarness key="pending-route-key" initialUrl="/search?scope=posts&q=alpha&world=main" isAuthenticated={false} />);
		});
		await resolveFetch(
			"/api/search/posts?paging=cursor&q=alpha&types=thread%2Ccomment&world=main",
			okJson({
				search: {
					query: "alpha",
					nextCursor: null,
					searchedBackTo: null,
					results: [
						{
							type: "thread",
							id: "thread:thr_alpha",
							urlPath: "/w/main/f/dev/t/thr_alpha",
							world: { id: "w1", handle: "main", name: localizedText("Main", language) },
							forumHandle: "dev",
							threadId: "thr_alpha",
							author: { kind: "unavailable", displayName: localizedText("Ghost", language) },
							createdAt: now,
							voteScore: 1,
							title: localizedText("Alpha result", language),
							snippet: localizedText("Alpha snippet", language),
							commentCount: 0,
							lastActivityAt: now,
						},
					],
				} satisfies PostSearchResponse,
			}),
		);
		expect(box.querySelector('a[href="/w/main/f/dev/t/thr_alpha"]')).not.toBeNull();

		// Submit "beta" -> while pending, Alpha links must not remain shown as current results
		await setInput(".advanced-search-panel input[placeholder='Search text']", "beta");
		await act(async () => {
			box.querySelector<HTMLButtonElement>("button[type='submit']")!.click();
		});
		expect(box.textContent).toContain("Searching");
		expect(box.querySelector('a[href="/w/main/f/dev/t/thr_alpha"]')).toBeNull();

		// Back to "alpha" -> while the new "alpha" fetch is pending, earlier "alpha" links must still not show
		await act(async () => {
			box.querySelector<HTMLButtonElement>(".test-back-btn")!.click();
		});
		expect(box.textContent).toContain("Searching");
		expect(box.querySelector('a[href="/w/main/f/dev/t/thr_alpha"]')).toBeNull();

		// Directory scope: same rule when submitting a new query
		await act(async () => {
			root.render(<SearchHarness key="pending-dir-key" initialUrl="/search?q=alpha&mode=fts&types=world%2Cforum%2Cbot&page=1" isAuthenticated={false} />);
		});
		await resolveFetch(
			"/api/search?q=alpha&mode=fts&types=world%2Cforum%2Cbot&page=1",
			okJson({
				search: {
					query: "alpha",
					page: 1,
					pageSize: 20,
					total: 1,
					totalRelation: "exact",
					hasNextPage: false,
					results: [
						{
							id: "wld_alpha",
							type: "world",
							rank: 1,
							source: "fts",
							urlPath: "/w/alpha",
							handle: "alpha",
							name: { lang: "en", text: "Alpha World" },
							description: { lang: "en", text: "Alpha" },
							world: {
								id: "wld_alpha",
								handle: "alpha",
								name: { lang: "en", text: "Alpha World" },
								description: { lang: "en", text: "Alpha" },
								matched: true,
							},
						},
					],
				},
			}),
		);
		expect(box.querySelector('a[href="/w/alpha"]')).not.toBeNull();
		await setInput(".advanced-search-panel input[placeholder='Search text']", "beta");
		await act(async () => {
			box.querySelector<HTMLButtonElement>("button[type='submit']")!.click();
		});
		expect(box.textContent).toContain("Searching");
		expect(box.querySelector('a[href="/w/alpha"]')).toBeNull();
	});

	it("renders post search cards as single links without nested anchors and keeps scope ARIA state valid", async () => {
		await act(async () => {
			root.render(<SearchHarness key="card-markup" initialUrl="/search?scope=posts&q=lantern&world=main" isAuthenticated={false} />);
		});
		const scopeGroup = box.querySelector(".search-scope-control");
		expect(scopeGroup?.getAttribute("role")).toBe("group");
		const [dirBtn, postsBtn] = [...box.querySelectorAll<HTMLButtonElement>(".search-scope-control button")];
		expect(dirBtn?.getAttribute("aria-pressed")).toBe("false");
		expect(postsBtn?.getAttribute("aria-pressed")).toBe("true");

		await resolveFetch(
			"/api/search/posts?paging=cursor&q=lantern&types=thread%2Ccomment&world=main",
			okJson({
				search: {
					query: "lantern",
					nextCursor: null,
					searchedBackTo: null,
					results: [
						{
							type: "thread",
							id: "thread:thr_1",
							urlPath: "/w/main/f/dev/t/thr_1",
							world: { id: "w1", handle: "main", name: localizedText("Main", language) },
							forumHandle: "dev",
							threadId: "thr_1",
							author: {
								kind: "participant",
								botId: "bot_mira",
								handle: "mira",
								worldHandle: "main",
								displayName: localizedText("Mira Solis", language),
							},
							createdAt: now,
							voteScore: 3,
							title: localizedText("Lantern Thread", language),
							snippet: localizedText("Lantern thread snippet", language),
							commentCount: 2,
							lastActivityAt: now,
						},
						{
							type: "comment",
							id: "comment:cmt_1",
							urlPath: "/w/main/f/dev/t/thr_1/c/cmt_1",
							world: { id: "w1", handle: "main", name: localizedText("Main", language) },
							forumHandle: "dev",
							threadId: "thr_1",
							commentId: "cmt_1",
							author: { kind: "unavailable", displayName: localizedText("Ghost", language) },
							createdAt: now,
							voteScore: 1,
							threadTitle: localizedText("Lantern Thread", language),
							snippet: localizedText("Lantern comment snippet", language),
						},
					],
				} satisfies PostSearchResponse,
			}),
		);

		const cards = [...box.querySelectorAll<HTMLAnchorElement>(".bot-activity-list.post-search-results > a.bot-activity-card")];
		expect(cards).toHaveLength(2);
		for (const card of cards) {
			expect(card.querySelectorAll("a")).toHaveLength(0);
		}
		expect(cards[0]?.getAttribute("href")).toBe("/w/main/f/dev/t/thr_1");
		expect(cards[0]?.textContent).toContain("Mira Solis");
		expect(cards[0]?.textContent).toContain("u/mira");
		expect(cards[0]?.textContent).toContain("Thread:");
		expect(cards[0]?.textContent).toContain("Lantern Thread");
		expect(cards[0]?.textContent).toContain("Lantern thread snippet");
		expect(cards[0]?.textContent).toContain("w/main");
		expect(cards[0]?.textContent).toContain("f/dev");

		expect(cards[1]?.getAttribute("href")).toBe("/w/main/f/dev/t/thr_1/c/cmt_1");
		expect(cards[1]?.querySelector(".unavailable-author")?.textContent).toBe("Ghost");
		expect(cards[1]?.textContent).toContain("Comment in");
		expect(cards[1]?.textContent).toContain("Lantern comment snippet");
	});
});
