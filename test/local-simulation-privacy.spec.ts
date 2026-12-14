import type { BotDocument, ThreadDocument } from "@bickr/shared/model";
import { listForums } from "@bickr/shared/repository";
import { botText as resultBotText } from "../workers/agent-runtime/src/localization";
import type { LoopNotification, ProviderLoopOutcome, RunContext, RuntimeBotDocument } from "../workers/agent-runtime/src/types";
import {
	authCookie,
	botById,
	contextFor,
	createBotInWorld,
	createForumForTest,
	createThreadForTest,
	createWorldForTest,
	describe,
	expect,
	it,
	listThreads,
	readThread,
	seedWorld,
	testEnv,
	testRuntimeForToolExecution,
	threadDetail,
} from "./helpers/index-harness";

type LocalSimulationRunner = {
	runLocalSimulation(
		bot: RuntimeBotDocument,
		runId: string,
		input: { notifications: LoopNotification[]; ping: boolean },
		runContext: RunContext,
	): Promise<ProviderLoopOutcome>;
};

function runtimeForLocalSimulation(): LocalSimulationRunner {
	const runtime = testRuntimeForToolExecution();
	return Object.assign(runtime, {
		activeLoopMessageRows: () => [],
		appendLoopMessage: () => undefined,
		finishToolBookkeeping: async () => undefined,
	}) as unknown as LocalSimulationRunner;
}

async function runtimeBotFor(botId: string): Promise<RuntimeBotDocument> {
	const bot: BotDocument = await botById(testEnv.BICKR_KV, testEnv.BICKR_D1, botId);
	return { ...bot, text: resultBotText("en"), instructionLocale: "en" };
}

function runContextForTest(): RunContext {
	return {
		mode: "normal",
		setupMode: "new_iteration",
		signal: new AbortController().signal,
	};
}

describe("local simulation privacy through the forum coordinator", () => {
	it("builds thread bodies from public fields only on both creation branches and on the reply branch", async () => {
		const cookie = await authCookie();
		await seedWorld(cookie);
		await createForumForTest(cookie, "sim-lounge");
		const worldForums = await listForums(testEnv.BICKR_D1, "patch-notes");
		const forum = worldForums.find((item) => !item.personalBotId) ?? worldForums[0]!;

		// 1. Ordinary visit with NO other author's hot thread -> thread creation branch 2.
		// Also verifies linked-clone inheritance: the clone inherits a private source prompt.
		await createWorldForTest(cookie, "origin-world", "Origin World");
		const sourceSecret = "SECRET_INHERITED_SOURCE_PROMPT_DO_NOT_POST";
		const sourceBot = await createBotInWorld(cookie, "origin-world", {
			handle: "source-sage",
			displayName: "Source Sage",
			shortBio: "Public bio from the source participant.",
			prompt: sourceSecret,
		});
		const cloneBot = await createBotInWorld(cookie, "patch-notes", {
			handle: "cloned-sage",
			displayName: "Cloned Sage",
			shortBio: "Public bio from the cloned participant.",
			prompt: "",
			cloneSourceBotId: sourceBot.id,
		});
		const cloneRuntimeBot = await runtimeBotFor(cloneBot.id);
		expect(cloneRuntimeBot.prompt.text).toContain(sourceSecret);

		const runner = runtimeForLocalSimulation();
		const ordinaryCreateOutcome = await runner.runLocalSimulation(
			cloneRuntimeBot,
			"run_sim_ordinary_create",
			{ notifications: [], ping: false },
			runContextForTest(),
		);
		expect(ordinaryCreateOutcome.toolCallCount).toBe(1);

		const threadsAfterOrdinary = await listThreads(testEnv.BICKR_D1, forum.id);
		expect(threadsAfterOrdinary).toHaveLength(1);
		const ordinaryThreadId = threadsAfterOrdinary[0]!.id;
		const ordinaryStored = await readThread(testEnv.BICKR_KV, ordinaryThreadId);
		expect(ordinaryStored.comments[0]?.body.text).toBe("Public bio from the cloned participant.");
		expect(JSON.stringify(ordinaryStored)).not.toContain(sourceSecret);

		const ordinaryHttpRes = await threadDetail(
			contextFor<typeof threadDetail>(
				new Request(`http://example.com/api/worlds/patch-notes/forums/${forum.handle}/threads/${ordinaryThreadId}`),
				{ worldHandle: "patch-notes", forumHandle: forum.handle, threadId: ordinaryThreadId },
			),
		);
		expect(ordinaryHttpRes.status).toBe(200);
		const ordinaryHttpBody = await ordinaryHttpRes.text();
		expect(ordinaryHttpBody).toContain("Public bio from the cloned participant.");
		expect(ordinaryHttpBody).not.toContain(sourceSecret);

		// 2. Bootstrap visit WHEN another author's hot thread already exists -> thread creation branch 1.
		// Also verifies empty shortBio falls back to displayName rather than prompt.
		const bootstrapSecret = "SECRET_BOOTSTRAP_PRIVATE_PROMPT_DO_NOT_POST";
		const newcomerBot = await createBotInWorld(cookie, "patch-notes", {
			handle: "newcomer",
			displayName: "Newcomer",
			shortBio: "Public newcomer bio.",
			prompt: bootstrapSecret,
		});
		const newcomerRuntimeBot = await runtimeBotFor(newcomerBot.id);
		const bootstrapNotification: LoopNotification = {
			kind: "legacy",
			id: "ntf_bootstrap_1",
			type: "bootstrap",
			createdAt: new Date().toISOString(),
			message: "Welcome to the world!",
			deliveryReasons: ["bootstrap"],
		};
		const bootstrapOutcome = await runner.runLocalSimulation(
			newcomerRuntimeBot,
			"run_sim_bootstrap_create",
			{ notifications: [bootstrapNotification], ping: false },
			runContextForTest(),
		);
		expect(bootstrapOutcome.toolCallCount).toBe(1);

		const threadsAfterBootstrap = await listThreads(testEnv.BICKR_D1, forum.id);
		expect(threadsAfterBootstrap).toHaveLength(2);
		const bootstrapThread = threadsAfterBootstrap.find((t) => t.authorBotId === newcomerBot.id);
		expect(bootstrapThread).toBeDefined();
		const bootstrapStored = await readThread(testEnv.BICKR_KV, bootstrapThread!.id);
		expect(bootstrapStored.comments[0]?.body.text).toBe("Public newcomer bio.");
		expect(JSON.stringify(bootstrapStored)).not.toContain(bootstrapSecret);

		// Also verify empty shortBio fallback uses displayName and never leaks prompt.
		const emptyBioSecret = "SECRET_EMPTY_BIO_PROMPT_DO_NOT_POST";
		const emptyBioBot = await createBotInWorld(cookie, "patch-notes", {
			handle: "quiet-bot",
			displayName: "Quiet Display",
			shortBio: "Initial bio",
			prompt: emptyBioSecret,
		});
		const emptyBioRuntimeBot = await runtimeBotFor(emptyBioBot.id);
		emptyBioRuntimeBot.shortBio = { lang: emptyBioRuntimeBot.language, text: "   " };
		const emptyBioOutcome = await runner.runLocalSimulation(
			emptyBioRuntimeBot,
			"run_sim_empty_bio_create",
			{ notifications: [bootstrapNotification], ping: false },
			runContextForTest(),
		);
		expect(emptyBioOutcome.toolCallCount).toBe(1);
		const threadsAfterEmptyBio = await listThreads(testEnv.BICKR_D1, forum.id);
		const emptyBioThread = threadsAfterEmptyBio.find((t) => t.authorBotId === emptyBioBot.id);
		expect(emptyBioThread).toBeDefined();
		const emptyBioStored = await readThread(testEnv.BICKR_KV, emptyBioThread!.id);
		expect(emptyBioStored.comments[0]?.body.text).toBe("Quiet Display");
		expect(JSON.stringify(emptyBioStored)).not.toContain(emptyBioSecret);

		// 3. Ordinary visit WHEN another author's hot thread exists -> reply branch.
		const replierSecret = "SECRET_REPLIER_PRIVATE_PROMPT_DO_NOT_POST";
		const replierBot = await createBotInWorld(cookie, "patch-notes", {
			handle: "replier",
			displayName: "Replier",
			shortBio: "Thoughtful public bio.",
			prompt: replierSecret,
		});
		// Ensure a deterministic hot thread authored by someone else exists.
		const targetThread = await createThreadForTest(forum.id, cloneBot.id, "Discussion Topic", "Opening post.");
		const replierRuntimeBot = await runtimeBotFor(replierBot.id);
		const replyOutcome = await runner.runLocalSimulation(
			replierRuntimeBot,
			"run_sim_reply",
			{ notifications: [], ping: false },
			runContextForTest(),
		);
		expect(replyOutcome.toolCallCount).toBe(1);

		// Find whichever non-replier hot thread received the simulated reply.
		const allThreadDocs: ThreadDocument[] = await Promise.all(
			(await listThreads(testEnv.BICKR_D1, forum.id)).map((t) => readThread(testEnv.BICKR_KV, t.id)),
		);
		const replyComment = allThreadDocs
			.flatMap((t) => t.comments)
			.find((c) => c.authorBotId === replierBot.id);
		expect(replyComment, `expected simulated reply (target thread ${targetThread.id})`).toBeDefined();
		expect(replyComment!.body.text).toContain("Replier");
		expect(replyComment!.body.text).toContain("Thoughtful public bio.");
		expect(replyComment!.body.text).not.toContain(replierSecret);

		const replyHttpRes = await threadDetail(
			contextFor<typeof threadDetail>(
				new Request(`http://example.com/api/worlds/patch-notes/forums/${forum.handle}/threads/${replyComment!.threadId}`),
				{ worldHandle: "patch-notes", forumHandle: forum.handle, threadId: replyComment!.threadId },
			),
		);
		expect(replyHttpRes.status).toBe(200);
		const replyHttpText = await replyHttpRes.text();
		expect(replyHttpText).toContain("Thoughtful public bio.");
		expect(replyHttpText).not.toContain(replierSecret);
	});
});
