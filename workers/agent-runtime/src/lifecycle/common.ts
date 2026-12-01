import {
	addInternalServiceAuthHeader,
	decodeInternalServiceResponse,
	internalServiceUrl,
	projectForumSummary,
} from "@bickr/shared/internal-service";
import { RepositoryError } from "@bickr/shared/repository";
import type { AgentRuntimeRouteEnv, UserBotsCoordinatorContext } from "./types";

export async function scheduleUserLifecycleAlarm(coordinator: UserBotsCoordinatorContext): Promise<void> {
	await coordinator.storage?.setAlarm(Date.now() + 5_000);
}

export async function requestCoordinatorGovernanceDeletion(
	env: Partial<Pick<AgentRuntimeRouteEnv, "FORUM_COORDINATOR_SERVICE" | "INTERNAL_SERVICE_SECRET">>,
	path: string,
	userId: string,
	expected?: { forumId?: string; worldHandle?: string },
): Promise<void> {
	if (!env.FORUM_COORDINATOR_SERVICE) {
		throw new RepositoryError("server_error", "Forum coordinator service is unavailable.", 500);
	}
	const headers = new Headers({ "x-bickr-user-id": userId });
	addInternalServiceAuthHeader(headers, env.INTERNAL_SERVICE_SECRET);
	const response = await env.FORUM_COORDINATOR_SERVICE.fetch(
		new Request(internalServiceUrl(path), { method: "DELETE", headers }),
	);
	await decodeInternalServiceResponse(
		response,
		"Governance deletion coordinator request failed.",
		{
			parseData: (data) => {
				if (!data || typeof data !== "object" || Array.isArray(data)) {
					return null;
				}
				const forum = projectForumSummary((data as { forum?: unknown }).forum);
				if (!forum) {
					return null;
				}
				if (expected?.forumId && forum.id !== expected.forumId) {
					return null;
				}
				if (expected?.worldHandle && forum.worldHandle.toLowerCase() !== expected.worldHandle.toLowerCase()) {
					return null;
				}
				return forum;
			},
		},
	);
}
