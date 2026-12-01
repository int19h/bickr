import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { isSearchableActivityKind, type ActivityKind } from "@bickr/shared/activity-kinds";
import { classifySubstringQuery } from "@bickr/shared/indexed-substring-search";
import type { BotActivityFeed, WorldActivityFeed } from "@bickr/shared/model";
import { api } from "../../api";
import { useRequestIdentity } from "../../use-request-identity";

export type ActivityFeedStatus = "initial" | "refreshing" | "idle";

export type ActivityRequestKey = {
	basePath: string;
	kind: ActivityKind;
	query: string;
	refreshKey: number;
};

export function activityRequestKeyString(key: ActivityRequestKey): string {
	return `${key.basePath}\u0000${key.kind}\u0000${key.query}\u0000${key.refreshKey}`;
}

export function activitySearchPlaceholder(kind: ActivityKind): string {
	switch (kind) {
		case "threads":
			return "Search thread titles and text";
		case "replies":
			return "Search reply text";
		default:
			return "Search thread and reply text";
	}
}

export function activityEmptyMessage(kind: ActivityKind, hasQuery: boolean): string {
	if (hasQuery) {
		switch (kind) {
			case "threads":
				return "No threads match this search.";
			case "replies":
				return "No replies match this search.";
			default:
				return "No threads or replies match this search.";
		}
	}
	switch (kind) {
		case "threads":
			return "No threads yet.";
		case "replies":
			return "No replies yet.";
		case "votes":
			return "No votes yet.";
		case "follows":
			return "No follows yet.";
		case "all":
			return "No visible activity yet.";
	}
}

export type ActivityFeedState<TFeed extends BotActivityFeed | WorldActivityFeed> = {
	result: TFeed | null;
	resultKey: ActivityRequestKey | null;
	requestKey: ActivityRequestKey;
	status: ActivityFeedStatus;
	error: string;
	appendError: string;
	appending: boolean;
	canLoadOlder: boolean;
	loadOlder: () => void;
	queryTooShort: boolean;
	queryInvalid: boolean;
};

const searchDebounceMs = 250;

export function useScopedActivityFilters(scopeKey: string): {
	kind: ActivityKind;
	query: string;
	setKind: (next: ActivityKind) => void;
	setQuery: (next: string) => void;
} {
	const [state, setState] = useState<{ scopeKey: string; kind: ActivityKind; query: string }>({
		scopeKey,
		kind: "all",
		query: "",
	});
	// Replace the stored filter state immediately when scopeKey changes so:
	// 1. useActivityFeed receives defaults on the first committed render of the new scope, and
	// 2. returning to an earlier scope without editing the intermediate one (A -> B -> A)
	//    starts fresh at { kind: "all", query: "" } instead of reviving A's old filter.
	let active = state;
	if (state.scopeKey !== scopeKey) {
		active = { scopeKey, kind: "all", query: "" };
		setState(active);
	}
	return {
		kind: active.kind,
		query: active.query,
		setKind: (nextKind) =>
			setState((current) => {
				const base = current.scopeKey === scopeKey ? current : { scopeKey, kind: "all" as const, query: "" };
				return { scopeKey, kind: nextKind, query: base.query };
			}),
		setQuery: (nextQuery) =>
			setState((current) => {
				const base = current.scopeKey === scopeKey ? current : { scopeKey, kind: "all" as const, query: "" };
				return { scopeKey, kind: base.kind, query: nextQuery };
			}),
	};
}

function activityQueryParams(key: ActivityRequestKey, cursor?: string): string {
	const params = new URLSearchParams({ paging: "cursor", kind: key.kind, limit: "100" });
	if (key.query) {
		params.set("q", key.query);
	}
	if (cursor) {
		params.set("cursor", cursor);
	}
	return `${key.basePath}?${params.toString()}`;
}

export function useActivityFeed<TFeed extends BotActivityFeed | WorldActivityFeed>(
	basePath: string,
	kind: ActivityKind,
	rawQuery: string,
	refreshKey = 0,
): ActivityFeedState<TFeed> {
	const requests = useRequestIdentity();
	const classified = useMemo(
		() => (isSearchableActivityKind(kind) ? classifySubstringQuery(rawQuery) : { kind: "absent" as const }),
		[kind, rawQuery],
	);
	const effectiveQuery = classified.kind === "accepted" ? classified.query.text : "";
	const queryTooShort = isSearchableActivityKind(kind) && classified.kind === "too_short";
	const queryInvalid = isSearchableActivityKind(kind) && classified.kind === "invalid";

	const requestKey = useMemo<ActivityRequestKey>(
		() => ({ basePath, kind, query: effectiveQuery, refreshKey }),
		[basePath, kind, effectiveQuery, refreshKey],
	);
	const requestKeyId = activityRequestKeyString(requestKey);

	// Track a monotonic dispatch generation for every draft or scope change
	// (including empty <-> too-short transitions) so a held append from an earlier
	// draft can never land in the next view and returning to empty requires a
	// fresh first page before re-enabling its continuation (spec 5.2.3 & 5.2.4).
	const intentSignature = isSearchableActivityKind(kind)
		? `${requestKeyId}\u0000${classified.kind}\u0000${rawQuery}`
		: requestKeyId;
	const intentRef = useRef<{ signature: string; generation: number }>({
		signature: intentSignature,
		generation: 1,
	});
	if (intentRef.current.signature !== intentSignature) {
		intentRef.current = {
			signature: intentSignature,
			generation: intentRef.current.generation + 1,
		};
	}
	const dispatchGeneration = intentRef.current.generation;

	const [stored, setStored] = useState<{
		result: TFeed | null;
		resultKey: ActivityRequestKey | null;
		resultGeneration: number;
		error: string;
		appendError: string;
		appending: boolean;
		settledKeyId: string | null;
		settledGeneration: number;
	}>({
		result: null,
		resultKey: null,
		resultGeneration: 0,
		error: "",
		appendError: "",
		appending: false,
		settledKeyId: null,
		settledGeneration: 0,
	});

	const previousKeyRef = useRef<ActivityRequestKey | null>(null);
	const inFlightFirstPageRef = useRef<{ keyId: string } | null>(null);
	const debounceTimerRef = useRef<number | null>(null);
	const appendGuardRef = useRef<{
		generation: number;
		inFlight: boolean;
		consumedCursors: Set<string>;
		requestSeq: number;
	}>({
		generation: 0,
		inFlight: false,
		consumedCursors: new Set(),
		requestSeq: 0,
	});
	const liveRef = useRef({
		queryInvalid,
		queryTooShort,
		requestKey,
		requestKeyId,
		dispatchGeneration,
		stored,
	});
	liveRef.current = {
		queryInvalid,
		queryTooShort,
		requestKey,
		requestKeyId,
		dispatchGeneration,
		stored,
	};

	useEffect(() => () => {
		if (debounceTimerRef.current !== null) {
			window.clearTimeout(debounceTimerRef.current);
			debounceTimerRef.current = null;
		}
		inFlightFirstPageRef.current = null;
		requests.invalidate();
		appendGuardRef.current.requestSeq += 1;
		appendGuardRef.current.inFlight = false;
	}, [requests]);

	useEffect(() => {
		// Any draft or scope change supersedes an in-flight older append immediately.
		appendGuardRef.current.requestSeq += 1;
		appendGuardRef.current.inFlight = false;
		if (debounceTimerRef.current !== null) {
			window.clearTimeout(debounceTimerRef.current);
			debounceTimerRef.current = null;
		}

		if (queryInvalid) {
			// A NUL query cancels any pending timer and invalidates any request in
			// flight without sending a replacement request; shown rows remain.
			inFlightFirstPageRef.current = null;
			previousKeyRef.current = null;
			requests.invalidate();
			setStored((current) => (current.appending ? { ...current, appending: false } : current));
			return;
		}

		const previous = previousKeyRef.current;
		previousKeyRef.current = requestKey;
		const sameEffectiveRequest = Boolean(
			previous
			&& previous.basePath === requestKey.basePath
			&& previous.kind === requestKey.kind
			&& previous.refreshKey === requestKey.refreshKey
			&& previous.query === requestKey.query,
		);

		// While the draft remains too short (e.g. initial load -> "c", or
		// "cat" -> "c" -> "x"), keep an already-in-flight unfiltered first-page
		// request alive so its rows or error still land while continuation stays
		// disabled. When the draft clears to "" or becomes an accepted query,
		// always invalidate the older request and start a fresh generation.
		if (queryTooShort && inFlightFirstPageRef.current?.keyId === requestKeyId) {
			setStored((current) => (current.appending ? { ...current, appending: false } : current));
			return;
		}

		if (queryTooShort && sameEffectiveRequest && liveRef.current.stored.settledKeyId === requestKeyId) {
			// Editing from an already-settled empty or short draft to another
			// too-short draft advances dispatchGeneration, cancels any in-flight
			// append, and disables continuation without sending a duplicate GET.
			setStored((current) => (current.appending ? { ...current, appending: false } : current));
			return;
		}

		// Debounce only when the user edits to a new accepted search query within
		// the same basePath, kind, and refreshKey. Clearing or shortening to "none",
		// switching kind/scope, or refreshing from a deep link fires immediately.
		const immediate =
			!previous
			|| previous.basePath !== requestKey.basePath
			|| previous.kind !== requestKey.kind
			|| previous.refreshKey !== requestKey.refreshKey
			|| requestKey.query === "";

		requests.invalidate();
		inFlightFirstPageRef.current = null;
		const isCurrent = requests.begin();
		const targetKey = requestKey;
		const targetKeyId = requestKeyId;
		const startedGeneration = dispatchGeneration;

		const dispatch = () => {
			inFlightFirstPageRef.current = { keyId: targetKeyId };
			void api<{ feed: TFeed }>(activityQueryParams(targetKey)).then((response) => {
				if (!isCurrent()) {
					return;
				}
				inFlightFirstPageRef.current = null;
				const live = liveRef.current;
				if (live.queryInvalid || live.requestKeyId !== targetKeyId) {
					return;
				}
				// A short draft still receives the unfiltered first page (or its
				// error), but never enables continuation until the draft clears to
				// an accepted or empty state in its own fresh generation.
				const activeGeneration =
					live.queryTooShort || live.dispatchGeneration !== startedGeneration
						? 0
						: startedGeneration;
				if (response.ok) {
					appendGuardRef.current = {
						generation: activeGeneration,
						inFlight: false,
						consumedCursors: new Set(),
						requestSeq: appendGuardRef.current.requestSeq + 1,
					};
					setStored({
						result: response.data.feed,
						resultKey: targetKey,
						resultGeneration: activeGeneration,
						error: "",
						appendError: "",
						appending: false,
						settledKeyId: targetKeyId,
						settledGeneration: activeGeneration,
					});
				} else {
					setStored((current) => ({
						result: current.result,
						resultKey: current.resultKey,
						resultGeneration: current.resultGeneration,
						error: response.message,
						appendError: "",
						appending: false,
						settledKeyId: targetKeyId,
						settledGeneration: activeGeneration,
					}));
				}
			});
		};

		if (immediate) {
			dispatch();
			return;
		}

		debounceTimerRef.current = window.setTimeout(() => {
			debounceTimerRef.current = null;
			dispatch();
		}, searchDebounceMs);
	}, [dispatchGeneration, requestKey, requestKeyId, queryInvalid, queryTooShort, requests]);

	const loadOlder = useCallback(() => {
		const live = liveRef.current;
		if (live.queryInvalid || live.queryTooShort) {
			return;
		}
		const cursor = live.stored.result?.nextCursor;
		if (
			!cursor
			|| live.stored.resultGeneration !== live.dispatchGeneration
			|| live.stored.settledKeyId !== live.requestKeyId
			|| live.stored.settledGeneration !== live.dispatchGeneration
		) {
			return;
		}
		const guard = appendGuardRef.current;
		if (guard.generation !== live.dispatchGeneration) {
			guard.generation = live.dispatchGeneration;
			guard.inFlight = false;
			guard.consumedCursors = new Set();
		}
		if (guard.inFlight || guard.consumedCursors.has(cursor)) {
			return;
		}
		guard.inFlight = true;
		const mySeq = ++guard.requestSeq;
		const myGeneration = live.dispatchGeneration;
		const targetKey = live.requestKey;
		setStored((current) =>
			current.resultGeneration === myGeneration
				? { ...current, appending: true, appendError: "" }
				: current,
		);

		void api<{ feed: TFeed }>(activityQueryParams(targetKey, cursor)).then((response) => {
			const activeGuard = appendGuardRef.current;
			const currentLive = liveRef.current;
			if (
				activeGuard.requestSeq !== mySeq
				|| activeGuard.generation !== myGeneration
				|| currentLive.dispatchGeneration !== myGeneration
				|| currentLive.queryInvalid
				|| currentLive.queryTooShort
			) {
				return;
			}
			activeGuard.inFlight = false;
			if (response.ok) {
				activeGuard.consumedCursors.add(cursor);
				setStored((current) => {
					if (!current.result || current.resultGeneration !== myGeneration) {
						return current;
					}
					const seen = new Set(current.result.activities.map((item) => item.id));
					const appended = response.data.feed.activities.filter((item) => !seen.has(item.id));
					const nextResult: TFeed = {
						...current.result,
						activities: [...current.result.activities, ...appended],
						nextCursor: response.data.feed.nextCursor,
						searchedBackTo: response.data.feed.searchedBackTo,
					} as TFeed;
					return {
						...current,
						result: nextResult,
						appending: false,
						appendError: "",
					};
				});
			} else {
				setStored((current) =>
					current.resultGeneration === myGeneration
						? { ...current, appending: false, appendError: response.message }
						: current,
				);
			}
		});
	}, []);

	const scopeMatches = Boolean(
		stored.resultKey
		&& stored.resultKey.basePath === requestKey.basePath
		&& stored.resultKey.kind === requestKey.kind,
	);
	const settledForCurrent = !queryInvalid
		&& stored.settledKeyId === requestKeyId
		&& (queryTooShort || stored.settledGeneration === dispatchGeneration);
	const resultMatchesCurrent = scopeMatches
		&& stored.settledKeyId === requestKeyId
		&& stored.resultGeneration === dispatchGeneration
		&& stored.settledGeneration === dispatchGeneration;
	const status: ActivityFeedStatus = queryInvalid || settledForCurrent
		? "idle"
		: scopeMatches && stored.result
			? "refreshing"
			: "initial";
	const visibleResult = scopeMatches ? stored.result : null;
	const visibleResultKey = scopeMatches ? stored.resultKey : null;
	const visibleError = !queryInvalid && settledForCurrent ? stored.error : "";
	const visibleAppending = !queryInvalid && resultMatchesCurrent && stored.appending;
	const visibleAppendError = !queryInvalid && resultMatchesCurrent ? stored.appendError : "";
	const canLoadOlder = Boolean(
		!queryInvalid
		&& !queryTooShort
		&& resultMatchesCurrent
		&& visibleResult?.nextCursor
		&& !visibleAppending,
	);

	return {
		result: visibleResult,
		resultKey: visibleResultKey,
		requestKey,
		status,
		error: visibleError,
		appendError: visibleAppendError,
		appending: visibleAppending,
		canLoadOlder,
		loadOlder,
		queryTooShort,
		queryInvalid,
	};
}
