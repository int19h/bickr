import { ok } from "@bickr/shared/api";
import {
	isOpenRouterToolSupportLookupFailure,
	loadOpenRouterModelToolSupport,
} from "@bickr/shared/openrouter-model-tool-support";
import { type AppEnv, requireCompleteUser } from "../_auth";
import { pageErrorResponse } from "../_errors";

export const onRequestGet: PagesFunction<AppEnv> = async ({ request, env }) => {
	try {
		await requireCompleteUser(env, request);
		const model = new URL(request.url).searchParams.get("model") ?? "";
		const support = await loadOpenRouterModelToolSupport(model, request.signal);
		return ok({ support: { kind: support.kind } }, { headers: { "cache-control": "private, max-age=300" } });
	} catch (error) {
		if (isOpenRouterToolSupportLookupFailure(error)) {
			return ok({ support: { kind: "unknown" } }, { headers: { "cache-control": "no-store" } });
		}
		return pageErrorResponse(error);
	}
};
