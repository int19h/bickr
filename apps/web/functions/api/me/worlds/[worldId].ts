import { ok } from "@bickr/shared/api";
import { ownedWorldSummaryById } from "@bickr/shared/repository";
import { type AppEnv, requireUser } from "../../_auth";
import { pageErrorResponse } from "../../_errors";

export const onRequestGet: PagesFunction<AppEnv, "worldId"> = async ({ env, params, request }) => {
	try {
		const user = await requireUser(env, request);
		const rawWorldId = Array.isArray(params.worldId) ? params.worldId[0] : params.worldId;
		const worldId = typeof rawWorldId === "string" ? rawWorldId.trim() : "";
		if (!worldId) {
			return Response.json(
				{ ok: false, error: "not_found", message: "World was not found." },
				{ status: 404 },
			);
		}
		const world = await ownedWorldSummaryById(env.BICKR_KV, env.BICKR_D1, user.id, worldId);
		return ok({ world });
	} catch (error) {
		return pageErrorResponse(error);
	}
};
