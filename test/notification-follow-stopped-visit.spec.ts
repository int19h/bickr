import { botText } from "../workers/agent-runtime/src/localization";
import type { BotDocument } from "@bickr/shared/model";
import type { RunContext, ToolResult } from "../workers/agent-runtime/src/types";
import {
	authCookie,
	botById,
	createBotForTest,
	describe,
	expect,
	it,
	seedWorld,
	testEnv,
	testRuntimeForToolExecution,
} from "./helpers/index-harness";

describe("owner notifications after a stopped visit", () => {
	it("delivers follow and unfollow with the binding that outlives the visit", async () => {
		const cookie = await authCookie();
		await seedWorld(cookie);
		const actor = await createBotForTest(cookie, "stopped-visit-actor");
		const target = await createBotForTest(cookie, "stopped-visit-target");
		const bot = { ...await botById(testEnv.BICKR_KV, testEnv.BICKR_D1, actor.id), text: botText("en"), instructionLocale: "en" };
		const runtime = testRuntimeForToolExecution();
		const tasks: Promise<unknown>[] = [];
		(runtime as unknown as { state: { waitUntil(promise: Promise<unknown>): void } }).state.waitUntil = promise => { tasks.push(promise); };
		const execute = (runtime as unknown as { executeTool(bot: BotDocument, runId: string, name: string, args: Record<string, unknown>, context: RunContext): Promise<ToolResult> }).executeTool.bind(runtime);

		async function executeAndStop(name: "follow_profile" | "unfollow_profile") {
			const controller = new AbortController();
			await execute(bot, `run-${name}`, name, { targets: [{ username: target.handle, reason: { lang: "en", text: "Stop after this mutation." } }] }, {
				mode: "normal", setupMode: "new_iteration", signal: controller.signal,
			});
			controller.abort();
			expect(tasks).toHaveLength(1);
			expect(await Promise.all(tasks.splice(0))).toEqual([{ pages: 1, recipients: 1, pending: false }]);
		}

		await executeAndStop("follow_profile");
		expect(await testEnv.BICKR_D1.prepare("SELECT COUNT(*) AS count FROM human_notifications WHERE notification_type = 'bot_followed'").first()).toEqual({ count: 1 });
		await executeAndStop("unfollow_profile");
		expect(await testEnv.BICKR_D1.prepare("SELECT COUNT(*) AS count FROM human_notifications WHERE notification_type = 'bot_unfollowed'").first()).toEqual({ count: 1 });
	});
});
