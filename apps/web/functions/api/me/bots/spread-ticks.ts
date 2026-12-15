import { type AppEnv, requireCompleteUser } from "../../_auth";
import { pageErrorResponse } from "../../_errors";
import { forwardServiceJsonRequest, shortMutationReplySuffix } from "../../_proxy";

export const onRequestPost: PagesFunction<AppEnv> = async ({ env, request }) => {
	try {
		const user = await requireCompleteUser(env, request);
		return await forwardServiceJsonRequest(
			env.AGENT_RUNTIME,
			env,
			request,
			`/users/${encodeURIComponent(user.id)}/bots/spread-ticks${shortMutationReplySuffix(request)}`,
			user.id,
		);
	} catch (error) {
		return pageErrorResponse(error);
	}
};
