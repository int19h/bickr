import { ok } from "@bickr/shared/api";
import { listOwnedWorldDocuments } from "@bickr/shared/repository";
import { type AppEnv, requireUser } from "../_auth";
import { pageErrorResponse } from "../_errors";
import { boundedLimit } from "../_query";

export const onRequestGet: PagesFunction<AppEnv> = async ({ env, request }) => {
	try {
		const user = await requireUser(env, request);
		const url = new URL(request.url);
		const limit = boundedLimit(url.searchParams.get("limit"), 50, 100);
		const cursor = url.searchParams.get("cursor");
		const page = await listOwnedWorldDocuments(env.BICKR_KV, env.BICKR_D1, user.id, {
			limit,
			...(cursor !== null ? { cursor } : {}),
		});
		return ok({
			worlds: page.worlds,
			...(page.nextCursor !== null ? { nextCursor: page.nextCursor } : {}),
		});
	} catch (error) {
		return pageErrorResponse(error);
	}
};
