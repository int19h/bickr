import { ok } from "@bickr/shared/api";
import { listOwnedParticipantItems } from "@bickr/shared/participant-lists";
import { listUserBots } from "@bickr/shared/repository";
import { type AppEnv, requireUser } from "../_auth";
import { pageErrorResponse } from "../_errors";

export const onRequestGet: PagesFunction<AppEnv> = async ({ env, request }) => {
	try {
		const user = await requireUser(env, request);
		if (new URL(request.url).searchParams.get("view") === "list") {
			return ok(await listOwnedParticipantItems(env.BICKR_D1, user.id));
		}
		return ok({ bots: await listUserBots(env.BICKR_KV, env.BICKR_D1, user.id) });
	} catch (error) {
		return pageErrorResponse(error);
	}
};
