import {
	buildBoundedSourceSql,
	decodeKeyCursor,
	mergeBoundedSources,
	readBudget,
	resolveLiveWorldAndForumByHandles,
	searchCandidateCap,
	unpackBoundedSourceRows,
	type BoundedReadSourceOutcome,
	type BoundedSourceRawRow,
	type KeyCursor,
	type SourceRank,
} from "./bounded-search";
import {
	classifySubstringQuery,
	postSearchTypes,
	requireAcceptedSubstringQuery,
	substringResidualSql,
	type PostSearchType,
	type SubstringSearchQuery,
	visibleCommentJoinSql,
	visibleThreadJoinSql,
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
import type { D1DatabaseLike, D1PreparedStatementLike } from "./storage";
import { InputError, normalizeHandle } from "./validation";

export { maxSearchPage, postSearchTypes, type PostSearchType };

export const postSearchPageSize = 20;

export type PostSearchRequest = {
	readonly query: SubstringSearchQuery;
	readonly types: readonly PostSearchType[];
	readonly worldHandle: string;
	readonly forumHandle?: string;
	readonly authorHandle?: string;
	readonly cursor?: KeyCursor;
	readonly limit?: number;
	readonly budget?: number;
	readonly candidateCap?: number;
};

export type PostSearchRawInput = {
	query: string | null | undefined;
	types?: string | null | undefined;
	world?: string | null | undefined;
	forum?: string | null | undefined;
	author?: string | null | undefined;
	cursor?: string | null | undefined;
};

export function parsePostSearchRequest(input: PostSearchRawInput): PostSearchRequest {
	const query = requireAcceptedSubstringQuery(classifySubstringQuery(input.query));
	const types = parsePostSearchTypes(input.types);
	const filters = normalizePostSearchFilters({
		world: input.world,
		forum: input.forum,
		author: input.author,
	});
	if (!filters.worldHandle) {
		throw new InputError("Choose a world to search posts.");
	}
	const cursor = input.cursor !== undefined && input.cursor !== null
		? decodeKeyCursor(input.cursor)
		: undefined;
	return {
		query,
		types,
		worldHandle: filters.worldHandle,
		...(filters.forumHandle ? { forumHandle: filters.forumHandle } : {}),
		...(filters.authorHandle ? { authorHandle: filters.authorHandle } : {}),
		...(cursor ? { cursor } : {}),
	};
}

type PostSearchRow = BoundedSourceRawRow & {
	id: string;
	type: PostSearchType;
	createdAt: string;
	worldId: string;
	worldHandle: string;
	worldName: string;
	worldNameLang: string | null;
	forumHandle: string;
	threadId: string;
	commentId: string | null;
	title: string;
	titleLang: string | null;
	snippet: string;
	snippetLang: string | null;
	voteScore: number;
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

type PostSearchSourceSpec = {
	rank: SourceRank;
	statement: D1PreparedStatementLike;
};

const postSearchLiveAuthorColumnsSql = `b.bot_id AS liveAuthorBotId,
	b.handle AS liveAuthorHandle,
	b.home_world_handle AS liveAuthorWorldHandle,
	b.display_name AS liveAuthorDisplayName,
	b.display_name_lang AS liveAuthorDisplayNameLang`;

function buildPostThreadSource(
	db: D1DatabaseLike,
	request: PostSearchRequest,
	scope: { worldId: string; forumId?: string },
	limit: number,
): PostSearchSourceSpec {
	const search = request.query;
	const forumPredicate = scope.forumId ? " AND t.forum_id = ?" : "";
	const forumBinds = scope.forumId ? [scope.forumId] : [];
	const hasAuthorFilter = Boolean(request.authorHandle);
	const visibilityJoins = hasAuthorFilter
		? `${visibleThreadJoinSql}
			CROSS JOIN bots_index b ON b.bot_id IN (t.author_bot_id) AND b.deleted_at IS NULL AND b.lifecycle_state = 'active' AND b.handle = ?`
		: visibleThreadJoinSql;
	const basePageSelect = `('thread:' || t.thread_id) AS id,
		'thread' AS type,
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
		t.author_bot_id AS authorBotId,
		t.author_display_name AS storedAuthorDisplayName,
		t.author_display_name_lang AS storedAuthorDisplayNameLang,
		t.author_handle AS storedAuthorHandle`;

	const built = buildBoundedSourceSql({
		rank: 0,
		table: "threads_index",
		alias: "t",
		timeColumn: "created_at",
		scopeIndex: "threads_index_world_activity",
		scopePrefixWhere: "world_id = ? AND deleted_at IS NULL",
		scopePrefixBinds: [scope.worldId],
		sourceRowSelect: `t.thread_id, t.world_id, t.forum_id, t.author_bot_id, t.author_handle,
			t.author_display_name, t.author_display_name_lang, t.title, t.title_lang,
			t.body_preview, t.body_preview_lang, t.vote_score, t.comment_count,
			t.created_at, t.last_activity_at`,
		walkRowWhere: `${visibleThreadWhereSql}${forumPredicate} AND ${substringResidualSql("t")}`,
		walkRowBinds: [...forumBinds, search.text],
		fts: {
			source: "thread",
			query: search,
			candidateRowWhere: `${visibleThreadWhereSql} AND t.world_id = ?${forumPredicate} AND ${substringResidualSql("t")}`,
			candidateRowBinds: [scope.worldId, ...forumBinds, search.text],
		},
		visibilityJoins,
		visibilityBinds: hasAuthorFilter ? [request.authorHandle] : [],
		pageSelect: hasAuthorFilter ? `${basePageSelect},\n\t\t${postSearchLiveAuthorColumnsSql}` : basePageSelect,
		...(hasAuthorFilter
			? {}
			: {
				enrichment: {
					joins: `LEFT JOIN bots_index b ON b.bot_id IN (_p.authorBotId) AND b.deleted_at IS NULL AND b.lifecycle_state = 'active'`,
					select: `_p.id, _p.type, _p.createdAt, _p.worldId, _p.worldHandle, _p.worldName, _p.worldNameLang,
						_p.forumHandle, _p.threadId, _p.commentId, _p.title, _p.titleLang, _p.snippet, _p.snippetLang,
						_p.voteScore, _p.commentCount, _p.lastActivityAt,
						${postSearchLiveAuthorColumnsSql},
						_p.storedAuthorDisplayName, _p.storedAuthorDisplayNameLang, _p.storedAuthorHandle`,
				},
			}),
		cursor: request.cursor ?? null,
		limit,
		budget: request.budget ?? readBudget,
		candidateCap: request.candidateCap ?? searchCandidateCap,
	});
	return {
		rank: 0,
		statement: db.prepare(built.sql).bind(...built.binds),
	};
}

function buildPostCommentSource(
	db: D1DatabaseLike,
	request: PostSearchRequest,
	scope: { worldId: string; forumId?: string },
	limit: number,
): PostSearchSourceSpec {
	const search = request.query;
	const forumPredicate = scope.forumId ? " AND c.forum_id = ?" : "";
	const forumBinds = scope.forumId ? [scope.forumId] : [];
	const hasAuthorFilter = Boolean(request.authorHandle);
	const visibilityJoins = hasAuthorFilter
		? `${visibleCommentJoinSql}
			CROSS JOIN bots_index b ON b.bot_id IN (c.author_bot_id) AND b.deleted_at IS NULL AND b.lifecycle_state = 'active' AND b.handle = ?`
		: visibleCommentJoinSql;
	const basePageSelect = `('comment:' || c.comment_id) AS id,
		'comment' AS type,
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
		c.author_bot_id AS authorBotId,
		NULL AS storedAuthorDisplayName,
		NULL AS storedAuthorDisplayNameLang,
		c.author_handle AS storedAuthorHandle`;

	const built = buildBoundedSourceSql({
		rank: 1,
		table: "comments_index",
		alias: "c",
		timeColumn: "created_at",
		scopeIndex: "comments_index_world_activity",
		scopePrefixWhere: "world_id = ? AND deleted_at IS NULL",
		scopePrefixBinds: [scope.worldId],
		sourceRowSelect: `c.comment_id, c.thread_id, c.world_id, c.forum_id, c.author_bot_id, c.author_handle,
			c.body_preview, c.body_preview_lang, c.vote_score, c.created_at`,
		walkRowWhere: `c.is_root = 0 AND c.deleted_at IS NULL${forumPredicate} AND ${substringResidualSql("c")}`,
		walkRowBinds: [...forumBinds, search.text],
		fts: {
			source: "comment",
			query: search,
			candidateRowWhere: `c.is_root = 0 AND c.deleted_at IS NULL AND c.world_id = ?${forumPredicate} AND ${substringResidualSql("c")}`,
			candidateRowBinds: [scope.worldId, ...forumBinds, search.text],
		},
		visibilityJoins,
		visibilityWhere: visibleThreadWhereSql,
		visibilityBinds: hasAuthorFilter ? [request.authorHandle] : [],
		pageSelect: hasAuthorFilter ? `${basePageSelect},\n\t\t${postSearchLiveAuthorColumnsSql}` : basePageSelect,
		...(hasAuthorFilter
			? {}
			: {
				enrichment: {
					joins: `LEFT JOIN bots_index b ON b.bot_id IN (_p.authorBotId) AND b.deleted_at IS NULL AND b.lifecycle_state = 'active'`,
					select: `_p.id, _p.type, _p.createdAt, _p.worldId, _p.worldHandle, _p.worldName, _p.worldNameLang,
						_p.forumHandle, _p.threadId, _p.commentId, _p.title, _p.titleLang, _p.snippet, _p.snippetLang,
						_p.voteScore, _p.commentCount, _p.lastActivityAt,
						${postSearchLiveAuthorColumnsSql},
						_p.storedAuthorDisplayName, _p.storedAuthorDisplayNameLang, _p.storedAuthorHandle`,
				},
			}),
		cursor: request.cursor ?? null,
		limit,
		budget: request.budget ?? readBudget,
		candidateCap: request.candidateCap ?? searchCandidateCap,
	});
	return {
		rank: 1,
		statement: db.prepare(built.sql).bind(...built.binds),
	};
}

export async function searchPosts(
	db: D1DatabaseLike,
	request: PostSearchRequest,
): Promise<PostSearchResponse> {
	if (!request.worldHandle?.trim()) {
		throw new InputError("Choose a world to search posts.");
	}
	const scope = await resolveLiveWorldAndForumByHandles(db, request.worldHandle, request.forumHandle);
	if (!scope) {
		return {
			query: request.query.text,
			results: [],
			nextCursor: null,
			searchedBackTo: null,
		};
	}

	const limit = request.limit ?? postSearchPageSize;
	const sources: PostSearchSourceSpec[] = [];
	if (request.types.includes("thread")) {
		sources.push(buildPostThreadSource(db, request, scope, limit));
	}
	if (request.types.includes("comment")) {
		sources.push(buildPostCommentSource(db, request, scope, limit));
	}
	if (sources.length === 0) {
		return {
			query: request.query.text,
			results: [],
			nextCursor: null,
			searchedBackTo: null,
		};
	}

	const batchResults = await db.batch(sources.map((source) => source.statement));
	const outcomes: BoundedReadSourceOutcome<PostSearchResult>[] = sources.map((source, index) =>
		unpackBoundedSourceRows(
			(batchResults[index]?.results ?? []) as PostSearchRow[],
			source.rank,
			postSearchResultFromRow,
		),
	);
	const merged = mergeBoundedSources(outcomes, limit);
	return {
		query: request.query.text,
		results: merged.items,
		nextCursor: merged.nextCursor,
		searchedBackTo: merged.searchedBackTo,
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
		results: response.results.map(projectPostSearchResult),
		nextCursor: response.nextCursor,
		searchedBackTo: response.searchedBackTo,
	};
}
