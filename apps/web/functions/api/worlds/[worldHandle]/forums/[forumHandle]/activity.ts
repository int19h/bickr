import { ok } from "@bickr/shared/api";
import { forumActivitySince, forumByHandle, forumLegacyActivitySince } from "@bickr/shared/social";
import { normalizeHandleParam } from "@bickr/shared/validation";
import { type AppEnv } from "../../../../_auth";
import { pageErrorResponse } from "../../../../_errors";

export const onRequestGet: PagesFunction<AppEnv, "worldHandle" | "forumHandle"> = async ({
	env,
	params,
	request,
}) => {
	try {
		const worldHandle = normalizeHandleParam(params.worldHandle, "World handle");
		const forumHandle = normalizeHandleParam(params.forumHandle, "Forum handle");
		const url = new URL(request.url);
		const since = parseSince(url.searchParams.get("since"));
		const forum = await forumByHandle(env.BICKR_KV, env.BICKR_D1, worldHandle, forumHandle);
		const checkedAt = new Date().toISOString();
		if (url.searchParams.get("paging") === "cursor") {
			const activity = await forumActivitySince(env.BICKR_D1, forum.id, since);
			return ok({
				activity: {
					changedThreadCount: activity.changedThreadCount,
					capped: activity.capped,
					...(activity.latestActivityAt ? { latestActivityAt: activity.latestActivityAt } : {}),
				},
				checkedAt,
			});
		}
		const legacy = await forumLegacyActivitySince(env.BICKR_D1, forum.id, since);
		return ok({
			activity: {
				newThreadCount: legacy.newThreadCount,
				updatedThreadCount: legacy.updatedThreadCount,
				...(legacy.latestActivityAt ? { latestActivityAt: legacy.latestActivityAt } : {}),
			},
			checkedAt,
		});
	} catch (error) {
		return pageErrorResponse(error, { pureRead: true });
	}
};

function parseSince(value: string | null): string {
	if (!value || Number.isNaN(Date.parse(value))) {
		return new Date(0).toISOString();
	}
	return new Date(Date.parse(value)).toISOString();
}
