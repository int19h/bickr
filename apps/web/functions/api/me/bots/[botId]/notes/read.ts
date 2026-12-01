import { type AppEnv, requireCompleteUser } from "../../../../_auth";
import { pageErrorResponse } from "../../../../_errors";
import { serviceRequest } from "../../../../_proxy";

export const onRequestPost: PagesFunction<AppEnv, "botId"> = async ({ env, request, params }) => {
	try {
		const user = await requireCompleteUser(env, request);
		const botId = Array.isArray(params.botId) ? params.botId[0] : params.botId;
		return await env.AGENT_RUNTIME.fetch(serviceRequest(env, request, `/bots/${encodeURIComponent(botId)}/notes/read`, user.id, await request.text()));
	} catch (error) {
		return pageErrorResponse(error, { pureRead: true });
	}
};
