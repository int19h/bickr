import { classifySubstringQuery } from "@bickr/shared/indexed-substring-search";
import { maxSearchPage, postSearchPageSize } from "@bickr/shared/post-search";
import type {
	GlobalInferenceCostPublicStats,
	PostSearchResponse,
	PostSearchResult,
	PostSearchType,
	ProjectedDirectorySearchResponse,
	ProjectedDirectorySearchResult,
	PublicBotSummary,
	SearchEntityType,
	SearchMode,
	SearchResult,
} from "@bickr/shared/model";
import type { ReactNode } from "react";
import { useCallback, useContext, useEffect, useId, useMemo, useRef, useState } from "react";
import { api } from "../../api";
import {
	HoverTooltipContext,
	Reference,
	ReferenceDataContext,
	ReferencePopover,
	TranslatableText,
	referenceMeta,
} from "../../components/content";
import { NavigationContext, SpaLink, shouldHandleSpaClick } from "../../components/navigation";
import { TimeAgoLabel } from "../../components/record-display";
import {
	allPostSearchTypes,
	allSearchTypes,
	routePath,
	type ParsedRoute,
	type SearchRouteState,
	type SearchScope,
} from "../../routes";
import { useRequestIdentity } from "../../use-request-identity";
import { formatFullDate, formatShortDate, searchResultMeta } from "../chrome";
import { ActivityAuthorLabel } from "../bots/activity-feed";
import {
	formatPerMillionTokenCost,
	globalInferenceCostFractionDigits,
} from "../bots/token-usage";
import { globalInferenceCostTableHeaders, globalInferenceCostTableRows } from "../../token-usage-chart";
import { Field, Icon, textValue } from "../../ui";
import { scrollFocusedTableRow } from "../../focus";

type SearchResultGroup = {
	rows: SearchResult[];
	world: SearchResult["world"];
	worldResult: SearchResult | null;
};

type PostSearchOutcome = {
	scope: "posts";
	routeKey: string;
	generationId: number;
	submittedState: SearchRouteState;
	canonicalQuery: string;
	response: PostSearchResponse;
};

type SearchOutcome =
	| { scope: "directory"; routeKey: string; response: ProjectedDirectorySearchResponse }
	| PostSearchOutcome;

const maxPagedResults = maxSearchPage * postSearchPageSize;

function postSearchDispatchCheck(state: SearchRouteState):
	| { ok: true; canonicalQuery: string }
	| { ok: false; message: string } {
	if (state.postTypes.length === 0) {
		return { ok: false, message: "Choose at least one post type." };
	}
	const classified = classifySubstringQuery(state.query);
	if (classified.kind !== "accepted") {
		return {
			ok: false,
			message:
				classified.kind === "too_short"
					? "Search needs at least 2 characters."
					: classified.kind === "invalid"
						? "Search text cannot contain a NUL character."
						: "",
		};
	}
	if (!state.world.trim()) {
		return { ok: false, message: "Choose a world to search posts." };
	}
	return { ok: true, canonicalQuery: classified.query.text };
}

function publicSearchState(state: SearchRouteState, isAuthenticated: boolean): SearchRouteState {
	if (state.scope === "posts") {
		return state.page === 1 ? state : { ...state, page: 1 };
	}
	return !isAuthenticated && state.mode === "semantic" ? { ...state, mode: "substring", page: 1 } : state;
}

export function AdvancedSearchScreen({
	isAuthenticated,
	routeState,
}: {
	isAuthenticated: boolean;
	routeState: SearchRouteState;
}) {
	const { navigate } = useContext(NavigationContext);
	const requests = useRequestIdentity();
	const effectiveRouteState = useMemo(
		() => publicSearchState(routeState, isAuthenticated),
		[isAuthenticated, routeState],
	);
	const [draft, setDraft] = useState<SearchRouteState>(effectiveRouteState);
	const [outcome, setOutcome] = useState<SearchOutcome | null>(null);
	const [loading, setLoading] = useState(false);
	const [message, setMessage] = useState("");
	const [appending, setAppending] = useState(false);
	const [appendError, setAppendError] = useState("");
	const nextPostGenRef = useRef(0);
	const postAppendGuardRef = useRef<{
		generationId: number;
		inFlight: boolean;
		consumedCursors: Set<string>;
		requestSeq: number;
	}>({
		generationId: 0,
		inFlight: false,
		consumedCursors: new Set(),
		requestSeq: 0,
	});
	const livePostRef = useRef<{
		loading: boolean;
		outcome: SearchOutcome | null;
		submittedRouteKey: string;
	}>({
		loading: false,
		outcome: null,
		submittedRouteKey: "",
	});

	const invalidatePostAppend = useCallback(() => {
		postAppendGuardRef.current.requestSeq += 1;
		postAppendGuardRef.current.inFlight = false;
		setAppending(false);
		setAppendError("");
	}, []);

	useEffect(() => {
		setDraft(effectiveRouteState);
		invalidatePostAppend();
		if (effectiveRouteState.scope === "posts") {
			const check = postSearchDispatchCheck(effectiveRouteState);
			if (!check.ok) {
				requests.invalidate();
				setOutcome(null);
				setLoading(false);
				setMessage(check.message);
				return;
			}
			void loadSearch(effectiveRouteState);
			return;
		}
		if (!effectiveRouteState.query.trim()) {
			requests.invalidate();
			setOutcome(null);
			setLoading(false);
			setMessage("");
			return;
		}
		void loadSearch(effectiveRouteState);
	}, [effectiveRouteState, invalidatePostAppend, requests]);

	async function loadSearch(state: SearchRouteState): Promise<void> {
		invalidatePostAppend();
		if (state.scope === "posts") {
			const check = postSearchDispatchCheck(state);
			if (!check.ok) {
				requests.invalidate();
				setOutcome(null);
				setLoading(false);
				setMessage(check.message);
				return;
			}
			const isCurrent = requests.begin();
			const targetRouteKey = routePath({ route: "search", search: state });
			const generationId = ++nextPostGenRef.current;
			setOutcome(null);
			setLoading(true);
			setMessage("");
			const result = await api<{ search: PostSearchResponse }>(postSearchApiPath(state, check.canonicalQuery));
			if (!isCurrent()) {
				return;
			}
			setLoading(false);
			if (result.ok) {
				postAppendGuardRef.current = {
					generationId,
					inFlight: false,
					consumedCursors: new Set(),
					requestSeq: postAppendGuardRef.current.requestSeq + 1,
				};
				setOutcome({
					scope: "posts",
					routeKey: targetRouteKey,
					generationId,
					submittedState: state,
					canonicalQuery: check.canonicalQuery,
					response: result.data.search,
				});
				setMessage("");
			} else {
				setOutcome(null);
				setMessage(result.message);
			}
			return;
		}
		const isCurrent = requests.begin();
		const targetRouteKey = routePath({ route: "search", search: state });
		setOutcome(null);
		setLoading(true);
		setMessage("");
		const result = await api<{ search: ProjectedDirectorySearchResponse }>(directorySearchApiPath(state));
		if (!isCurrent()) {
			return;
		}
		setLoading(false);
		if (result.ok) {
			setOutcome({ scope: "directory", routeKey: targetRouteKey, response: result.data.search });
			setMessage("");
		} else {
			setOutcome(null);
			setMessage(result.message);
		}
	}

	const loadMorePosts = useCallback(() => {
		const live = livePostRef.current;
		if (
			live.loading
			|| !live.outcome
			|| live.outcome.scope !== "posts"
			|| live.outcome.routeKey !== live.submittedRouteKey
		) {
			return;
		}
		const cursor = live.outcome.response.nextCursor;
		if (!cursor) {
			return;
		}
		const targetGeneration = live.outcome.generationId;
		const guard = postAppendGuardRef.current;
		if (guard.generationId !== targetGeneration) {
			guard.generationId = targetGeneration;
			guard.inFlight = false;
			guard.consumedCursors = new Set();
		}
		if (guard.inFlight || guard.consumedCursors.has(cursor)) {
			return;
		}
		guard.inFlight = true;
		const mySeq = ++guard.requestSeq;
		const submittedState = live.outcome.submittedState;
		const canonicalQuery = live.outcome.canonicalQuery;
		setAppending(true);
		setAppendError("");

		void api<{ search: PostSearchResponse }>(postSearchApiPath(submittedState, canonicalQuery, cursor)).then((result) => {
			const activeGuard = postAppendGuardRef.current;
			const currentLive = livePostRef.current;
			if (
				activeGuard.requestSeq !== mySeq
				|| activeGuard.generationId !== targetGeneration
				|| currentLive.loading
				|| !currentLive.outcome
				|| currentLive.outcome.scope !== "posts"
				|| currentLive.outcome.generationId !== targetGeneration
			) {
				return;
			}
			activeGuard.inFlight = false;
			setAppending(false);
			if (!result.ok) {
				setAppendError(result.message);
				return;
			}
			activeGuard.consumedCursors.add(cursor);
			setAppendError("");
			setOutcome((current) => {
				if (!current || current.scope !== "posts" || current.generationId !== targetGeneration) {
					return current;
				}
				const existingIds = new Set(current.response.results.map((item) => item.id));
				const appended = result.data.search.results.filter((item) => !existingIds.has(item.id));
				return {
					...current,
					response: {
						query: current.response.query,
						results: [...current.response.results, ...appended],
						nextCursor: result.data.search.nextCursor ?? null,
						searchedBackTo: result.data.search.searchedBackTo ?? null,
					},
				};
			});
		});
	}, []);

	function dispatchRoute(next: SearchRouteState): void {
		const parsed: ParsedRoute = { route: "search", search: next };
		if (routePath({ route: "search", search: effectiveRouteState }) === routePath(parsed)) {
			void loadSearch(next);
		} else {
			navigate(parsed);
		}
	}

	function submit(): void {
		if (draft.scope === "posts") {
			const classified = classifySubstringQuery(draft.query);
			if (classified.kind !== "accepted" || draft.postTypes.length === 0) {
				return;
			}
			const next: SearchRouteState = {
				...draft,
				scope: "posts",
				page: 1,
				query: classified.query.text,
				world: draft.world.trim(),
				forum: draft.forum.trim(),
				author: draft.author.trim(),
			};
			dispatchRoute(next);
			return;
		}
		const next: SearchRouteState = {
			...publicSearchState(draft, isAuthenticated),
			scope: "directory",
			page: 1,
			query: draft.query.trim(),
			forum: draft.forum.trim(),
			username: draft.username.trim(),
			world: draft.world.trim(),
		};
		if (!next.query || next.types.length === 0) {
			return;
		}
		dispatchRoute(next);
	}

	function switchScope(targetScope: SearchScope): void {
		if (targetScope === draft.scope) {
			return;
		}
		if (targetScope === "posts") {
			const classified = classifySubstringQuery(draft.query);
			const next: SearchRouteState = {
				...draft,
				scope: "posts",
				page: 1,
				postTypes: [...allPostSearchTypes],
				query: classified.kind === "accepted" ? classified.query.text : draft.query,
				world: draft.world.trim(),
				forum: draft.forum.trim(),
				author: draft.username.trim(),
				username: "",
			};
			const parsed: ParsedRoute = { route: "search", search: next };
			if (routePath({ route: "search", search: effectiveRouteState }) === routePath(parsed)) {
				void loadSearch(next);
			} else {
				navigate(parsed);
			}
			return;
		}
		const next = publicSearchState(
			{
				...draft,
				scope: "directory",
				page: 1,
				types: [...allSearchTypes],
				query: draft.query.trim(),
				world: draft.world.trim(),
				forum: draft.forum.trim(),
				username: draft.author.trim(),
				author: "",
			},
			isAuthenticated,
		);
		const parsed: ParsedRoute = { route: "search", search: next };
		if (routePath({ route: "search", search: effectiveRouteState }) === routePath(parsed)) {
			if (next.query) {
				void loadSearch(next);
			}
		} else {
			navigate(parsed);
		}
	}

	function goToPage(page: number): void {
		// Paging always uses the submitted route state, never unsaved draft edits.
		const next: SearchRouteState = { ...effectiveRouteState, page };
		dispatchRoute(next);
	}

	function patchDraft(patch: Partial<SearchRouteState>): void {
		setDraft((current) => publicSearchState({ ...current, ...patch, page: 1 }, isAuthenticated));
	}

	function toggleDirectoryType(type: SearchEntityType): void {
		setDraft((current) => {
			const types =
				current.types.includes(type) ?
					current.types.filter((item) => item !== type)
				:	[...current.types, type].sort(searchTypeSort);
			return { ...current, page: 1, types };
		});
	}

	function togglePostType(type: PostSearchType): void {
		setDraft((current) => {
			const postTypes =
				current.postTypes.includes(type) ?
					current.postTypes.filter((item) => item !== type)
				:	[...current.postTypes, type].sort(postSearchTypeSort);
			return { ...current, page: 1, postTypes };
		});
	}

	const submittedRouteKey = routePath({ route: "search", search: effectiveRouteState });
	livePostRef.current = { loading, outcome, submittedRouteKey };
	const directorySearch =
		outcome?.scope === "directory" && effectiveRouteState.scope === "directory" && outcome.routeKey === submittedRouteKey
			? outcome.response
			: null;
	const postSearch =
		outcome?.scope === "posts" && effectiveRouteState.scope === "posts" && outcome.routeKey === submittedRouteKey
			? outcome.response
			: null;
	const groups = useMemo(() => searchResultGroups(directorySearch?.results ?? []), [directorySearch]);
	const draftPostClassified = useMemo(
		() => (draft.scope === "posts" ? classifySubstringQuery(draft.query) : null),
		[draft.query, draft.scope],
	);
	const canSearch = draft.scope === "posts"
		? draftPostClassified?.kind === "accepted" && draft.postTypes.length > 0
		: draft.query.trim().length > 0 && draft.types.length > 0;
	const canLoadMorePosts = Boolean(postSearch?.nextCursor && !loading && !appending);
	const showPostContinuation = Boolean(postSearch && (postSearch.nextCursor || postSearch.searchedBackTo || appendError));
	const availableModes: SearchMode[] = isAuthenticated ? ["substring", "fts", "semantic"] : ["substring", "fts"];
	const subtitle = draft.scope === "posts"
		? "Search thread and comment text with exact-handle filters."
		: "Search worlds, forums, and bots with exact-handle filters.";

	return (
		<div className="main-inner">
			<div className="page-header">
				<div>
					<h1>Search</h1>
					<p className="sub">{subtitle}</p>
				</div>
			</div>
			<form
				className="advanced-search-panel"
				noValidate
				onSubmit={(event) => {
					event.preventDefault();
					submit();
				}}
			>
				<div className="seg search-scope-control" role="group" aria-label="Search scope">
					<button
						aria-pressed={draft.scope === "directory"}
						onClick={() => switchScope("directory")}
						type="button"
					>
						Worlds, forums and bots
					</button>
					<button
						aria-pressed={draft.scope === "posts"}
						onClick={() => switchScope("posts")}
						type="button"
					>
						Threads and comments
					</button>
				</div>

				<Field
					hint={draft.scope === "posts" ? "Matches thread titles, opening posts and replies. Case does not matter. * is a plain character." : undefined}
					label="Query"
				>
					<input
						className="input"
						onChange={(event) => patchDraft({ query: event.target.value })}
						placeholder="Search text"
						value={draft.query}
					/>
					{draft.scope === "posts" && draftPostClassified?.kind === "invalid" && (
						<div className="field-error" role="alert">Search text cannot contain a NUL character.</div>
					)}
				</Field>

				{draft.scope === "directory" && (
					<Field label="Mode">
						<div className="seg search-mode-control">
							{availableModes.map((mode) => (
								<button
									aria-pressed={draft.mode === mode}
									className={draft.mode === mode ? "active" : ""}
									key={mode}
									onClick={() => patchDraft({ mode })}
									type="button"
								>
									{searchModeLabel(mode)}
								</button>
							))}
						</div>
					</Field>
				)}

				{draft.scope === "directory" ? (
					<fieldset className="search-type-fieldset">
						<legend>Types</legend>
						{allSearchTypes.map((type) => (
							<label className="checkbox-line compact" key={type}>
								<input
									checked={draft.types.includes(type)}
									onChange={() => toggleDirectoryType(type)}
									type="checkbox"
								/>
								<span>{searchResultTypeLabel(type)}</span>
							</label>
						))}
					</fieldset>
				) : (
					<fieldset className="search-type-fieldset">
						<legend>Types</legend>
						{allPostSearchTypes.map((type) => (
							<label className="checkbox-line compact" key={type}>
								<input
									checked={draft.postTypes.includes(type)}
									onChange={() => togglePostType(type)}
									type="checkbox"
								/>
								<span>{postSearchTypeLabel(type)}</span>
							</label>
						))}
					</fieldset>
				)}

				<div className="advanced-search-filters">
					<Field hint={draft.scope === "posts" ? "exact w/handle, required" : "exact w/handle"} label="World">
						<input
							className="input"
							onChange={(event) => patchDraft({ world: event.target.value })}
							placeholder="w/handle"
							required={draft.scope === "posts"}
							value={draft.world}
						/>
						{draft.scope === "posts" && (
							<div className="search-field-hint">Post search covers one world.</div>
						)}
					</Field>
					<Field hint="exact f/handle" label="Forum">
						<input
							className="input"
							onChange={(event) => patchDraft({ forum: event.target.value })}
							placeholder="f/handle"
							value={draft.forum}
						/>
					</Field>
					{draft.scope === "directory" ? (
						<Field hint="exact u/username" label="Username">
							<input
								className="input"
								onChange={(event) => patchDraft({ username: event.target.value })}
								placeholder="u/username"
								value={draft.username}
							/>
						</Field>
					) : (
						<Field hint="exact u/handle" label="Author">
							<input
								className="input"
								onChange={(event) => patchDraft({ author: event.target.value })}
								placeholder="u/handle"
								value={draft.author}
							/>
						</Field>
					)}
				</div>

				<div className="advanced-search-actions">
					<button className="btn primary" disabled={!canSearch} type="submit">
						<Icon name="search" size={14} />
						Search
					</button>
					{loading && <span className="mini-status">Searching</span>}
					{message && !loading && <span className="mini-status">{message}</span>}
				</div>
			</form>

			{directorySearch && (
				<>
					<div className="section-head compact search-summary-head">
						<h2>
							{directorySearch.totalRelation === "lower_bound" ? "At least " : ""}
							{directorySearch.total} result{directorySearch.total === 1 ? "" : "s"}
						</h2>
						<span className="meta">Page {directorySearch.page}</span>
					</div>
					{directorySearch.total > maxPagedResults && (
						<div className="search-page-cap-notice">Only the first 10,000 results can be paged.</div>
					)}
					{groups.length === 0 ? (
						directorySearch.total > 0 ? (
							<div className="empty compact-empty">
								No results on this page.{" "}
								<button className="linklike" onClick={() => goToPage(1)} type="button">
									Go to page 1
								</button>
							</div>
						) : directorySearch.totalRelation === "lower_bound" ? (
							<div className="empty compact-empty">No results among the nearest matches.</div>
						) : (
							<div className="empty compact-empty">No results match this search.</div>
						)
					) : (
						<div className="bot-table-shell search-table-shell">
							<div className="bot-table-scroll" onFocusCapture={scrollFocusedTableRow}>
								<table className="bot-table search-table">
									<thead>
										<tr>
											<th scope="col">Result</th>
											<th scope="col">Details</th>
											<th scope="col">Rank</th>
										</tr>
									</thead>
									{groups.map((group) => (
										<tbody key={group.world.id}>
											<tr className={`bot-table-group-row search-world-row ${group.worldResult ? "" : "dimmed"}`.trim()}>
												<th scope="rowgroup">
													<SpaLink to={{ route: "world", worldHandle: group.world.handle }}>
														<Reference kind="world" link={false} name={group.world.handle} />
													</SpaLink>
												</th>
												<td>
													<TranslatableText as="span" className="search-result-primary" text={group.world.name} />
													<TranslatableText as="span" className="search-result-secondary" text={group.world.description} />
												</td>
												<td>{group.worldResult ? searchRankLabel(group.worldResult) : "context"}</td>
											</tr>
											{group.rows.map((result) => (
												<tr className="bot-table-row search-result-row" key={`${result.type}:${result.id}`}>
													<td>{searchResultLink(result)}</td>
													<td>
														<span className="search-result-primary">{searchResultTitle(result)}</span>
														<span className="search-result-secondary">{searchResultMeta(result)}</span>
													</td>
													<td>{searchRankLabel(result)}</td>
												</tr>
											))}
										</tbody>
									))}
								</table>
							</div>
						</div>
					)}
					<div className="search-pagination">
						<button className="btn" disabled={loading || directorySearch.page <= 1} onClick={() => goToPage(directorySearch.page - 1)} type="button">
							Previous
						</button>
						<span className="meta">Page {directorySearch.page}</span>
						<button className="btn" disabled={loading || !directorySearch.hasNextPage} onClick={() => goToPage(directorySearch.page + 1)} type="button">
							Next
						</button>
					</div>
				</>
			)}

			{postSearch && (
				<>
					{postSearch.results.length === 0 && !postSearch.nextCursor ? (
						<div className="empty compact-empty">No results match this search.</div>
					) : postSearch.results.length > 0 ? (
						<div className="bot-activity-list post-search-results">
							{postSearch.results.map((result) => (
								<PostSearchResultRow key={result.id} result={result} />
							))}
						</div>
					) : null}
					{showPostContinuation && (
						<div className="list-continuation">
							{postSearch.searchedBackTo && (
								<div className="list-continuation-note">Checked back to {formatFullDate(postSearch.searchedBackTo)}.</div>
							)}
							{appendError && (
								<div className="list-continuation-error" role="alert">{appendError}</div>
							)}
							{postSearch.nextCursor && (
								<button
									className="btn list-continuation-btn"
									disabled={!canLoadMorePosts}
									onClick={loadMorePosts}
									type="button"
								>
									{appending ? "Loading..." : "Show more"}
								</button>
							)}
						</div>
					)}
				</>
			)}
		</div>
	);
}

function PostSearchResultRow({ result }: { result: PostSearchResult }) {
	const route: ParsedRoute = {
		route: "thread",
		worldHandle: result.world.handle,
		forumHandle: result.forumHandle,
		threadId: result.threadId,
		...(result.type === "comment" ? { commentId: result.commentId } : {}),
	};
	const snippetText = textValue(result.snippet).trim();
	return (
		<SpaLink className="bot-activity-card" to={route}>
			<span className="activity-title">
				{result.author.kind === "participant" ? (
					<ActivityAuthorLabel
						displayName={result.author.displayName}
						handle={result.author.handle}
						link={false}
						worldHandle={result.author.worldHandle}
					/>
				) : (
					<TranslatableText as="span" className="unavailable-author" text={result.author.displayName} />
				)}
				{" / "}
				{result.type === "thread" ? (
					<>
						{"Thread: "}
						<TranslatableText as="span" text={result.title} />
					</>
				) : (
					<>
						{"Comment in \""}
						<TranslatableText as="span" text={result.threadTitle} />
						{"\""}
					</>
				)}
			</span>
			{snippetText && (
				<div className="activity-body">
					<blockquote className="activity-quote">
						<span className="activity-quote-label">{result.type === "thread" ? "Post" : "Comment"}</span>
						<TranslatableText
							as="div"
							className="activity-quote-text"
							directionMode="lines"
							text={result.snippet}
							verticalScriptLayout="block"
						/>
					</blockquote>
				</div>
			)}
			<span className="activity-meta">
				<Reference kind="world" link={false} name={result.world.handle} />
				{" / "}
				<Reference kind="forum" link={false} name={result.forumHandle} worldHandle={result.world.handle} />
				{" / "}
				<TimeAgoLabel value={result.createdAt} />
			</span>
		</SpaLink>
	);
}

function searchResultGroups(results: readonly ProjectedDirectorySearchResult[]): SearchResultGroup[] {
	const groups = new Map<string, SearchResultGroup>();
	for (const result of results) {
		if ("kind" in result) {
			continue;
		}
		const group = groups.get(result.world.id) ?? { rows: [], world: result.world, worldResult: null };
		if (result.type === "world") {
			group.worldResult = result;
			group.world = result.world;
		} else {
			group.rows.push(result);
		}
		groups.set(result.world.id, group);
	}
	return [...groups.values()].sort((left, right) => {
		const leftRank = left.worldResult?.rank ?? left.rows[0]?.rank ?? Number.MAX_SAFE_INTEGER;
		const rightRank = right.worldResult?.rank ?? right.rows[0]?.rank ?? Number.MAX_SAFE_INTEGER;
		return leftRank - rightRank;
	});
}

function directorySearchApiPath(state: SearchRouteState): string {
	const params = new URLSearchParams();
	params.set("q", state.query.trim());
	params.set("mode", state.mode);
	params.set("types", state.types.join(","));
	params.set("page", String(state.page));
	if (state.world.trim()) {
		params.set("world", state.world.trim());
	}
	if (state.forum.trim()) {
		params.set("forum", state.forum.trim());
	}
	if (state.username.trim()) {
		params.set("username", state.username.trim());
	}
	return `/api/search?${params}`;
}

function postSearchApiPath(state: SearchRouteState, canonicalQuery: string, cursor?: string): string {
	const params = new URLSearchParams();
	params.set("paging", "cursor");
	params.set("q", canonicalQuery);
	params.set("types", state.postTypes.join(","));
	if (state.world.trim()) {
		params.set("world", state.world.trim());
	}
	if (state.forum.trim()) {
		params.set("forum", state.forum.trim());
	}
	if (state.author.trim()) {
		params.set("author", state.author.trim());
	}
	if (cursor) {
		params.set("cursor", cursor);
	}
	return `/api/search/posts?${params}`;
}

export function InferenceCostStatisticsScreen() {
	const [stats, setStats] = useState<GlobalInferenceCostPublicStats | null>(null);
	const [loaded, setLoaded] = useState(false);
	const [message, setMessage] = useState("");

	useEffect(() => {
		let cancelled = false;
		setLoaded(false);
		setMessage("");
		void api<{ stats: GlobalInferenceCostPublicStats | null }>("/api/statistics/inference-costs").then((result) => {
			if (cancelled) {
				return;
			}
			setLoaded(true);
			if (!result.ok) {
				setMessage(result.message);
				setStats(null);
				return;
			}
			setStats(result.data.stats);
		});
		return () => {
			cancelled = true;
		};
	}, []);

	const rows = stats ? globalInferenceCostTableRows(stats.rows) : [];
	const costFractionDigits = globalInferenceCostFractionDigits(stats?.rows.map((row) => row.effectiveCostPerMillionTokens) ?? []);

	return (
		<div className="main-inner inference-costs-page">
			<div className="section-head">
				<div>
					<h1>Inference Costs</h1>
					<p>Blended provider cost per million priced tokens, cached from recent Bickr usage across all participants.</p>
				</div>
			</div>
			<div className="token-usage-panel inference-cost-panel">
				<div className="token-usage-head">
					<div>
						<h3>Effective Model Cost</h3>
						<span>
							{stats ? `Last recomputed ${formatFullDate(stats.generatedAt)}; usage window ${formatShortDate(stats.windowStart)} - ${formatShortDate(stats.windowEnd)}`
							: loaded ? "No cached snapshot yet"
							: "Loading cached snapshot"}
						</span>
					</div>
				</div>
				{message && <div className="token-usage-empty">{message}</div>}
				{!message && loaded && !stats && (
					<div className="token-usage-empty">No cached statistics have been recomputed yet. Scheduled maintenance refreshes this snapshot daily.</div>
				)}
				{!loaded && <div className="token-usage-empty">Loading cached statistics.</div>}
				{stats && rows.length === 0 && (
					<div className="token-usage-empty">No priced inference usage has been recorded in the current retained window.</div>
				)}
				{stats && rows.length > 0 && (
					<table className="token-model-breakdown global-inference-cost-table">
						<thead>
							<tr>
								{globalInferenceCostTableHeaders.map((header) => (
									<th key={header} scope="col">{header}</th>
								))}
							</tr>
						</thead>
						<tbody>
							{rows.map(({ key, row, showModelName }) => (
								<tr
									key={key}
									title={`${row.model} via ${row.providerName}`}
								>
									<td className="token-model-name">{showModelName ? row.model : ""}</td>
									<td className="token-provider-name">{row.providerName}</td>
									<td>{formatPerMillionTokenCost(row.effectiveCostPerMillionTokens, costFractionDigits)}</td>
								</tr>
							))}
						</tbody>
					</table>
				)}
			</div>
		</div>
	);
}

function searchResultLink(result: SearchResult): ReactNode {
	if (result.type === "forum") {
		return <Reference kind="forum" name={result.handle} worldHandle={result.world.handle} />;
	}
	if (result.type === "bot") {
		return <Reference isBot kind="bot" name={result.handle} worldHandle={result.world.handle} />;
	}
	return <Reference kind="world" name={result.handle} />;
}

function searchResultTitle(result: SearchResult): string {
	if (result.type === "world") {
		return `w/${result.handle}`;
	}
	if (result.type === "forum") {
		return `f/${result.handle}`;
	}
	return `u/${result.handle}`;
}

function searchResultTypeLabel(type: SearchEntityType): string {
	switch (type) {
		case "world":
			return "World";
		case "forum":
			return "Forum";
		case "bot":
			return "Bot";
	}
}

function postSearchTypeLabel(type: PostSearchType): string {
	switch (type) {
		case "thread":
			return "Thread";
		case "comment":
			return "Comment";
	}
}

function searchModeLabel(mode: SearchMode): string {
	switch (mode) {
		case "substring":
			return "Substring";
		case "fts":
			return "FTS";
		case "semantic":
			return "Semantic";
	}
}

function searchRankLabel(result: SearchResult): string {
	const score = result.score === undefined ? "" : ` · ${result.score.toFixed(3)}`;
	return `#${result.rank}${score}`;
}

function searchTypeSort(left: SearchEntityType, right: SearchEntityType): number {
	return allSearchTypes.indexOf(left) - allSearchTypes.indexOf(right);
}

function postSearchTypeSort(left: PostSearchType, right: PostSearchType): number {
	return allPostSearchTypes.indexOf(left) - allPostSearchTypes.indexOf(right);
}

export function BotProfileHoverLink({
	bot,
	children,
	className,
	title,
}: {
	bot: Pick<PublicBotSummary, "handle" | "homeWorldHandle">;
	children: ReactNode;
	className?: string;
	title?: string;
}) {
	const referenceData = useContext(ReferenceDataContext);
	const { navigate } = useContext(NavigationContext);
	const hoverTooltip = useContext(HoverTooltipContext);
	const tooltipId = useId();
	const meta = referenceMeta(referenceData, "bot", bot.handle, bot.homeWorldHandle);
	const route: ParsedRoute = { route: "bot-profile", worldHandle: bot.homeWorldHandle, botHandle: bot.handle };
	const popoverActive = hoverTooltip.activeId === tooltipId;
	return (
		<span
			className="ref-wrap bot-profile-hover-wrap"
			onBlur={() => hoverTooltip.hide(tooltipId)}
			onFocus={() => meta ? hoverTooltip.show(tooltipId) : undefined}
			onMouseEnter={() => meta ? hoverTooltip.show(tooltipId) : undefined}
			onMouseLeave={() => hoverTooltip.hide(tooltipId)}
		>
			<a
				className={className}
				href={routePath(route)}
				onClick={(event) => {
					if (!shouldHandleSpaClick(event)) {
						return;
					}
					event.preventDefault();
					event.stopPropagation();
					hoverTooltip.clear();
					navigate(route);
				}}
				title={title}
			>
				{children}
			</a>
			{meta && <ReferencePopover active={popoverActive} meta={meta} worldHandle={bot.homeWorldHandle} />}
		</span>
	);
}
