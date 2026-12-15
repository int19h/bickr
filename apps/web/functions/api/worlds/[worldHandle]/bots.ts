import { normalizeHandleParam } from "@bickr/shared/validation";
import { ok } from "@bickr/shared/api";
import { listWorldParticipantItems } from "@bickr/shared/participant-lists";
import type { PublicBotSummary } from "@bickr/shared/model";
import { listWorldBotsWithWorldId } from "@bickr/shared/repository";
import { type AppEnv, requireCompleteUser } from "../../_auth";
import { pageErrorResponse } from "../../_errors";
import { forwardServiceJsonRequest } from "../../_proxy";

// Temporary compatibility adapter for released clients (CLI released-502ce320
// and already-open pre-fix browser sessions) that dereference
// `bot.inferenceSettings` on the default HTTP world bot list. Always returns a
// fresh empty object and never copies any settings or model data. Kept strictly
// outside `PublicBotSummary`, groups, human profiles, and MCP; remove after
// retiring pre-fix clients via the client-version cutover.
type LegacyWorldBotListItem = Omit<PublicBotSummary, "inferenceSettings"> & {
	inferenceSettings: Record<string, never>;
};

function legacyWorldBotListItem(
	bot: PublicBotSummary,
): LegacyWorldBotListItem {
	return {
		...bot,
		inferenceSettings: {},
	};
}

export const onRequestGet: PagesFunction<AppEnv, "worldHandle"> = async ({ env, params, request }) => {
	try {
		const worldHandle = normalizeHandleParam(params.worldHandle, "World handle");
		if (new URL(request.url).searchParams.get("view") === "list") {
			return ok(await listWorldParticipantItems(env.BICKR_D1, worldHandle));
		}
		const { worldId, bots } = await listWorldBotsWithWorldId(env.BICKR_KV, env.BICKR_D1, worldHandle);
		return ok({ worldId, bots: bots.map(legacyWorldBotListItem) });
	} catch (error) {
		return pageErrorResponse(error);
	}
};

export const onRequestPost: PagesFunction<AppEnv, "worldHandle"> = async ({ env, request, params }) => {
	try {
		const user = await requireCompleteUser(env, request);
		const worldHandle = normalizeHandleParam(params.worldHandle, "World handle");
		return await forwardServiceJsonRequest(
			env.AGENT_RUNTIME,
			env,
			request,
			`/users/${encodeURIComponent(user.id)}/worlds/${encodeURIComponent(worldHandle)}/bots`,
			user.id,
		);
	} catch (error) {
		return pageErrorResponse(error);
	}
};
