import type { SubstringSearchQuery } from "./indexed-substring-search";

export const activityKinds = ["all", "threads", "replies", "votes", "follows"] as const;
export type ActivityKind = (typeof activityKinds)[number];
export type SearchableActivityKind = "all" | "threads" | "replies";

export type ActivityRequest =
	| { kind: SearchableActivityKind; limit: number; search?: SubstringSearchQuery }
	| { kind: "votes" | "follows"; limit: number; search?: never };

export function isActivityKind(value: string): value is ActivityKind {
	return (activityKinds as readonly string[]).includes(value);
}

export function isSearchableActivityKind(kind: ActivityKind): kind is SearchableActivityKind {
	return kind === "all" || kind === "threads" || kind === "replies";
}
