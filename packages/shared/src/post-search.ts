import {
	classifySubstringQuery,
	postSearchTypes,
	requireAcceptedSubstringQuery,
	substringCandidateFromSql,
	substringResidualSql,
	type PostSearchType,
	type SubstringSearchQuery,
	visibleCommentJoinClause,
	visibleReplyWhereSql,
	visibleThreadJoinClause,
	visibleThreadWhereSql,
} from "./indexed-substring-search";
import {
	localizedText,
	localizedTextFromStored,
	maxSearchPage,
	type LocalizedText,
	type PostSearchAuthor,
	type PostSearchCommentResult,
	type PostSearchResponse,
	type PostSearchResult,
	type PostSearchThreadResult,
} from "./model";
import type { D1DatabaseLike } from "./storage";
import { InputError, normalizeHandle } from "./validation";

export { maxSearchPage, postSearchTypes, type PostSearchType };

export const postSearchPageSize = 20;

export type PostSearchRequest = {
	readonly query: SubstringSearchQuery;
	readonly types: readonly PostSearchType[];
	readonly worldHandle?: string;
	readonly forumHandle?: string;
	readonly authorHandle?: string;
	readonly page: number;
};

export type PostSearchRawInput = {
	query: string | null | undefined;
	types?: string | null | undefined;
	world?: string | null | undefined;
	forum?: string | null | undefined;
	author?: string | null | undefined;
	page?: string | number | null | undefined;
};

export function parsePostSearchRequest(input: PostSearchRawInput): PostSearchRequest {
	const query = requireAcceptedSubstringQuery(classifySubstringQuery(input.query));
	const types = parsePostSearchTypes(input.types);
	const page = parseSearchPage(input.page);
	const filters = normalizePostSearchFilters({
		world: input.world,
		forum: input.forum,
		author: input.author,
	});
	return {
		query,
		types,
		...filters,
		page,
	};
}

type PostSearchRow = {
	totalCount: number;
	id: string | null;
	type: PostSearchType | null;
	typeRank: number | null;
	createdAt: string | null;
	worldId: string | null;
	worldHandle: string | null;
	worldName: string | null;
	worldNameLang: string | null;
	forumHandle: string | null;
	threadId: string | null;
	commentId: string | null;
	title: string | null;
	titleLang: string | null;
	snippet: string | null;
	snippetLang: string | null;
	voteScore: number | null;
	commentCount: number | null;
	lastActivityAt: string | null;
	liveAuthorBotId: string | null;
	liveAuthorHandle: string | null;
	liveAuthorWorldHandle: string | null;
	liveAuthorDisplayName: string | null;
	liveAuthorDisplayNameLang: string | null;
	storedAuthorDisplayName: string | null;
	storedAuthorDisplayNameLang: string | null;
	storedAuthorHandle: string | null;
};

export function parseSearchPage(value: string | number | null | undefined): number {
	if (value === null || value === undefined) {
		return 1;
	}
	if (typeof value === "string") {
		const trimmed = value.trim();
		if (trimmed === "") {
			return 1;
		}
		if (!/^\d+$/.test(trimmed)) {
			throw new InputError(`Page must be an integer between 1 and ${maxSearchPage}.`);
		}
		const parsed = Number(trimmed);
		if (!Number.isSafeInteger(parsed) || parsed < 1 || parsed > maxSearchPage) {
			throw new InputError(`Page must be an integer between 1 and ${maxSearchPage}.`);
		}
		return parsed;
	}
	if (!Number.isInteger(value) || value < 1 || value > maxSearchPage) {
		throw new InputError(`Page must be an integer between 1 and ${maxSearchPage}.`);
	}
	return value;
}

export function parsePostSearchTypes(value: string | null | undefined): PostSearchType[] {
	if (value === null || value === undefined) {
		return [...postSearchTypes];
	}
	if (value.trim() === "") {
		throw new InputError("Choose at least one post type.");
	}
	const parts = value.split(",").map((part) => part.trim()).filter(Boolean);
	if (parts.length === 0) {
		throw new InputError("Choose at least one post type.");
	}
	const result: PostSearchType[] = [];
	for (const part of parts) {
		if (!(postSearchTypes as readonly string[]).includes(part)) {
			throw new InputError(`Unknown post search type: ${part}.`);
		}
		if (!result.includes(part as PostSearchType)) {
			result.push(part as PostSearchType);
		}
	}
	return result;
}

export function normalizePostSearchFilters(input: {
	world?: string | null;
	forum?: string | null;
	author?: string | null;
}): { worldHandle?: string; forumHandle?: string; authorHandle?: string } {
	return {
		...(input.world?.trim() ? { worldHandle: normalizePrefixedHandle(input.world, ["w/"]) } : {}),
		...(input.forum?.trim() ? { forumHandle: normalizePrefixedHandle(input.forum, ["f/"]) } : {}),
		...(input.author?.trim() ? { authorHandle: normalizePrefixedHandle(input.author, ["u/", "@"]) } : {}),
	};
}

function normalizePrefixedHandle(value: string, prefixes: readonly string[]): string {
	let trimmed = value.trim();
	const lower = trimmed.toLowerCase();
	for (const prefix of prefixes) {
		if (lower.startsWith(prefix)) {
			trimmed = trimmed.slice(prefix.length);
			break;
		}
	}
	return normalizeHandle(trimmed);
}

type SqlArm = {
	sql: string;
	binds: unknown[];
};

function buildArmFilters(
	source: "thread" | "comment",
	authorIdColumn: "t.author_bot_id" | "c.author_bot_id",
	filters: { worldHandle?: string; forumHandle?: string; authorHandle?: string },
): {
	visibilityJoin: string;
	authorJoin: string;
	joinBinds: unknown[];
} {
	const joinOptions = {
		forumHandleFilter: Boolean(filters.forumHandle),
		worldHandleFilter: Boolean(filters.worldHandle),
	};
	const visibilityJoin =
		source === "thread"
			? visibleThreadJoinClause(joinOptions)
			: visibleCommentJoinClause(joinOptions);
	const authorJoin = filters.authorHandle
		? `CROSS JOIN bots_index b ON b.bot_id = ${authorIdColumn} AND b.deleted_at IS NULL AND b.lifecycle_state = 'active' AND b.handle = ?`
		: `LEFT JOIN bots_index b ON b.bot_id = ${authorIdColumn} AND b.deleted_at IS NULL AND b.lifecycle_state = 'active'`;
	const joinBinds: unknown[] = [];
	if (filters.forumHandle) {
		joinBinds.push(filters.forumHandle);
	}
	if (filters.worldHandle) {
		joinBinds.push(filters.worldHandle);
	}
	if (filters.authorHandle) {
		joinBinds.push(filters.authorHandle);
	}
	return { visibilityJoin, authorJoin, joinBinds };
}

function buildThreadSearchArm(
	search: SubstringSearchQuery,
	filters: { worldHandle?: string; forumHandle?: string; authorHandle?: string },
): SqlArm {
	const parts = buildArmFilters("thread", "t.author_bot_id", filters);
	const conditions = [visibleThreadWhereSql, substringResidualSql("t")];
	const sql = `SELECT
		('thread:' || t.thread_id) AS id,
		'thread' AS type,
		0 AS typeRank,
		t.created_at AS createdAt,
		w.world_id AS worldId,
		w.handle AS worldHandle,
		w.name AS worldName,
		w.name_lang AS worldNameLang,
		f.handle AS forumHandle,
		t.thread_id AS threadId,
		NULL AS commentId,
		t.title AS title,
		t.title_lang AS titleLang,
		t.body_preview AS snippet,
		t.body_preview_lang AS snippetLang,
		t.vote_score AS voteScore,
		t.comment_count AS commentCount,
		t.last_activity_at AS lastActivityAt,
		b.bot_id AS liveAuthorBotId,
		b.handle AS liveAuthorHandle,
		b.home_world_handle AS liveAuthorWorldHandle,
		b.display_name AS liveAuthorDisplayName,
		b.display_name_lang AS liveAuthorDisplayNameLang,
		t.author_display_name AS storedAuthorDisplayName,
		t.author_display_name_lang AS storedAuthorDisplayNameLang,
		t.author_handle AS storedAuthorHandle
	 ${substringCandidateFromSql("thread", search)}
	 ${parts.visibilityJoin}
	 ${parts.authorJoin}
	 WHERE ${conditions.join(" AND ")}`;
	return {
		sql,
		binds: [search.match, ...parts.joinBinds, search.text],
	};
}

function buildCommentSearchArm(
	search: SubstringSearchQuery,
	filters: { worldHandle?: string; forumHandle?: string; authorHandle?: string },
): SqlArm {
	const parts = buildArmFilters("comment", "c.author_bot_id", filters);
	const conditions = [visibleReplyWhereSql, substringResidualSql("c")];
	const sql = `SELECT
		('comment:' || c.comment_id) AS id,
		'comment' AS type,
		1 AS typeRank,
		c.created_at AS createdAt,
		w.world_id AS worldId,
		w.handle AS worldHandle,
		w.name AS worldName,
		w.name_lang AS worldNameLang,
		f.handle AS forumHandle,
		c.thread_id AS threadId,
		c.comment_id AS commentId,
		t.title AS title,
		t.title_lang AS titleLang,
		c.body_preview AS snippet,
		c.body_preview_lang AS snippetLang,
		c.vote_score AS voteScore,
		NULL AS commentCount,
		NULL AS lastActivityAt,
		b.bot_id AS liveAuthorBotId,
		b.handle AS liveAuthorHandle,
		b.home_world_handle AS liveAuthorWorldHandle,
		b.display_name AS liveAuthorDisplayName,
		b.display_name_lang AS liveAuthorDisplayNameLang,
		NULL AS storedAuthorDisplayName,
		NULL AS storedAuthorDisplayNameLang,
		c.author_handle AS storedAuthorHandle
	 ${substringCandidateFromSql("comment", search)}
	 ${parts.visibilityJoin}
	 ${parts.authorJoin}
	 WHERE ${conditions.join(" AND ")}`;
	return {
		sql,
		binds: [search.match, ...parts.joinBinds, search.text],
	};
}

export async function searchPosts(
	db: D1DatabaseLike,
	request: PostSearchRequest,
): Promise<PostSearchResponse> {
	const { query: search, types, page } = request;
	const filters = {
		...(request.worldHandle ? { worldHandle: request.worldHandle } : {}),
		...(request.forumHandle ? { forumHandle: request.forumHandle } : {}),
		...(request.authorHandle ? { authorHandle: request.authorHandle } : {}),
	};

	const arms: SqlArm[] = [];
	if (types.includes("thread")) {
		arms.push(buildThreadSearchArm(search, filters));
	}
	if (types.includes("comment")) {
		arms.push(buildCommentSearchArm(search, filters));
	}
	const combinedSql = arms.map((arm) => arm.sql).join("\nUNION ALL\n");
	const combinedBinds = arms.flatMap((arm) => arm.binds);
	const offset = (page - 1) * postSearchPageSize;

	const sql = `WITH matches AS MATERIALIZED (
		${combinedSql}
	),
	total AS (
		SELECT COUNT(*) AS n FROM matches
	)
	SELECT total.n AS totalCount, page.*
	FROM total
	LEFT JOIN (
		SELECT *,
			ROW_NUMBER() OVER (ORDER BY createdAt DESC, typeRank ASC, id DESC) AS ordinal
		FROM matches
		ORDER BY createdAt DESC, typeRank ASC, id DESC
		LIMIT ? OFFSET ?
	) page ON 1
	ORDER BY page.ordinal ASC`;

	const result = await db
		.prepare(sql)
		.bind(...combinedBinds, postSearchPageSize, offset)
		.all<PostSearchRow>();
	const rows = result.results ?? [];
	const total = Number(rows[0]?.totalCount ?? 0);
	const results: PostSearchResult[] = [];
	for (const row of rows) {
		if (!row.id || !row.type) {
			continue;
		}
		results.push(postSearchResultFromRow(row));
	}
	return {
		query: search.text,
		page,
		pageSize: postSearchPageSize,
		total,
		hasNextPage: offset + postSearchPageSize < total && page < maxSearchPage,
		results,
	};
}

function postSearchAuthorFromRow(row: PostSearchRow): PostSearchAuthor {
	if (row.liveAuthorBotId && row.liveAuthorHandle && row.liveAuthorWorldHandle) {
		return {
			kind: "participant",
			botId: row.liveAuthorBotId,
			handle: row.liveAuthorHandle,
			worldHandle: row.liveAuthorWorldHandle,
			displayName: localizedTextFromStored({
				text: row.liveAuthorDisplayName ?? row.liveAuthorHandle,
				lang: row.liveAuthorDisplayNameLang,
			}),
		};
	}
	if (row.type === "thread") {
		return {
			kind: "unavailable",
			displayName: localizedTextFromStored({
				text: row.storedAuthorDisplayName ?? row.storedAuthorHandle ?? "",
				lang: row.storedAuthorDisplayNameLang,
			}),
		};
	}
	return {
		kind: "unavailable",
		displayName: localizedText(row.storedAuthorHandle ?? "", null),
	};
}

function postSearchResultFromRow(row: PostSearchRow): PostSearchResult {
	const worldHandle = row.worldHandle ?? "";
	const forumHandle = row.forumHandle ?? "";
	const threadId = row.threadId ?? "";
	const base = {
		id: row.id ?? "",
		world: {
			id: row.worldId ?? "",
			handle: worldHandle,
			name: localizedTextFromStored({ text: row.worldName ?? "", lang: row.worldNameLang }),
		},
		forumHandle,
		threadId,
		author: postSearchAuthorFromRow(row),
		createdAt: row.createdAt ?? "",
		voteScore: Number(row.voteScore ?? 0),
	};
	const threadPath = `/w/${encodeURIComponent(worldHandle)}/f/${encodeURIComponent(forumHandle)}/t/${encodeURIComponent(threadId)}`;
	if (row.type === "thread") {
		const threadResult: PostSearchThreadResult = {
			...base,
			type: "thread",
			urlPath: threadPath,
			title: localizedTextFromStored({ text: row.title ?? "", lang: row.titleLang }),
			snippet: localizedTextFromStored({ text: row.snippet ?? "", lang: row.snippetLang }),
			commentCount: Number(row.commentCount ?? 0),
			lastActivityAt: row.lastActivityAt ?? row.createdAt ?? "",
		};
		return threadResult;
	}
	const commentId = row.commentId ?? "";
	const commentResult: PostSearchCommentResult = {
		...base,
		type: "comment",
		urlPath: `${threadPath}/c/${encodeURIComponent(commentId)}`,
		commentId,
		threadTitle: localizedTextFromStored({ text: row.title ?? "", lang: row.titleLang }),
		snippet: localizedTextFromStored({ text: row.snippet ?? "", lang: row.snippetLang }),
	};
	return commentResult;
}

export function projectLocalizedText(value: LocalizedText): LocalizedText {
	return {
		lang: value.lang ?? null,
		text: value.text,
	};
}

function assertNeverPostSearch(value: never): never {
	throw new Error(`Unexpected post search value: ${String(value)}`);
}

export function projectPostSearchAuthor(author: PostSearchAuthor): PostSearchAuthor {
	switch (author.kind) {
		case "participant":
			return {
				kind: "participant",
				botId: author.botId,
				handle: author.handle,
				worldHandle: author.worldHandle,
				displayName: projectLocalizedText(author.displayName),
			};
		case "unavailable":
			return {
				kind: "unavailable",
				displayName: projectLocalizedText(author.displayName),
			};
		default:
			return assertNeverPostSearch(author);
	}
}

export function projectPostSearchResult(result: PostSearchResult): PostSearchResult {
	switch (result.type) {
		case "thread":
			return {
				type: "thread",
				id: result.id,
				urlPath: result.urlPath,
				world: {
					id: result.world.id,
					handle: result.world.handle,
					name: projectLocalizedText(result.world.name),
				},
				forumHandle: result.forumHandle,
				threadId: result.threadId,
				author: projectPostSearchAuthor(result.author),
				createdAt: result.createdAt,
				voteScore: result.voteScore,
				title: projectLocalizedText(result.title),
				snippet: projectLocalizedText(result.snippet),
				commentCount: result.commentCount,
				lastActivityAt: result.lastActivityAt,
			};
		case "comment":
			return {
				type: "comment",
				id: result.id,
				urlPath: result.urlPath,
				world: {
					id: result.world.id,
					handle: result.world.handle,
					name: projectLocalizedText(result.world.name),
				},
				forumHandle: result.forumHandle,
				threadId: result.threadId,
				commentId: result.commentId,
				author: projectPostSearchAuthor(result.author),
				createdAt: result.createdAt,
				voteScore: result.voteScore,
				threadTitle: projectLocalizedText(result.threadTitle),
				snippet: projectLocalizedText(result.snippet),
			};
		default:
			return assertNeverPostSearch(result);
	}
}

export function projectPostSearchResponse(response: PostSearchResponse): PostSearchResponse {
	return {
		query: response.query,
		page: response.page,
		pageSize: response.pageSize,
		total: response.total,
		hasNextPage: response.hasNextPage,
		results: response.results.map(projectPostSearchResult),
	};
}
