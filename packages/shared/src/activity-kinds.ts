import type { KeyCursor } from "./bounded-search";
import type { SubstringSearchQuery } from "./indexed-substring-search";
import { activityKinds, type ActivityKind, type SearchableActivityKind } from "./model/api.ts";

export { activityKinds, type ActivityKind, type SearchableActivityKind };

export type ActivityRequest =
	| {
		kind: SearchableActivityKind;
		limit: number;
		search?: SubstringSearchQuery;
		cursor?: KeyCursor;
		budget?: number;
		candidateCap?: number;
	  }
	| {
		kind: "votes" | "follows";
		limit: number;
		search?: never;
		cursor?: KeyCursor;
		budget?: number;
		candidateCap?: number;
	  };

export function isActivityKind(value: string): value is ActivityKind {
	return (activityKinds as readonly string[]).includes(value);
}

export function isSearchableActivityKind(kind: ActivityKind): kind is SearchableActivityKind {
	return kind === "all" || kind === "threads" || kind === "replies";
}
