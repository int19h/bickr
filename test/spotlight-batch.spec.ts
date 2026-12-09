import { env } from "cloudflare:test";
import { addInternalServiceAuthHeader, internalServiceUrl } from "@bickr/shared/internal-service";
import { maxSpotlightSendBots, spotlightDeliverySucceeded, type ForumDocument } from "@bickr/shared/model";
import { kvKeys } from "@bickr/shared/storage";
import { buildSpotlightPlan, pruneExpiredSpotlightDeliveries, spotlightDeliveryRetentionDays } from "@bickr/shared/social";
import {
	authCookie,
	authCookieFor,
	contextFor,
	createBotForTest,
	createCommentForTest,
	createForumForTest,
	createThreadForTest,
	describe,
	expect,
	it,
	jsonRequest,
	seedWorld,
	spotlightSend,
	testEnv,
	type SpotlightSendPayload,
} from "./helpers/index-harness";
import { legacyInjectionCreated, legacyInjectionReplay } from "./helpers/legacy-spotlight-runtime";
import { visitFixture } from "./helpers/visit-recorder";

/**
 * Batching is what keeps a large spotlight alive: the client sends the same run
 * in consecutive requests, and any one of them may be retried after a response
 * it never saw. These cover the run's identity and the idempotency that makes
 * such a retry safe.
 */

type RuntimeStub = {
	fetcher: Fetcher;
	injects: string[];
	lookups: string[];
	ticks: string[];
};

/**
 * A participant runtime that holds what it was injected. `injected` is shared
 * between stubs, so a second stub sees what the first one stored. With
 * `lookup: false`, the stub is a runtime from before the receipt lookup. Its
 * `/inject` answers are the released runtime's untagged replies.
 */
function runtimeStub(options: {
	tickFailsFor?: Set<string>;
	injected?: Set<string>;
	lookup?: boolean;
	/** Replaces the inject answer. */
	inject?: (botId: string) => Promise<Response>;
	/** Replaces the receipt of a lookup answer. */
	receipt?: (botId: string) => unknown;
	/** Replaces the `run` of a successful tick answer. */
	tickRun?: (botId: string) => Record<string, unknown>;
} = {}): RuntimeStub {
	const injected = options.injected ?? new Set<string>();
	const stub: RuntimeStub = { injects: [], lookups: [], ticks: [], fetcher: undefined as unknown as Fetcher };
	stub.fetcher = {
		fetch: async (request: Request) => {
			const path = new URL(request.url).pathname;
			const botId = path.split("/")[2] ?? "";
			if (path.endsWith("/inject")) {
				stub.injects.push(botId);
				if (options.inject) return options.inject(botId);
				// The released runtime's two answers: a replay names the injection
				// it already holds, and only a new snapshot carries its event.
				if (injected.has(botId)) return Response.json(legacyInjectionReplay(`inj-${botId}`));
				injected.add(botId);
				const { spotlightId } = (await request.json()) as { spotlightId: string };
				return Response.json(legacyInjectionCreated({ injectionId: `inj-${botId}`, spotlightId }));
			}
			if (request.method === "GET" && path.endsWith("/delivery")) {
				stub.lookups.push(botId);
				if (options.lookup === false) return Response.json({ ok: false, error: "not_found", message: "Not found." }, { status: 404 });
				return Response.json({
					ok: true,
					data: {
						receipt: options.receipt?.(botId)
							?? (injected.has(botId) ? { kind: "injected", injectionId: `inj-${botId}`, seenKeys: [] } : { kind: "absent" }),
					},
				});
			}
			stub.ticks.push(botId);
			if (options.tickFailsFor?.has(botId)) {
				return Response.json({ ok: false, error: "server_error", message: "Runtime refused the visit." }, { status: 500 });
			}
			return Response.json({ ok: true, data: { run: options.tickRun?.(botId) ?? { runId: `run-${botId}`, status: "started" } } });
		},
	} as unknown as Fetcher;
	return stub;
}

async function sendSpotlight(
	cookie: string,
	body: Record<string, unknown>,
	runtime: RuntimeStub,
	overrides: Partial<{ BICKR_D1: D1Database }> = {},
): Promise<Response> {
	return spotlightSend(
		contextFor<typeof spotlightSend>(
			jsonRequest("http://example.com/api/worlds/patch-notes/forums/spotlights/spotlight/send", "POST", body, cookie),
			{ worldHandle: "patch-notes", forumHandle: "spotlights" },
			{ AGENT_RUNTIME: runtime.fetcher, ...overrides },
		),
	);
}

/** Reads normally; refuses to record a delivery, the way an outage would. */
function databaseRefusingDeliveryWrites(): D1Database {
	return new Proxy(testEnv.BICKR_D1, {
		get(target, property, receiver) {
			if (property !== "prepare") {
				return Reflect.get(target, property, receiver) as unknown;
			}
			return ((sql: string) => {
				const statement = target.prepare(sql);
				if (!/INSERT INTO spotlight_deliveries/.test(sql)) {
					return statement;
				}
				return new Proxy(statement, {
					get(statementTarget, statementProperty, statementReceiver) {
						if (statementProperty === "bind") {
							return () => ({
								run: () => Promise.reject(new Error("D1_ERROR: database is unavailable")),
							});
						}
						return Reflect.get(statementTarget, statementProperty, statementReceiver) as unknown;
					},
				});
			}) as D1Database["prepare"];
		},
	}) as D1Database;
}

async function deliveryRow(spotlightId: string, botId: string) {
	return testEnv.BICKR_D1.prepare(`SELECT status FROM spotlight_deliveries WHERE spotlight_id = ? AND bot_id = ?`)
		.bind(spotlightId, botId)
		.first<{ status: string }>();
}

async function payloadOf(response: Response): Promise<SpotlightSendPayload["data"]> {
	return ((await response.json()) as SpotlightSendPayload).data;
}

describe("Spotlight batches", () => {
	it("refuses a batch above the per-request participant cap before touching the runtime", async () => {
		const cookie = await authCookie();
		await seedWorld(cookie);
		const forum = await createForumForTest(cookie, "spotlights");
		const author = await createBotForTest(cookie, "cap-author", { enabled: true });
		const thread = await createThreadForTest(forum.id, author.id, "Capped", "Body.");
		const botIds = Array.from({ length: maxSpotlightSendBots + 1 }, (_, index) => `bot_over_cap_${index}`);
		const runtime = runtimeStub();

		const response = await sendSpotlight(cookie, { targetType: "threads", threadIds: [thread.id], botIds }, runtime);

		expect(response.status).toBe(400);
		expect(await response.json()).toMatchObject({ details: { spotlightCause: "too_many_bots" } });
		expect(runtime.injects).toEqual([]);
	});

	it("skips participants an earlier batch already reached, without injecting again", async () => {
		const cookie = await authCookie();
		await seedWorld(cookie);
		const forum = await createForumForTest(cookie, "spotlights");
		const first = await createBotForTest(cookie, "batch-first", { enabled: true });
		const second = await createBotForTest(cookie, "batch-second", { enabled: true });
		const thread = await createThreadForTest(forum.id, first.id, "Worth attention", "Root context.");
		const runtime = runtimeStub();

		const opening = await payloadOf(
			await sendSpotlight(cookie, { targetType: "threads", threadIds: [thread.id], botIds: [first.id] }, runtime),
		);
		expect(opening.deliveries).toEqual([{ status: "tick_started", botId: first.id, injectionId: `inj-${first.id}` }]);

		// The client never saw that response and replays the same batch alongside
		// the next participant.
		const replayed = await payloadOf(
			await sendSpotlight(
				cookie,
				{
					targetType: "threads",
					threadIds: [thread.id],
					botIds: [first.id, second.id],
					spotlightId: opening.spotlightId,
				},
				runtime,
			),
		);

		expect(replayed.spotlightId).toBe(opening.spotlightId);
		expect(replayed.deliveries).toEqual([
			{ status: "already_delivered", botId: first.id },
			{ status: "tick_started", botId: second.id, injectionId: `inj-${second.id}` },
		]);
		expect(runtime.injects).toEqual([first.id, second.id]);
		expect(runtime.ticks).toEqual([first.id, second.id]);
		await expect(
			testEnv.BICKR_D1.prepare(`SELECT COUNT(*) AS count FROM spotlight_deliveries WHERE spotlight_id = ?`)
				.bind(opening.spotlightId)
				.first<{ count: number }>(),
		).resolves.toEqual({ count: 2 });
	});

	it("re-starts the visit of a participant whose injection landed but whose visit never did", async () => {
		const cookie = await authCookie();
		await seedWorld(cookie);
		const forum = await createForumForTest(cookie, "spotlights");
		const bot = await createBotForTest(cookie, "batch-retick", { enabled: true });
		const thread = await createThreadForTest(forum.id, bot.id, "Worth attention", "Root context.");
		const injected = new Set<string>();
		const failing = runtimeStub({ tickFailsFor: new Set([bot.id]), injected });

		const first = await payloadOf(
			await sendSpotlight(cookie, { targetType: "threads", threadIds: [thread.id], botIds: [bot.id] }, failing),
		);
		expect(first.deliveries).toEqual([
			{
				status: "injected_tick_failed",
				botId: bot.id,
				injectionId: `inj-${bot.id}`,
				message: "Runtime refused the visit.",
			},
		]);

		// The owner retries the participant that stayed selected. The retry asks
		// the runtime first, which still holds the injection, so it injects nothing
		// new, and this time the visit starts.
		const healthy = runtimeStub({ injected });
		const retry = await payloadOf(
			await sendSpotlight(
				cookie,
				{ targetType: "threads", threadIds: [thread.id], botIds: [bot.id], spotlightId: first.spotlightId },
				healthy,
			),
		);

		expect(retry.deliveries).toEqual([{ status: "tick_started", botId: bot.id, injectionId: `inj-${bot.id}` }]);
		expect(healthy.lookups).toEqual([bot.id]);
		expect(healthy.injects).toEqual([]);
		expect(healthy.ticks).toEqual([bot.id]);
		await expect(
			testEnv.BICKR_D1.prepare(`SELECT status FROM spotlight_deliveries WHERE spotlight_id = ? AND bot_id = ?`)
				.bind(first.spotlightId, bot.id)
				.first<{ status: string }>(),
		).resolves.toEqual({ status: "tick_started" });
	});

	it("stays retryable when storage fails after the injection landed", async () => {
		const cookie = await authCookie();
		await seedWorld(cookie);
		const forum = await createForumForTest(cookie, "spotlights");
		const bot = await createBotForTest(cookie, "batch-storage", { enabled: true });
		const thread = await createThreadForTest(forum.id, bot.id, "Worth attention", "Root context.");
		const runtime = runtimeStub();
		const spotlightId = "spt_11111111-1111-4111-8111-111111111111";
		const body = { targetType: "threads", threadIds: [thread.id], botIds: [bot.id], spotlightId };

		// The injection lands, and then the delivery row cannot be written, so the
		// run has recorded nothing at all about a participant the runtime is
		// already holding a spotlight for.
		const failed = await sendSpotlight(cookie, body, runtime, {
			BICKR_D1: databaseRefusingDeliveryWrites(),
		});
		expect(failed.status).toBe(200);
		expect((await payloadOf(failed)).deliveries).toEqual([
			expect.objectContaining({ status: "injected_tick_failed", botId: bot.id }),
		]);
		await expect(
			testEnv.BICKR_D1.prepare(`SELECT COUNT(*) AS count FROM spotlight_deliveries WHERE spotlight_id = ?`)
				.bind(spotlightId)
				.first<{ count: number }>(),
		).resolves.toEqual({ count: 0 });

		// The retry names the same run. Nothing recorded under that id is not a
		// mismatched continuation — it is the state that has to be recoverable,
		// or the injection would be stranded for good.
		const retry = await sendSpotlight(cookie, body, runtime);

		expect(retry.status).toBe(200);
		expect((await payloadOf(retry)).deliveries).toEqual([
			{ status: "tick_started", botId: bot.id, injectionId: `inj-${bot.id}` },
		]);
		expect(runtime.ticks).toEqual([bot.id]);
		await expect(
			testEnv.BICKR_D1.prepare(`SELECT status FROM spotlight_deliveries WHERE spotlight_id = ? AND bot_id = ?`)
				.bind(spotlightId, bot.id)
				.first<{ status: string }>(),
		).resolves.toEqual({ status: "tick_started" });
	});

	it("refuses a spotlight id it could not have minted", async () => {
		const cookie = await authCookie();
		await seedWorld(cookie);
		const forum = await createForumForTest(cookie, "spotlights");
		const bot = await createBotForTest(cookie, "batch-id-format", { enabled: true });
		const thread = await createThreadForTest(forum.id, bot.id, "Worth attention", "Root context.");
		const runtime = runtimeStub();

		const response = await sendSpotlight(
			cookie,
			{ targetType: "threads", threadIds: [thread.id], botIds: [bot.id], spotlightId: "mine" },
			runtime,
		);

		expect(response.status).toBe(400);
		expect(await response.json()).toMatchObject({ details: { spotlightCause: "invalid_spotlight_id" } });
		expect(runtime.injects).toEqual([]);
	});

	it("refuses a continuation that changes the run's targets, focus, or owner", async () => {
		const cookie = await authCookie();
		await seedWorld(cookie);
		const forum = await createForumForTest(cookie, "spotlights");
		const bot = await createBotForTest(cookie, "batch-immutable", { enabled: true });
		const other = await createBotForTest(cookie, "batch-immutable-two", { enabled: true });
		const thread = await createThreadForTest(forum.id, bot.id, "Worth attention", "Root context.");
		const otherThread = await createThreadForTest(forum.id, bot.id, "Something else", "Other body.");
		const runtime = runtimeStub();

		const opening = await payloadOf(
			await sendSpotlight(
				cookie,
				{ targetType: "threads", threadIds: [thread.id], botIds: [bot.id], focusText: "Look here." },
				runtime,
			),
		);

		const differentTargets = await sendSpotlight(
			cookie,
			{
				targetType: "threads",
				threadIds: [otherThread.id],
				botIds: [other.id],
				focusText: "Look here.",
				spotlightId: opening.spotlightId,
			},
			runtime,
		);
		expect(differentTargets.status).toBe(409);
		expect(await differentTargets.json()).toMatchObject({ details: { spotlightCause: "continuation_mismatch" } });

		const differentFocus = await sendSpotlight(
			cookie,
			{
				targetType: "threads",
				threadIds: [thread.id],
				botIds: [other.id],
				focusText: "Look at something else.",
				spotlightId: opening.spotlightId,
			},
			runtime,
		);
		expect(differentFocus.status).toBe(409);

		// A second owner cannot extend someone else's run even by guessing its id.
		const intruderCookie = await authCookieFor({ subject: "gh-intruder", login: "intruder", displayName: "Intruder" });
		const intruder = await sendSpotlight(
			intruderCookie,
			{ targetType: "threads", threadIds: [thread.id], botIds: [other.id], focusText: "Look here.", spotlightId: opening.spotlightId },
			runtime,
		);
		expect(intruder.status).toBe(409);

		// Only the opening batch's own participant was ever touched.
		expect(runtime.injects).toEqual([bot.id]);
	});

	it("accepts a continuation whose repeated targets arrive in a different order", async () => {
		const cookie = await authCookie();
		await seedWorld(cookie);
		const forum = await createForumForTest(cookie, "spotlights");
		const first = await createBotForTest(cookie, "batch-order-first", { enabled: true });
		const second = await createBotForTest(cookie, "batch-order-second", { enabled: true });
		const one = await createThreadForTest(forum.id, first.id, "First", "Body one.");
		const two = await createThreadForTest(forum.id, first.id, "Second", "Body two.");
		const runtime = runtimeStub();

		const opening = await payloadOf(
			await sendSpotlight(cookie, { targetType: "threads", threadIds: [one.id, two.id], botIds: [first.id] }, runtime),
		);
		const continued = await sendSpotlight(
			cookie,
			{ targetType: "threads", threadIds: [two.id, one.id], botIds: [second.id], spotlightId: opening.spotlightId },
			runtime,
		);

		expect(continued.status).toBe(200);
		expect((await payloadOf(continued)).deliveries).toEqual([
			{ status: "tick_started", botId: second.id, injectionId: `inj-${second.id}` },
		]);
	});

	it("accepts a continuation whose delivery rows the retention already removed", async () => {
		// Design §2.6: `spotlight_deliveries` rows expire after 14 days, and a
		// continuation arriving after that finds none. That is the same state as an
		// opening batch, so it is accepted rather than rejected as a mismatch; the
		// residual is that it may revisit participants the run already reached,
		// which §2.4 accepts. What it must never do is fail.
		const cookie = await authCookie();
		await seedWorld(cookie);
		const forum = await createForumForTest(cookie, "spotlights");
		const first = await createBotForTest(cookie, "batch-aged-first", { enabled: true });
		const second = await createBotForTest(cookie, "batch-aged-second", { enabled: true });
		const thread = await createThreadForTest(forum.id, first.id, "Worth attention", "Root context.");
		const runtime = runtimeStub();

		const opening = await payloadOf(
			await sendSpotlight(cookie, { targetType: "threads", threadIds: [thread.id], botIds: [first.id] }, runtime),
		);
		await pruneExpiredSpotlightDeliveries(testEnv.BICKR_D1, {
			// Far enough past the rows' `created_at` that the whole run has aged out.
			now: new Date(Date.now() + (spotlightDeliveryRetentionDays + 1) * 24 * 60 * 60 * 1000).toISOString(),
			batchSize: 10,
			maxRowsPerRun: 10,
		});
		await expect(
			testEnv.BICKR_D1.prepare(`SELECT COUNT(*) AS count FROM spotlight_deliveries WHERE spotlight_id = ?`)
				.bind(opening.spotlightId)
				.first<{ count: number }>(),
		).resolves.toEqual({ count: 0 });

		const continued = await sendSpotlight(
			cookie,
			{ targetType: "threads", threadIds: [thread.id], botIds: [second.id], spotlightId: opening.spotlightId },
			runtime,
		);

		expect(continued.status).toBe(200);
		expect((await payloadOf(continued)).deliveries).toEqual([
			{ status: "tick_started", botId: second.id, injectionId: `inj-${second.id}` },
		]);
	});

	it("leaves a retry unresolved when the runtime cannot answer the lookup", async () => {
		const cookie = await authCookie();
		await seedWorld(cookie);
		const forum = await createForumForTest(cookie, "spotlights");
		const bot = await createBotForTest(cookie, "batch-legacy-lookup", { enabled: true });
		const thread = await createThreadForTest(forum.id, bot.id, "Worth attention", "Root context.");
		const first = await payloadOf(
			await sendSpotlight(cookie, { targetType: "threads", threadIds: [thread.id], botIds: [bot.id] }, runtimeStub({ tickFailsFor: new Set([bot.id]) })),
		);
		expect(first.deliveries).toEqual([expect.objectContaining({ status: "injected_tick_failed" })]);

		// A runtime from before the lookup cannot say that it holds nothing, so
		// the retry plans nothing, injects nothing and keeps the stored row.
		const legacy = runtimeStub({ lookup: false });
		const retry = await payloadOf(
			await sendSpotlight(cookie, { targetType: "threads", threadIds: [thread.id], botIds: [bot.id], spotlightId: first.spotlightId }, legacy),
		);
		expect(retry.deliveries).toEqual([expect.objectContaining({ status: "not_injected", botId: bot.id, cause: "inject_error" })]);
		expect(retry.deliveries.every(spotlightDeliverySucceeded)).toBe(false);
		expect(legacy.lookups).toEqual([bot.id]);
		expect(legacy.injects).toEqual([]);
		expect(legacy.ticks).toEqual([]);
		await expect(deliveryRow(first.spotlightId, bot.id)).resolves.toEqual({ status: "injected_tick_failed" });
	});

	it("reads each tagged tick detail, and keeps the legacy meaning without one", async () => {
		const cookie = await authCookie();
		await seedWorld(cookie);
		const forum = await createForumForTest(cookie, "spotlights");
		const thread = await createThreadForTest(forum.id, (await createBotForTest(cookie, "batch-detail-author")).id, "Worth attention", "Root context.");
		const cases = [
			{ name: "busy", run: { runId: "run-busy", status: "queued", spotlightDelivery: { kind: "queued_after_busy" } }, delivery: { status: "tick_pending", reason: "retry_after_busy" }, stored: "tick_pending" },
			{ name: "paused", run: { runId: "paused", status: "queued", spotlightDelivery: { kind: "queued_while_paused" } }, delivery: { status: "tick_pending", reason: "awaiting_resume" }, stored: "tick_pending" },
			{ name: "read", run: { status: "completed", spotlightDelivery: { kind: "already_read" } }, delivery: { status: "already_delivered" }, stored: "tick_started" },
			{ name: "legacy", run: { runId: "run-legacy", status: "completed" }, delivery: { status: "tick_started" }, stored: "tick_started" },
			{ name: "unknown", run: { runId: "run-unknown", status: "queued", spotlightDelivery: { kind: "something_new" } }, delivery: { status: "tick_pending", reason: "queued_behind_run" }, stored: "tick_pending" },
		] as const;
		for (const item of cases) {
			const bot = await createBotForTest(cookie, `batch-detail-${item.name}`, { enabled: true });
			const sent = await payloadOf(
				await sendSpotlight(cookie, { targetType: "threads", threadIds: [thread.id], botIds: [bot.id] }, runtimeStub({ tickRun: () => item.run })),
			);
			expect(sent.deliveries, item.name).toEqual([expect.objectContaining({ ...item.delivery, botId: bot.id })]);
			await expect(deliveryRow(sent.spotlightId, bot.id), item.name).resolves.toEqual({ status: item.stored });
		}
	});

	it("answers from the runtime's existing receipt", async () => {
		const cookie = await authCookie();
		await seedWorld(cookie);
		const forum = await createForumForTest(cookie, "spotlights");
		const read = await createBotForTest(cookie, "batch-existing-read", { enabled: true });
		const queued = await createBotForTest(cookie, "batch-existing-queued", { enabled: true });
		const thread = await createThreadForTest(forum.id, read.id, "Worth attention", "Root context.");
		const runtime = runtimeStub({
			inject: async (botId) => {
				const receipt = botId === read.id ? { kind: "read", injectionId: `inj-${botId}` } : { kind: "queued", injectionId: `inj-${botId}` };
				return Response.json({ ok: true, data: { injectionId: `inj-${botId}`, injection: { kind: "existing", receipt } } });
			},
		});
		const sent = await payloadOf(
			await sendSpotlight(cookie, { targetType: "threads", threadIds: [thread.id], botIds: [read.id, queued.id] }, runtime),
		);
		expect(sent.deliveries).toEqual([
			{ status: "already_delivered", botId: read.id },
			{ status: "tick_started", botId: queued.id, injectionId: `inj-${queued.id}` },
		]);
		// Only the queued injection asks for a visit, and only the read one is stored as started.
		expect(runtime.ticks).toEqual([queued.id]);
		await expect(deliveryRow(sent.spotlightId, read.id)).resolves.toEqual({ status: "tick_started" });
		// No seen write for a queued or read receipt: its original sender made it.
		await expect(
			testEnv.BICKR_D1.prepare(`SELECT COUNT(*) AS count FROM bot_seen_content WHERE bot_id IN (?, ?)`).bind(read.id, queued.id).first<{ count: number }>(),
		).resolves.toEqual({ count: 0 });
	});

	it("lets a sibling request's terminal receipt win over a late write", async () => {
		const cookie = await authCookie();
		await seedWorld(cookie);
		const forum = await createForumForTest(cookie, "spotlights");
		const pessimistic = await createBotForTest(cookie, "batch-sibling-pessimistic", { enabled: true });
		const failing = await createBotForTest(cookie, "batch-sibling-failing", { enabled: true });
		const thread = await createThreadForTest(forum.id, pessimistic.id, "Worth attention", "Root context.");
		const spotlightId = "spt_22222222-2222-4222-8222-222222222222";
		// A sibling request for the same Spotlight finishes while this one is
		// between its inject call and its own writes.
		const siblingFinished = (botId: string) =>
			testEnv.BICKR_D1.prepare(
				`INSERT INTO spotlight_deliveries (spotlight_id, user_id, bot_id, world_id, forum_id, thread_id, target_type, target_ids_json, focus_text, injected_text, status, error_message, created_at)
				 SELECT spotlight_id, user_id, ?, world_id, forum_id, thread_id, target_type, target_ids_json, focus_text, '', 'tick_started', NULL, created_at FROM spotlight_deliveries WHERE spotlight_id = ? LIMIT 1`,
			).bind(botId, spotlightId).run();
		// The first batch reached another participant, so the run has its row.
		const anchor = await createBotForTest(cookie, "batch-sibling-anchor", { enabled: true });
		await sendSpotlight(cookie, { targetType: "threads", threadIds: [thread.id], botIds: [anchor.id], spotlightId }, runtimeStub());

		const runtime = runtimeStub({
			inject: async (botId) => {
				await siblingFinished(botId);
				return botId === failing.id ?
						Response.json({ ok: false, error: "server_error", message: "Late failure." }, { status: 500 })
					:	Response.json(legacyInjectionCreated({ injectionId: `inj-${botId}`, spotlightId }));
			},
		});
		const retry = await payloadOf(
			await sendSpotlight(cookie, { targetType: "threads", threadIds: [thread.id], botIds: [pessimistic.id, failing.id], spotlightId }, runtime),
		);
		expect(retry.deliveries).toEqual([
			{ status: "already_delivered", botId: pessimistic.id },
			{ status: "already_delivered", botId: failing.id },
		]);
		expect(runtime.ticks).toEqual([]);
		await expect(deliveryRow(spotlightId, pessimistic.id)).resolves.toEqual({ status: "tick_started" });
		await expect(deliveryRow(spotlightId, failing.id)).resolves.toEqual({ status: "tick_started" });
	});

	it("keeps an unknown transport failure retryable", async () => {
		const cookie = await authCookie();
		await seedWorld(cookie);
		const forum = await createForumForTest(cookie, "spotlights");
		const bot = await createBotForTest(cookie, "batch-transport", { enabled: true });
		const thread = await createThreadForTest(forum.id, bot.id, "Worth attention", "Root context.");
		const runtime = runtimeStub({ inject: async () => { throw new Error("Connection reset."); } });
		const sent = await payloadOf(await sendSpotlight(cookie, { targetType: "threads", threadIds: [thread.id], botIds: [bot.id] }, runtime));
		expect(sent.deliveries).toEqual([{ status: "not_injected", botId: bot.id, cause: "inject_error", message: "Connection reset." }]);
		expect(sent.deliveries.every(spotlightDeliverySucceeded)).toBe(false);
	});

	it("settles a released runtime's ID-only replay only through a receipt for the same injection", async () => {
		const cookie = await authCookie();
		await seedWorld(cookie);
		const forum = await createForumForTest(cookie, "spotlights");
		const thread = await createThreadForTest(forum.id, (await createBotForTest(cookie, "batch-replay-author")).id, "Worth attention", "Root context.");
		const threadKey = { type: "thread", id: thread.id };
		const cases = [
			{ name: "unavailable", lookup: false, receipt: undefined },
			{ name: "absent", lookup: true, receipt: { kind: "absent" } },
			{ name: "other", lookup: true, receipt: { kind: "injected", injectionId: "inj-other", seenKeys: [threadKey] } },
			{ name: "same", lookup: true, receipt: { kind: "injected", injectionId: "inj-replayed", seenKeys: [threadKey] } },
		] as const;
		for (const item of cases) {
			const bot = await createBotForTest(cookie, `batch-replay-${item.name}`, { enabled: true });
			const runtime = runtimeStub({
				lookup: item.lookup,
				inject: async () => Response.json(legacyInjectionReplay("inj-replayed")),
				...(item.receipt ? { receipt: () => item.receipt } : {}),
			});
			const sent = await payloadOf(
				await sendSpotlight(cookie, { targetType: "threads", threadIds: [thread.id], botIds: [bot.id] }, runtime),
			);
			const seen = await testEnv.BICKR_D1.prepare(`SELECT object_id AS id FROM bot_seen_content WHERE bot_id = ?`).bind(bot.id).all<{ id: string }>();
			expect(runtime.lookups, item.name).toEqual([bot.id]);
			if (item.name === "same") {
				// The receipt names the stored snapshot, so its keys are the ones marked.
				expect(sent.deliveries).toEqual([{ status: "tick_started", botId: bot.id, injectionId: "inj-replayed" }]);
				expect(runtime.ticks).toEqual([bot.id]);
				expect(seen.results.map((row) => row.id)).toEqual([thread.id]);
				await expect(deliveryRow(sent.spotlightId, bot.id)).resolves.toEqual({ status: "tick_started" });
				continue;
			}
			// Unknown is not absent: no seen write, no visit and no stored row.
			expect(sent.deliveries, item.name).toEqual([{
				status: "not_injected",
				botId: bot.id,
				cause: "inject_error",
				message: "Bickr could not confirm whether this participant already received the spotlight. Retry to ask again.",
			}]);
			expect(sent.deliveries.every(spotlightDeliverySucceeded)).toBe(false);
			expect(runtime.ticks, item.name).toEqual([]);
			expect(seen.results, item.name).toEqual([]);
			await expect(deliveryRow(sent.spotlightId, bot.id), item.name).resolves.toBeNull();
		}
	});

	it("keeps a reply after the first snapshot unseen when a released runtime replays that snapshot", async () => {
		// The sign-in comes first: the fixture moves the owner to the inference
		// graph, and a later sign-in in this test cannot update it.
		const cookie = await authCookie();
		const fixture = await visitFixture("legacy-replay");
		const botId = fixture.participant.id;
		const spotlightId = `spt_${crypto.randomUUID()}`;
		const namespace = (env as unknown as { BOT_RUNTIME: DurableObjectNamespace }).BOT_RUNTIME;
		const participant = namespace.get(namespace.idFromName(botId));
		const selection = { targetType: "threads" as const, threadIds: [fixture.thread.id], botIds: [botId] };
		const forum = await testEnv.BICKR_KV.get<ForumDocument>(kvKeys.forum(fixture.forum.id), { type: "json" });
		const original = (await buildSpotlightPlan(testEnv.BICKR_KV, testEnv.BICKR_D1, fixture.ownerId, forum!, selection)).drafts[0]!;

		// A first request stored its snapshot, and then its D1 attribution write
		// was lost, so the sender has no row.
		const headers = new Headers({ "content-type": "application/json", "x-bickr-scheduler": "1" });
		addInternalServiceAuthHeader(headers, "test-internal-service-secret");
		const stored = await participant.fetch(new Request(internalServiceUrl(`/bots/${encodeURIComponent(botId)}/inject`), {
			method: "POST",
			headers,
			body: JSON.stringify({ text: original.injectedText, kind: "spotlight", sourceId: spotlightId, spotlightId }),
		}));
		const injectionId = ((await stored.json()) as { data: { injectionId: string } }).data.injectionId;
		const writer = await createBotForTest(cookie, "legacy-replay-writer");
		const late = await createCommentForTest(fixture.thread.id, writer.id, "A reply after the first snapshot.");

		// The real receiver answers, reduced to a released runtime's untagged
		// reply. `lookup` says whether the receiver has the lookup route yet.
		const runtime = (lookup: boolean) => {
			const requests: string[] = [];
			const fetcher = { fetch: async (request: Request) => {
				const path = new URL(request.url).pathname;
				requests.push(`${request.method} ${path}`);
				if (path.endsWith("/inject")) {
					const body = (await (await participant.fetch(request)).json()) as { ok: boolean; data: { event?: unknown; injectionId: string } };
					return Response.json({ ok: body.ok, data: { ...(body.data.event ? { event: body.data.event } : {}), injectionId: body.data.injectionId } });
				}
				if (path.endsWith("/delivery")) {
					return lookup ? participant.fetch(request) : Response.json({ ok: false, error: "not_found", message: "Not found." }, { status: 404 });
				}
				if (path.endsWith("/tick")) return Response.json({ ok: true, data: { run: { runId: "background", status: "started" } } });
				throw new Error(`Unexpected runtime path ${path}.`);
			} } as unknown as Fetcher;
			return { requests, fetcher };
		};
		const send = (fetcher: Fetcher) => spotlightSend(contextFor<typeof spotlightSend>(
			jsonRequest(`http://example.com/api/worlds/patch-notes/forums/${fixture.forum.handle}/spotlight/send`, "POST", { ...selection, spotlightId }, cookie),
			{ worldHandle: "patch-notes", forumHandle: fixture.forum.handle },
			{ AGENT_RUNTIME: fetcher },
		));
		const seenIds = async () =>
			(await testEnv.BICKR_D1.prepare(`SELECT object_id AS id FROM bot_seen_content WHERE bot_id = ?`).bind(botId).all<{ id: string }>()).results.map((row) => row.id);

		// The receiver cannot be asked yet: the retry stays unresolved.
		const before = runtime(false);
		const unresolved = await payloadOf(await send(before.fetcher));
		expect(unresolved.deliveries).toEqual([expect.objectContaining({ status: "not_injected", botId, cause: "inject_error" })]);
		expect(before.requests.filter((request) => request.endsWith("/tick"))).toEqual([]);
		await expect(seenIds()).resolves.toEqual([]);
		await expect(deliveryRow(spotlightId, botId)).resolves.toBeNull();

		// Once the receiver answers the lookup, the retry resumes under the
		// original injection and marks only that snapshot's keys.
		const after = runtime(true);
		const resumed = await payloadOf(await send(after.fetcher));
		expect(resumed.deliveries).toEqual([{ status: "tick_started", botId, injectionId }]);
		expect(after.requests.filter((request) => request.endsWith("/tick"))).toHaveLength(1);
		const seen = await seenIds();
		expect(seen).not.toContain(late.id);
		expect(new Set(seen)).toEqual(new Set(original.content.map((item) => item.id)));

		// A genuine released creation still sends the submitted snapshot, which
		// includes the later reply.
		const fresh = await createBotForTest(cookie, "legacy-replay-fresh", { enabled: true });
		const freshParticipant = namespace.get(namespace.idFromName(fresh.id));
		const created = { fetch: async (request: Request) => {
			const path = new URL(request.url).pathname;
			if (path.endsWith("/inject")) {
				const body = (await (await freshParticipant.fetch(request)).json()) as { data: { event: unknown; injectionId: string } };
				expect(body.data.event).toBeDefined();
				return Response.json({ ok: true, data: { event: body.data.event, injectionId: body.data.injectionId } });
			}
			if (path.endsWith("/tick")) return Response.json({ ok: true, data: { run: { runId: "background", status: "started" } } });
			throw new Error(`Unexpected runtime path ${path}.`);
		} } as unknown as Fetcher;
		const freshSent = await payloadOf(await spotlightSend(contextFor<typeof spotlightSend>(
			jsonRequest(`http://example.com/api/worlds/patch-notes/forums/${fixture.forum.handle}/spotlight/send`, "POST", { ...selection, botIds: [fresh.id] }, cookie),
			{ worldHandle: "patch-notes", forumHandle: fixture.forum.handle },
			{ AGENT_RUNTIME: created },
		)));
		expect(freshSent.deliveries).toEqual([expect.objectContaining({ status: "tick_started", botId: fresh.id })]);
		const freshSeen = (await testEnv.BICKR_D1.prepare(`SELECT object_id AS id FROM bot_seen_content WHERE bot_id = ?`).bind(fresh.id).all<{ id: string }>()).results.map((row) => row.id);
		expect(freshSeen).toContain(late.id);
	}, 60_000);
});
