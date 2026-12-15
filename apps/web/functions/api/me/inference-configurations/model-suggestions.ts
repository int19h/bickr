import { ok } from "@bickr/shared/api";
import { listOwnerModelSuggestions } from "@bickr/shared/inference-configuration-repository";
import { type AppEnv, requireUser } from "../../_auth";
import { pageErrorResponse } from "../../_errors";

export const onRequestGet: PagesFunction<AppEnv> = async ({ env, request }) => {
	try {
		const user = await requireUser(env, request);
		return ok({ models: await listOwnerModelSuggestions(env.BICKR_D1, user.id) });
	} catch (error) {
		return pageErrorResponse(error, { pureRead: true });
	}
};
