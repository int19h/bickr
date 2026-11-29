import { useEffect, useMemo, useRef, useState } from "react";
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

export function activityFooterMessage(count: number, hasMore: boolean, hasQuery: boolean): string | null {
	if (!hasMore || count <= 0) {
		return null;
	}
	return hasQuery ? `Showing the newest ${count} matches.` : `Showing the newest ${count}.`;
}

export type ActivityFeedState<TFeed extends BotActivityFeed | WorldActivityFeed> = {
	result: TFeed | null;
	resultKey: ActivityRequestKey | null;
	requestKey: ActivityRequestKey;
	status: ActivityFeedStatus;
	error: string;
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

	// Track a monotonic dispatch generation for each change of effective intent so
	// an A -> B -> A edit never treats A's earlier settled error or success as the
	// settlement state of the new A dispatch.
	const intentSignature = queryInvalid ? `invalid\u0000${requestKey.basePath}\u0000${requestKey.kind}` : requestKeyId;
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
		error: string;
		settledKeyId: string | null;
		settledGeneration: number;
	}>({
		result: null,
		resultKey: null,
		error: "",
		settledKeyId: null,
		settledGeneration: 0,
	});

	const previousKeyRef = useRef<ActivityRequestKey | null>(null);

	useEffect(() => {
		if (queryInvalid) {
			// A NUL query cancels any pending timer and invalidates any request in
			// flight without sending a replacement request; shown rows remain.
			requests.invalidate();
			return () => {
				requests.invalidate();
			};
		}

		const previous = previousKeyRef.current;
		previousKeyRef.current = requestKey;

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
		const isCurrent = requests.begin();
		const currentGeneration = dispatchGeneration;

		const dispatch = () => {
			const params = new URLSearchParams({ kind: requestKey.kind, limit: "100" });
			if (requestKey.query) {
				params.set("q", requestKey.query);
			}
			void api<{ feed: TFeed }>(`${requestKey.basePath}?${params.toString()}`).then((response) => {
				if (!isCurrent()) {
					return;
				}
				if (response.ok) {
					setStored({
						result: response.data.feed,
						resultKey: requestKey,
						error: "",
						settledKeyId: requestKeyId,
						settledGeneration: currentGeneration,
					});
				} else {
					setStored((current) => ({
						result: current.result,
						resultKey: current.resultKey,
						error: response.message,
						settledKeyId: requestKeyId,
						settledGeneration: currentGeneration,
					}));
				}
			});
		};

		if (immediate) {
			dispatch();
			return () => {
				requests.invalidate();
			};
		}

		const timer = window.setTimeout(dispatch, searchDebounceMs);
		return () => {
			window.clearTimeout(timer);
			requests.invalidate();
		};
	}, [dispatchGeneration, requestKey, requestKeyId, queryInvalid, requests]);

	const scopeMatches = Boolean(
		stored.resultKey
		&& stored.resultKey.basePath === requestKey.basePath
		&& stored.resultKey.kind === requestKey.kind,
	);
	const settledForCurrent = stored.settledKeyId === requestKeyId && stored.settledGeneration === dispatchGeneration;
	const status: ActivityFeedStatus = queryInvalid || settledForCurrent
		? "idle"
		: scopeMatches && stored.result
			? "refreshing"
			: "initial";
	const visibleResult = scopeMatches ? stored.result : null;
	const visibleResultKey = scopeMatches ? stored.resultKey : null;
	const visibleError = !queryInvalid && settledForCurrent ? stored.error : "";

	return {
		result: visibleResult,
		resultKey: visibleResultKey,
		requestKey,
		status,
		error: visibleError,
		queryTooShort,
		queryInvalid,
	};
}
