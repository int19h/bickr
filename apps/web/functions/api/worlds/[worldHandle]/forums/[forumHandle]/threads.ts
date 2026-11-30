import { ok } from "@bickr/shared/api";
import { classifySubstringQuery, requiredSubstringSearchQuery } from "@bickr/shared/indexed-substring-search";
import { forumByHandle, listThreadsPageWithReadState } from "@bickr/shared/social";
import { normalizeHandleParam } from "@bickr/shared/validation";
import { currentUser, type AppEnv } from "../../../../_auth";
import { pageErrorResponse } from "../../../../_errors";
import { boundedLimit } from "../../../../_query";

export const onRequestGet: PagesFunction<AppEnv, "worldHandle" | "forumHandle"> = async ({
	env,
	params,
	request,
}) => {
	try {
		const worldHandle = normalizeHandleParam(params.worldHandle, "World handle");
		const forumHandle = normalizeHandleParam(params.forumHandle, "Forum handle");
		const url = new URL(request.url);
		const sort = url.searchParams.get("sort") === "hot" ? "hot" : "recent";
		const limit = boundedLimit(url.searchParams.get("limit"), 40, 500);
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
			forum,
			threads,
			loadedAt,
			nextCursor,
			searchedBackTo,
		});
	} catch (error) {
		return pageErrorResponse(error);
	}
};
