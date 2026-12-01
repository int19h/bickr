import { postSearchTypes } from "@bickr/shared/indexed-substring-search";
import type { PostSearchType, SearchEntityType, SearchMode } from "@bickr/shared/model";

export type Route =
	| "worlds"
	| "world"
	| "world-avatar"
	| "world-edit"
	| "forum"
	| "thread"
	| "thread-ref"
	| "comment-ref"
	| "bot-profile"
	| "bot-avatar"
	| "bot-loop"
	| "bot-edit"
	| "my-bots"
	| "search"
	| "statistics-inference-costs"
	| "notifications"
	| "subscriptions"
	| "human-profile"
	| "profile"
	| "profile-avatar"
	| "inference-library"
	| "inference-configuration";

export type WorldTab = "forums" | "bots" | "groups" | "activity" | "notifications" | "lore";
export type BotProfileTab = "activity" | "follows" | "notifications" | "notes";

export type SearchScope = "directory" | "posts";

export type SearchRouteState = {
	author: string;
	forum: string;
	mode: SearchMode;
	page: number;
	postTypes: PostSearchType[];
	query: string;
	scope: SearchScope;
	types: SearchEntityType[];
	username: string;
	world: string;
};

export type ParsedRoute = {
	route: Route;
	worldHandle?: string;
	forumHandle?: string;
	threadId?: string;
	commentId?: string;
	/** The drawing that the full-screen viewer shows on a thread page. */
	drawing?: DrawingRef;
	botHandle?: string;
	botProfileTab?: BotProfileTab;
	botActivityId?: string;
	loopView?: 'chat';
	loopPage?: number;
	inferenceSource?: { botId: string; runId: string; requestSeq: number };
	configurationId?: string;
	humanHandle?: string;
	returnTo?: InferenceReturnTarget;
	search?: SearchRouteState;
	worldTab?: WorldTab;
};

/**
 * Screens that may hand the inference library a Back/Done target. The union is
 * closed so a `from` query value can only reproduce an in-app owner screen; an
 * unknown or external value degrades to the library itself.
 */
export type InferenceReturnTarget = ParsedRoute & {
	route: "profile" | "profile-avatar" | "world-edit" | "world-avatar" | "bot-edit" | "bot-avatar";
};

const inferenceReturnTargetRoutes = [
	"profile",
	"profile-avatar",
	"world-edit",
	"world-avatar",
	"bot-edit",
	"bot-avatar",
] as const satisfies readonly InferenceReturnTarget["route"][];

/**
 * A drawing in a thread: the comment that holds it and its index among the
 * drawings of that comment body (see `markdownDrawings`). In a URL it is the
 * `drawing` query parameter, `<commentId>.<index>`.
 */
export type DrawingRef = { commentId: string; index: number };

const drawingParamPattern = /^([A-Za-z0-9_-]{1,80})\.(\d{1,3})$/;

export function parseDrawingParam(value: string | null): DrawingRef | undefined {
	const match = value === null ? null : drawingParamPattern.exec(value);
	return match ? { commentId: match[1]!, index: Number(match[2]) } : undefined;
}

export function drawingParam(drawing: DrawingRef): string {
	return `${drawing.commentId}.${drawing.index}`;
}

export type PublicRouteNormalization = {
	route: ParsedRoute;
	status?: string;
};

export const allSearchTypes = ["world", "forum", "bot"] as const satisfies readonly SearchEntityType[];
export const allPostSearchTypes = [...postSearchTypes] as const satisfies readonly PostSearchType[];

export const defaultSearchRouteState: SearchRouteState = {
	author: "",
	forum: "",
	mode: "fts",
	page: 1,
	postTypes: [...allPostSearchTypes],
	query: "",
	scope: "directory",
	types: [...allSearchTypes],
	username: "",
	world: "",
};

export function parsePathname(pathname: string, search = ""): ParsedRoute {
	const parts = pathname.split("/").filter(Boolean).map(decodeURIComponent);
	if (parts.length === 0) {
		return { route: "worlds" };
	}
	if (parts[0] === "me" && parts[1] === "bots") {
		return { route: "my-bots" };
	}
	if (parts[0] === "me" && parts[1] === "notifications") {
		return { route: "notifications" };
	}
	if (parts[0] === "me" && parts[1] === "subscriptions") {
		return { route: "subscriptions" };
	}
	if (parts[0] === "me" && parts[1] === "profile") {
		if (parts[2] === "avatar") {
			return { route: "profile-avatar" };
		}
		return { route: "profile" };
	}
	if (parts[0] === "me" && parts[1] === "inference") {
		const returnTo = inferenceReturnTargetFromSearch(search);
		if (parts[2]) {
			return { route: "inference-configuration", configurationId: parts[2], ...(returnTo ? { returnTo } : {}) };
		}
		return { route: "inference-library", ...(returnTo ? { returnTo } : {}) };
	}
	if (parts[0] === "search") {
		return { route: "search", search: searchRouteStateFromSearch(search) };
	}
	if (parts[0] === "statistics" && parts[1] === "inference-costs") {
		return { route: "statistics-inference-costs" };
	}
	if (parts[0] === "hu" && parts[1]) {
		return { route: "human-profile", humanHandle: parts[1] };
	}
	if (parts[0] === "t" && parts[1]) {
		return { route: "thread-ref", threadId: parts[1] };
	}
	if (parts[0] === "c" && parts[1]) {
		return { route: "comment-ref", commentId: parts[1] };
	}
	if (parts[0] === "w" && parts[1]) {
		const worldHandle = parts[1];
		if (parts[2] === "edit") {
			return { route: "world-edit", worldHandle };
		}
		if (parts[2] === "avatar") {
			return { route: "world-avatar", worldHandle };
		}
		if (parts[2] === "f" && parts[3]) {
			const forumHandle = parts[3];
			if (parts[4] === "t" && parts[5]) {
				const threadId = parts[5];
				const drawing = parseDrawingParam(new URLSearchParams(search).get("drawing"));
				if (parts[6] === "c" && parts[7]) {
					return { route: "thread", worldHandle, forumHandle, threadId, commentId: parts[7], ...(drawing ? { drawing } : {}) };
				}
				return { route: "thread", worldHandle, forumHandle, threadId, ...(drawing ? { drawing } : {}) };
			}
			return { route: "forum", worldHandle, forumHandle };
		}
		if ((parts[2] === "u" || parts[2] === "b") && parts[3]) {
			const botHandle = parts[3];
			if (parts[4] === "loop") {
				const query = new URLSearchParams(search);
				const page = positivePage(query.get('page'));
				return { route: "bot-loop", worldHandle, botHandle, ...inferenceSourceRouteSearch(search),
					...(query.get('view') === 'chat' ? { loopView: 'chat' as const } : {}), ...(page > 1 ? { loopPage: page } : {}) };
			}
			if (parts[4] === "edit") {
				return { route: "bot-edit", worldHandle, botHandle };
			}
			if (parts[4] === "avatar") {
				return { route: "bot-avatar", worldHandle, botHandle };
			}
			return { route: "bot-profile", worldHandle, botHandle, ...botProfileRouteSearch(search) };
		}
		return { route: "world", worldHandle, worldTab: worldTabFromSearch(search) };
	}
	return { route: "worlds" };
}

export function routePath(parsed: ParsedRoute): string {
	switch (parsed.route) {
		case "worlds":
			return "/";
		case "world": {
			const base = `/w/${encodeURIComponent(parsed.worldHandle ?? "")}`;
			return parsed.worldTab && parsed.worldTab !== "forums" ? `${base}?tab=${encodeURIComponent(parsed.worldTab)}` : base;
		}
		case "world-edit":
			return `/w/${encodeURIComponent(parsed.worldHandle ?? "")}/edit`;
		case "world-avatar":
			return `/w/${encodeURIComponent(parsed.worldHandle ?? "")}/avatar`;
		case "forum":
			return `/w/${encodeURIComponent(parsed.worldHandle ?? "")}/f/${encodeURIComponent(parsed.forumHandle ?? "")}`;
		case "thread": {
			const base = `/w/${encodeURIComponent(parsed.worldHandle ?? "")}/f/${encodeURIComponent(parsed.forumHandle ?? "")}/t/${encodeURIComponent(parsed.threadId ?? "")}`;
			const path = parsed.commentId ? `${base}/c/${encodeURIComponent(parsed.commentId)}` : base;
			return parsed.drawing ? `${path}?${new URLSearchParams({ drawing: drawingParam(parsed.drawing) })}` : path;
		}
		case "thread-ref":
			return `/t/${encodeURIComponent(parsed.threadId ?? "")}`;
		case "comment-ref":
			return `/c/${encodeURIComponent(parsed.commentId ?? "")}`;
		case "bot-profile":
			return botProfileRoutePath(parsed);
		case "bot-avatar":
			return `/w/${encodeURIComponent(parsed.worldHandle ?? "")}/u/${encodeURIComponent(parsed.botHandle ?? "")}/avatar`;
		case "bot-loop": {
			const base = `/w/${encodeURIComponent(parsed.worldHandle ?? "")}/u/${encodeURIComponent(parsed.botHandle ?? "")}/loop`;
			const source = parsed.inferenceSource;
			const query = new URLSearchParams(source ? { inference: String(source.requestSeq), sourceBot: source.botId, runId: source.runId } : {});
			if (parsed.loopPage && parsed.loopPage > 1) query.set('page', String(parsed.loopPage));
			if (parsed.loopView === 'chat') query.set('view', 'chat');
			return query.size ? `${base}?${query}` : base;
		}
		case "bot-edit":
			return `/w/${encodeURIComponent(parsed.worldHandle ?? "")}/u/${encodeURIComponent(parsed.botHandle ?? "")}/edit`;
		case "my-bots":
			return "/me/bots";
		case "search":
			return searchRoutePath(parsed.search);
		case "statistics-inference-costs":
			return "/statistics/inference-costs";
		case "notifications":
			return "/me/notifications";
		case "subscriptions":
			return "/me/subscriptions";
		case "human-profile":
			return `/hu/${encodeURIComponent(parsed.humanHandle ?? "")}`;
		case "profile":
			return "/me/profile";
		case "profile-avatar":
			return "/me/profile/avatar";
		case "inference-library":
			return withInferenceReturnTarget("/me/inference", parsed.returnTo);
		case "inference-configuration":
			return withInferenceReturnTarget(
				`/me/inference/${encodeURIComponent(parsed.configurationId ?? "")}`,
				parsed.returnTo,
			);
	}
}

/**
 * Accepts only a target that parses back into one of the allowed owner screens
 * and round-trips to the same path, so a crafted `from` value can never send an
 * owner off-site or into an unrelated screen.
 */
export function inferenceReturnTargetFromPath(value: string): InferenceReturnTarget | null {
	if (!value.startsWith("/") || value.startsWith("//")) {
		return null;
	}
	const [pathname = "", query = ""] = value.split("?", 2);
	const parsed = parsePathname(pathname, query ? `?${query}` : "");
	if (!(inferenceReturnTargetRoutes as readonly string[]).includes(parsed.route)) {
		return null;
	}
	const target = parsed as InferenceReturnTarget;
	return routePath(target) === value ? target : null;
}

function inferenceReturnTargetFromSearch(search: string): InferenceReturnTarget | null {
	const from = new URLSearchParams(search).get("from");
	return from ? inferenceReturnTargetFromPath(from) : null;
}

function withInferenceReturnTarget(base: string, returnTo: ParsedRoute | undefined): string {
	if (!returnTo) {
		return base;
	}
	const params = new URLSearchParams({ from: routePath(returnTo) });
	return `${base}?${params.toString()}`;
}

export function normalizeLoggedOutRoute(parsed: ParsedRoute): PublicRouteNormalization {
	switch (parsed.route) {
		case "my-bots":
		case "notifications":
		case "subscriptions":
		case "statistics-inference-costs":
		case "profile":
		case "profile-avatar":
		case "human-profile":
		case "inference-library":
		case "inference-configuration":
			return {
				route: { route: "worlds" },
				status: "Sign in to access account pages.",
			};
		case "world-edit":
		case "world-avatar":
			return {
				route: { route: "world", worldHandle: parsed.worldHandle, worldTab: "forums" },
				status: "Sign in as the owner to manage this world.",
			};
		case "bot-avatar":
		case "bot-loop":
		case "bot-edit":
			return {
				route: {
					route: "bot-profile",
					worldHandle: parsed.worldHandle,
					botHandle: parsed.botHandle,
					botProfileTab: "activity",
				},
				status: "Sign in as the owner to manage this participant.",
			};
		case "world":
			if (parsed.worldTab === "groups" || parsed.worldTab === "notifications") {
				return {
					route: { ...parsed, worldTab: "forums" },
					status: "Sign in to use account-specific world sections.",
				};
			}
			return { route: parsed };
		case "bot-profile":
			if (parsed.botProfileTab === "notifications" || parsed.botProfileTab === "notes") {
				return {
					route: { ...parsed, botProfileTab: "activity", botActivityId: undefined },
					status: parsed.botProfileTab === "notes" ? "Sign in as the owner to view notes." : "Sign in to view account notifications.",
				};
			}
			return { route: parsed };
		case "search":
			if (parsed.search?.scope !== "posts" && parsed.search?.mode === "semantic") {
				return {
					route: { ...parsed, search: { ...parsed.search, mode: "fts", page: 1 } },
					status: "Sign in to use semantic search.",
				};
			}
			return { route: parsed };
		default:
			return { route: parsed };
	}
}

function botProfileRouteSearch(search: string): Pick<ParsedRoute, "botActivityId" | "botProfileTab"> {
	const params = new URLSearchParams(search);
	const tab = params.get("tab");
	const activity = params.get("activity")?.trim();
	const botProfileTab =
		tab === "follows" || tab === "notifications" || tab === "notes" ? tab : "activity";
	return {
		botProfileTab: activity ? "activity" : botProfileTab,
		...(activity ? { botActivityId: activity } : {}),
	};
}

function botProfileRoutePath(parsed: ParsedRoute): string {
	const base = `/w/${encodeURIComponent(parsed.worldHandle ?? "")}/u/${encodeURIComponent(parsed.botHandle ?? "")}`;
	const params = new URLSearchParams();
	if (parsed.botProfileTab && parsed.botProfileTab !== "activity") {
		params.set("tab", parsed.botProfileTab);
	} else if (parsed.botActivityId) {
		params.set("tab", "activity");
	}
	if (parsed.botActivityId) {
		params.set("activity", parsed.botActivityId);
	}
	const query = params.toString();
	return query ? `${base}?${query}` : base;
}

function searchRouteStateFromSearch(search: string): SearchRouteState {
	const params = new URLSearchParams(search);
	const scope: SearchScope = params.get("scope") === "posts" ? "posts" : "directory";
	return {
		author: params.get("author") ?? "",
		forum: params.get("forum") ?? "",
		mode: searchModeFromParam(params.get("mode")),
		// Post search uses cursor paging and drops `page` from URL state (spec 7.2.3).
		page: scope === "posts" ? 1 : positivePage(params.get("page")),
		postTypes: scope === "posts" ? postSearchTypesFromParam(params.get("types")) : [...allPostSearchTypes],
		query: params.get("q") ?? "",
		scope,
		types: scope === "directory" ? searchTypesFromParam(params.get("types")) : [...allSearchTypes],
		username: params.get("username") ?? "",
		world: params.get("world") ?? "",
	};
}

function searchRoutePath(state: SearchRouteState | undefined): string {
	const params = new URLSearchParams();
	const next = state ?? defaultSearchRouteState;
	if (next.scope === "posts") {
		params.set("scope", "posts");
	}
	if (next.scope === "posts" ? next.query.length > 0 : next.query.trim()) {
		params.set("q", next.scope === "posts" ? next.query : next.query.trim());
	}
	if (next.mode !== "fts") {
		params.set("mode", next.mode);
	}
	if (next.scope === "posts") {
		if (!samePostSearchTypes(next.postTypes, allPostSearchTypes)) {
			params.set("types", next.postTypes.join(","));
		}
	} else if (!sameSearchTypes(next.types, allSearchTypes)) {
		params.set("types", next.types.join(","));
	}
	if (next.scope !== "posts" && next.page > 1) {
		params.set("page", String(next.page));
	}
	if (next.world.trim()) {
		params.set("world", next.world.trim());
	}
	if (next.forum.trim()) {
		params.set("forum", next.forum.trim());
	}
	if (next.scope === "posts") {
		if (next.author.trim()) {
			params.set("author", next.author.trim());
		}
	} else if (next.username.trim()) {
		params.set("username", next.username.trim());
	}
	const query = params.toString();
	return query ? `/search?${query}` : "/search";
}

function searchModeFromParam(value: string | null): SearchMode {
	return value === "substring" || value === "semantic" ? value : "fts";
}

function searchTypesFromParam(value: string | null): SearchEntityType[] {
	if (!value) {
		return [...allSearchTypes];
	}
	const next: SearchEntityType[] = [];
	for (const type of value.split(",").map((item) => item.trim())) {
		if ((allSearchTypes as readonly string[]).includes(type) && !next.includes(type as SearchEntityType)) {
			next.push(type as SearchEntityType);
		}
	}
	return next.length > 0 ? next : [...allSearchTypes];
}

function postSearchTypesFromParam(value: string | null): PostSearchType[] {
	if (value === null) {
		return [...allPostSearchTypes];
	}
	// An explicitly empty `types` parameter is preserved so the UI asks the reader
	// to choose at least one post type without firing a request.
	if (value.trim() === "") {
		return [];
	}
	const next: PostSearchType[] = [];
	for (const type of value.split(",").map((item) => item.trim())) {
		if ((allPostSearchTypes as readonly string[]).includes(type) && !next.includes(type as PostSearchType)) {
			next.push(type as PostSearchType);
		}
	}
	return next.length > 0 ? next : [...allPostSearchTypes];
}

function sameSearchTypes(left: readonly SearchEntityType[], right: readonly SearchEntityType[]): boolean {
	return left.length === right.length && left.every((type) => right.includes(type));
}

function samePostSearchTypes(left: readonly PostSearchType[], right: readonly PostSearchType[]): boolean {
	return left.length === right.length && left.every((type) => right.includes(type));
}

function positivePage(value: string | null): number {
	const parsed = Number(value ?? 1);
	return Number.isFinite(parsed) ? Math.max(1, Math.floor(parsed)) : 1;
}

function worldTabFromSearch(search: string): WorldTab {
	const tab = new URLSearchParams(search).get("tab");
	return tab === "bots" || tab === "groups" || tab === "activity" || tab === "notifications" || tab === "lore" ? tab : "forums";
}

function inferenceSourceRouteSearch(search: string): Pick<ParsedRoute, "inferenceSource"> {
	const query = new URLSearchParams(search);
	const requestSeq = Number(query.get("inference"));
	const botId = query.get("sourceBot");
	const runId = query.get("runId");
	if (!Number.isSafeInteger(requestSeq) || requestSeq < 1 || !botId || !runId || botId.length > 128 || runId.length > 128) return {};
	return { inferenceSource: { botId, runId, requestSeq } };
}
