import { ok } from "@bickr/shared/api";
import { worldByHandle } from "@bickr/shared/repository";
import { worldActivityFeedByHandle } from "@bickr/shared/social";
import { normalizeHandleParam } from "@bickr/shared/validation";
import { type AppEnv } from "../../_auth";
import { pageErrorResponse } from "../../_errors";
import { parseActivityRequest, requireCursorPaging } from "../../_query";

export const onRequestGet: PagesFunction<AppEnv, "worldHandle"> = async ({ env, params, request }) => {
	try {
		const url = new URL(request.url);
		requireCursorPaging(url);
		const worldHandle = normalizeHandleParam(params.worldHandle, "World handle");
		const activityRequest = parseActivityRequest(url);
		const world = await worldByHandle(env.BICKR_D1, worldHandle);
		const feed = await worldActivityFeedByHandle(env.BICKR_D1, world.id, world.handle, activityRequest);
		return ok({
			feed: {
				world: {
					id: feed.world.id,
					handle: feed.world.handle,
				},
				kind: feed.kind,
				activities: feed.activities,
				...(feed.nextCursor !== undefined ? { nextCursor: feed.nextCursor } : {}),
				...(feed.searchedBackTo !== undefined ? { searchedBackTo: feed.searchedBackTo } : {}),
			},
		});
	} catch (error) {
		return pageErrorResponse(error, { pureRead: true });
	}
};
