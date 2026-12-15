import { ok } from "@bickr/shared/api";
import { listParticipantGroups } from "@bickr/shared/participant-lists";
import type { BotGroupList } from "@bickr/shared/model";
import { listBotGroupsWithWorldId } from "@bickr/shared/repository";
import { normalizeHandleParam } from "@bickr/shared/validation";
import { type AppEnv, requireCompleteUser } from "../../_auth";
import { pageErrorResponse } from "../../_errors";
import { serviceRequest, shortMutationReplySuffix } from "../../_proxy";

export const onRequestGet: PagesFunction<AppEnv, "worldHandle"> = async ({ env, request, params }) => {
	try {
		const user = await requireCompleteUser(env, request);
		const worldHandle = normalizeHandleParam(params.worldHandle, "World handle");
		if (new URL(request.url).searchParams.get("view") === "list") {
			return participantGroupListResponse(await listParticipantGroups(env.BICKR_D1, worldHandle, user.id));
		}
		return ok(await listBotGroupsWithWorldId(env.BICKR_KV, env.BICKR_D1, worldHandle, user.id));
	} catch (error) {
		return pageErrorResponse(error);
	}
};

export function participantGroupListResponse(list: BotGroupList): Response {
	// All caps have passed. Encode one item at a time because generated titles
	// and membership arrays can make the complete JSON body several megabytes.
	const chunks = participantGroupListJson(list);
	const encoder = new TextEncoder();
	return new Response(new ReadableStream<Uint8Array>({
		pull(controller) {
			const chunk = chunks.next();
			if (chunk.done) controller.close();
			else controller.enqueue(encoder.encode(chunk.value));
		},
	}), {
		headers: { "content-type": "application/json", "cache-control": "no-store" },
	});
}

function* participantGroupListJson({ worldId, groups, members }: BotGroupList): Generator<string> {
	yield `{"ok":true,"data":{"worldId":${JSON.stringify(worldId)},"groups":[`;
	for (const [index, group] of groups.entries()) yield (index ? "," : "") + JSON.stringify(group);
	yield '],"members":[';
	for (const [index, member] of members.entries()) yield (index ? "," : "") + JSON.stringify(member);
	yield "]}}";
}

export const onRequestPost: PagesFunction<AppEnv, "worldHandle"> = async ({ env, request, params }) => {
	try {
		const user = await requireCompleteUser(env, request);
		const worldHandle = normalizeHandleParam(params.worldHandle, "World handle");
		return await env.AGENT_RUNTIME.fetch(serviceRequest(env, request, `/users/${encodeURIComponent(user.id)}/worlds/${encodeURIComponent(worldHandle)}/groups${shortMutationReplySuffix(request)}`, user.id, await request.text()));
	} catch (error) {
		return pageErrorResponse(error);
	}
};
