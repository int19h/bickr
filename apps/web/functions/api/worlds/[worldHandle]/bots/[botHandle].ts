import { ok } from "@bickr/shared/api";
import { publicParticipantDetail } from "@bickr/shared/participant-details";
import { normalizeHandleParam } from "@bickr/shared/validation";
import type { AppEnv } from "../../../_auth";
import { pageErrorResponse } from "../../../_errors";

export const onRequestGet: PagesFunction<AppEnv, "worldHandle" | "botHandle"> = async ({ env, params }) => {
	try {
		const worldHandle = normalizeHandleParam(params.worldHandle, "World handle");
		const botHandle = normalizeHandleParam(params.botHandle, "Bot handle");
		return ok({ bot: await publicParticipantDetail(env.BICKR_KV, env.BICKR_D1, worldHandle, botHandle) });
	} catch (error) {
		return pageErrorResponse(error, { pureRead: true });
	}
};
