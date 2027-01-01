import { WorkerEntrypoint } from "cloudflare:workers";
import forumWorker from "../../workers/forum-coordinator/src/index";

export { BotRuntime, default } from "../../workers/agent-runtime/src/index";
export { ForumCoordinator } from "../../workers/forum-coordinator/src/index";

type ForumEnv = Parameters<typeof forumWorker.fetch>[1];

export class TestForumService extends WorkerEntrypoint<ForumEnv & { BURST_FORUM_COORDINATOR: DurableObjectNamespace }> {
	fetch(request: Request): Promise<Response> {
		return forumWorker.fetch(request as Parameters<typeof forumWorker.fetch>[0], {
			...this.env, FORUM_COORDINATOR: this.env.BURST_FORUM_COORDINATOR,
		});
	}
}
