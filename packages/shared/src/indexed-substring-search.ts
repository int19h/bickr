import { postSearchTypes, type PostSearchType } from "./model/api.ts";
import { InputError } from "./validation";

export { postSearchTypes, type PostSearchType };

export type SubstringSearchQuery = { kind: "trigram" | "short"; match: string; text: string };

export type SubstringQueryInput =
	| { kind: "absent" }
	| { kind: "empty" }
	| { kind: "too_short" }
	| { kind: "invalid" }
	| { kind: "accepted"; query: SubstringSearchQuery };

export const maxSubstringQueryUtf16Units = 160;

// Cloudflare D1 limits LIKE and GLOB patterns to 50 bytes.
// Source: https://developers.cloudflare.com/d1/platform/limits/
export const d1MaxLikePatternBytes = 50;

const utf8Encoder = new TextEncoder();

export function escapeLike(value: string): string {
	return value.replace(/[\\%_]/g, (char) => `\\${char}`);
}

export function utf8ByteLength(value: string): number {
	return utf8Encoder.encode(value).length;
}

export function likePatternWithinD1Limit(pattern: string): boolean {
	return utf8ByteLength(pattern) <= d1MaxLikePatternBytes;
}

export function compareUtf8Bytes(left: string, right: string): number {
	if (left === right) {
		return 0;
	}
	const leftBytes = utf8Encoder.encode(left);
	const rightBytes = utf8Encoder.encode(right);
	const length = Math.min(leftBytes.length, rightBytes.length);
	for (let index = 0; index < length; index += 1) {
		const diff = leftBytes[index]! - rightBytes[index]!;
		if (diff !== 0) {
			return diff;
		}
	}
	return leftBytes.length - rightBytes.length;
}

function truncateUtf16CodePointSafe(text: string, maxUnits: number): string {
	if (text.length <= maxUnits) {
		return text;
	}
	let end = maxUnits;
	// Step back when the cut falls after a high surrogate so we never emit a lone surrogate.
	const lastCode = text.charCodeAt(end - 1);
	if (lastCode >= 0xd800 && lastCode <= 0xdbff) {
		end -= 1;
	}
	return text.slice(0, end);
}

export function classifySubstringQuery(raw: string | null | undefined): SubstringQueryInput {
	if (raw == null || raw.length === 0) {
		return { kind: "absent" };
	}
	if (raw.includes("\u0000")) {
		return { kind: "invalid" };
	}
	// Replace unpaired surrogates with U+FFFD (as URLSearchParams does on the wire).
	// Use a /u regex instead of String.prototype.toWellFormed(), because the web build
	// targets Firefox 114 which does not implement toWellFormed().
	const wellFormed = raw.replace(/[\uD800-\uDFFF]/gu, "\uFFFD");
	const trimmed = wellFormed.trim();
	if (trimmed.length === 0) {
		return { kind: "empty" };
	}
	const lowered = trimmed.toLowerCase();
	const truncated = truncateUtf16CodePointSafe(lowered, maxSubstringQueryUtf16Units);
	const normalized = truncated.trim();
	if (normalized.length === 0) {
		return { kind: "empty" };
	}
	if (normalized.length < 2) {
		return { kind: "too_short" };
	}
	if ([...normalized].length >= 3) {
		// Quoting makes FTS operators, punctuation, and quotes literal. The instr()
		// residual still defines the result, so tokenizer folding cannot widen it.
		return {
			kind: "accepted",
			query: {
				kind: "trigram",
				match: `"${normalized.replaceAll('"', '""')}"`,
				text: normalized,
			},
		};
	}
	const encoded = Array.from(utf8Encoder.encode(normalized), (byte) => byte.toString(16).padStart(2, "0")).join("");
	return {
		kind: "accepted",
		query: {
			kind: "short",
			match: `x${encoded}`,
			text: normalized,
		},
	};
}

export function requiredSubstringSearchQuery(input: SubstringQueryInput): SubstringSearchQuery | null {
	switch (input.kind) {
		case "absent":
		case "empty":
			return null;
		case "too_short":
			throw new InputError("Search needs at least 2 characters.");
		case "invalid":
			throw new InputError("Search text cannot contain a NUL character.");
		case "accepted":
			return input.query;
	}
}

export function requireAcceptedSubstringQuery(input: SubstringQueryInput): SubstringSearchQuery {
	const query = requiredSubstringSearchQuery(input);
	if (!query) {
		throw new InputError("Enter at least 2 characters to search.");
	}
	return query;
}

export function substringSearchQuery(query: string): SubstringSearchQuery | null {
	const classified = classifySubstringQuery(query);
	return classified.kind === "accepted" ? classified.query : null;
}

export function normalizeProfileSearchQuery(query: string): string | null {
	// Profile text keeps its whitespace-collapsing rule (e.g. "red  fox" matches "Red Fox").
	const wellFormed = query.replace(/[\uD800-\uDFFF]/gu, "\uFFFD");
	const collapsed = wellFormed
		.replace(/[\u0000-\u001f\u007f]/g, " ")
		.trim()
		.replace(/\s+/g, " ")
		.toLowerCase();
	const normalized = truncateUtf16CodePointSafe(collapsed, maxSubstringQueryUtf16Units).trim();
	return normalized.length >= 2 ? normalized : null;
}

export function substringCandidateSql(source: "thread" | "comment", query: SubstringSearchQuery): string {
	// Both identifiers come from closed unions, never from user input.
	const index = `${source}_search_${query.kind === "trigram" ? "trigrams" : "short"}`;
	return `SELECT rowid FROM ${index} WHERE ${index} MATCH ?`;
}

export function substringCandidateFromSql(source: "thread" | "comment", query: SubstringSearchQuery): string {
	// CROSS JOIN forces SQLite to keep the FTS index as the outer loop before the rowid lookup.
	const table = source === "thread" ? "threads_index t" : "comments_index c";
	const alias = source === "thread" ? "t" : "c";
	return `FROM (${substringCandidateSql(source, query)}) m CROSS JOIN ${table} ON ${alias}.rowid = m.rowid`;
}

export function substringResidualSql(alias: "t" | "c"): string {
	return `instr(${alias}.search_text, ?) > 0`;
}

// CROSS JOIN locks SQLite's join order so the driving table (FTS candidates or
// a scoped post/event index) stays the outer loop, while singleton IN (...)
// predicates keep primary-key lookups without triggering SQLite Bloom filters
// that would scan an entire joined dimension table before returning a small page.
export function visibleThreadJoinClause(options?: {
	forumHandleFilter?: boolean;
	worldHandleFilter?: boolean;
}): string {
	const forumFilter = options?.forumHandleFilter ? " AND f.handle = ?" : "";
	const worldFilter = options?.worldHandleFilter ? " AND w.handle = ?" : "";
	return `CROSS JOIN forums_index f ON f.forum_id IN (t.forum_id) AND f.deleted_at IS NULL${forumFilter}
	CROSS JOIN worlds_index w ON w.world_id IN (t.world_id) AND w.deleted_at IS NULL AND w.lifecycle_state = 'active'${worldFilter}`;
}

export function visibleCommentJoinClause(options?: {
	forumHandleFilter?: boolean;
	worldHandleFilter?: boolean;
}): string {
	return `CROSS JOIN threads_index t ON t.thread_id IN (c.thread_id)
	${visibleThreadJoinClause(options)}`;
}

export const visibleThreadJoinSql = visibleThreadJoinClause();

export const visibleThreadWhereSql = `t.deleted_at IS NULL`;

export const visibleCommentJoinSql = visibleCommentJoinClause();

export const visibleCommentWhereSql = `c.deleted_at IS NULL AND ${visibleThreadWhereSql}`;

export const visibleReplyJoinSql = visibleCommentJoinSql;

export const visibleReplyWhereSql = `c.is_root = 0 AND ${visibleCommentWhereSql}`;

/** SQLite lower() folds ASCII only; keep its existing literal-match semantics. */
export function shortSubstringTokens(text: string): string {
	const characters = [...text.replace(/[A-Z]/g, (letter) => letter.toLowerCase())];
	const tokens = new Set<string>();
	const encode = (value: string) => "x" + Array.from(utf8Encoder.encode(value), (byte) => byte.toString(16).padStart(2, "0")).join("");
	for (let index = 0; index < characters.length; index++) {
		tokens.add(encode(characters[index]!));
		if (index + 1 < characters.length) tokens.add(encode(characters[index]! + characters[index + 1]!));
	}
	return [...tokens].join(" ");
}

export function substringIndexFields(text: string): Readonly<{ searchText: string; shortTokens: string }> {
	// FTS5 trigram truncates input at NUL and SQLite replace() with char(0) is a
	// no-op, so replace NUL with a space in derived search text while leaving
	// visible post text untouched (spec section 3.9.1).
	const searchText = text.replaceAll("\u0000", " ").toLowerCase();
	return { searchText, shortTokens: shortSubstringTokens(searchText) };
}
