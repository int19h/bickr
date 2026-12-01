import { ok } from "@bickr/shared/api";
import { classifySubstringQuery, requiredSubstringSearchQuery } from "@bickr/shared/indexed-substring-search";
import type { ForumDocument, ForumSummary } from "@bickr/shared/model";
import { forumByHandle, listThreadsPageWithReadState } from "@bickr/shared/social";
import { threadSettingsHasValues } from "@bickr/shared/thread-policy";
import { normalizeHandleParam } from "@bickr/shared/validation";
import { currentUser, type AppEnv } from "../../../../_auth";
import { pageErrorResponse } from "../../../../_errors";
import { boundedLimit, requireCursorPaging } from "../../../../_query";

function projectForumSummary(forum: ForumDocument): ForumSummary {
	return {
		id: forum.id,
		worldId: forum.worldId,
		worldHandle: forum.worldHandle,
		handle: forum.handle,
		language: forum.language,
		description: forum.description,
		createdByUserId: forum.createdByUserId,
		...(forum.personalBotId ? { personalBotId: forum.personalBotId } : {}),
		...(threadSettingsHasValues(forum.threadSettings) ? { threadSettings: forum.threadSettings } : {}),
		readOnly: forum.readOnly,
		createdAt: forum.createdAt,
		updatedAt: forum.updatedAt,
	};
}

export const onRequestGet: PagesFunction<AppEnv, "worldHandle" | "forumHandle"> = async ({
	env,
	params,
	request,
}) => {
	try {
		const url = new URL(request.url);
		requireCursorPaging(url);
		const worldHandle = normalizeHandleParam(params.worldHandle, "World handle");
		const forumHandle = normalizeHandleParam(params.forumHandle, "Forum handle");
		const sort = url.searchParams.get("sort") === "hot" ? "hot" : "recent";
		const limit = boundedLimit(url.searchParams.get("limit"), 40, 100);
		const cursor = url.searchParams.get("cursor");
		const search = requiredSubstringSearchQuery(classifySubstringQuery(url.searchParams.get("q")));

		const forum = await forumByHandle(env.BICKR_KV, env.BICKR_D1, worldHandle, forumHandle);
		const loadedAt = new Date().toISOString();
		const user = await currentUser(env, request);
		const { threads, nextCursor, searchedBackTo } = await listThreadsPageWithReadState(
			env.BICKR_D1,
			forum.id,
			user?.id ?? null,
			{
				sort,
				limit,
				cursor,
				now: loadedAt,
				search,
			},
		);
		return ok({
			forum: projectForumSummary(forum),
			threads,
			loadedAt,
			...(nextCursor !== undefined ? { nextCursor } : {}),
			...(searchedBackTo !== undefined ? { searchedBackTo } : {}),
		});
	} catch (error) {
		return pageErrorResponse(error, { pureRead: true });
	}
};
