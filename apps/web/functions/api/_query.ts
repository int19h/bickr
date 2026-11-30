import {
	isActivityKind,
	isSearchableActivityKind,
	type ActivityKind,
	type ActivityRequest,
} from "@bickr/shared/activity-kinds";
import { decodeKeyCursor } from "@bickr/shared/bounded-search";
import { classifySubstringQuery, requiredSubstringSearchQuery } from "@bickr/shared/indexed-substring-search";
import { InputError } from "@bickr/shared/validation";
import { ClientOutdatedError } from "./_errors";

export function requireCursorPaging(url: URL): void {
	if (
		url.searchParams.get("paging") !== "cursor"
		|| url.searchParams.has("page")
		|| url.searchParams.has("offset")
	) {
		throw new ClientOutdatedError();
	}
}

export function boundedLimit(value: string | null, defaultValue = 30, maxValue = 100): number {
	const parsed = Number(value ?? defaultValue);
	if (!Number.isFinite(parsed)) {
		return defaultValue;
	}
	return Math.min(maxValue, Math.max(1, Math.floor(parsed)));
}

export function boundedOffset(value: string | null): number {
	const parsed = Number(value ?? 0);
	if (!Number.isFinite(parsed)) {
		return 0;
	}
	return Math.min(Number.MAX_SAFE_INTEGER - 1, Math.max(0, Math.floor(parsed)));
}

export function parseActivityRequest(url: URL): ActivityRequest {
	const rawKind = url.searchParams.get("kind");
	let kind: ActivityKind = "all";
	if (rawKind !== null) {
		if (!isActivityKind(rawKind)) {
			throw new InputError(`Unknown activity kind: ${rawKind}.`);
		}
		kind = rawKind;
	}
	const search = requiredSubstringSearchQuery(classifySubstringQuery(url.searchParams.get("q")));
	const limit = boundedLimit(url.searchParams.get("limit"));
	const rawCursor = url.searchParams.get("cursor");
	const cursor = rawCursor !== null ? decodeKeyCursor(rawCursor) : undefined;
	if (!isSearchableActivityKind(kind)) {
		if (search !== null) {
			throw new InputError("Votes and follows cannot be searched.");
		}
		return cursor ? { kind, limit, cursor } : { kind, limit };
	}
	return {
		kind,
		limit,
		...(search ? { search } : {}),
		...(cursor ? { cursor } : {}),
	};
}
