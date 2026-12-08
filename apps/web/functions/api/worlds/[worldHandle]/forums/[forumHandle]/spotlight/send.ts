import { ok, readJsonBody } from "@bickr/shared/api";
import { forumByHandle, sendSpotlightBatch, type SpotlightInjectOutcome, type SpotlightLookupOutcome, type SpotlightTickOutcome } from "@bickr/shared/social";
import { decodeSpotlightInjection, decodeSpotlightReceipt, decodeSpotlightTickDetail } from "@bickr/shared/spotlight-delivery-protocol";
import { normalizeHandleParam } from "@bickr/shared/validation";
import { requireCompleteUser, type AppEnv } from "../../../../../_auth";
import { pageErrorResponse } from "../../../../../_errors";
import { fetchServiceJson, ServiceRequestTimeoutError, serviceRequest } from "../../../../../_proxy";
import { parseSpotlightSendInput } from "./_input";

export const onRequestPost: PagesFunction<AppEnv, "worldHandle" | "forumHandle"> = async ({
	env,
	request,
	params,
}) => {
	try {
		const user = await requireCompleteUser(env, request);
		const worldHandle = normalizeHandleParam(params.worldHandle, "World handle");
		const forumHandle = normalizeHandleParam(params.forumHandle, "Forum handle");
		const forum = await forumByHandle(env.BICKR_KV, env.BICKR_D1, worldHandle, forumHandle);
		const input = parseSpotlightSendInput(await readJsonBody(request));
		const result = await sendSpotlightBatch(env.BICKR_KV, env.BICKR_D1, user.id, forum, input, {
			inject: async ({ botId, text, spotlightId }) => injectSpotlight(env, request, user.id, { botId, text, spotlightId }),
			lookup: async ({ botId, spotlightId }) => lookupSpotlight(env, request, user.id, { botId, spotlightId }),
			startTick: async ({ botId, injectionId, spotlightId, deferred }) =>
				startSpotlightTick(env, request, user.id, { botId, injectionId, spotlightId, deferred }),
		});
		return ok(result);
	} catch (error) {
		return pageErrorResponse(error);
	}
};

async function injectSpotlight(
	env: AppEnv,
	request: Request,
	userId: string,
	input: { botId: string; text: string; spotlightId: string },
): Promise<SpotlightInjectOutcome> {
	try {
		const { response, payload } = await fetchServiceJson(
			env.AGENT_RUNTIME,
			serviceRequest(
				env,
				request,
				`/bots/${encodeURIComponent(input.botId)}/inject`,
				userId,
				JSON.stringify({ text: input.text, kind: "spotlight", sourceId: input.spotlightId, spotlightId: input.spotlightId }),
			),
		);
		const body = payload as {
			ok?: boolean;
			data?: { injectionId?: unknown; injection?: unknown };
			message?: string;
			details?: { spotlightCause?: unknown };
		};
		if (!response.ok || body.ok === false) {
			// The typed cause, never the message, says that history erase
			// cancelled this Spotlight.
			if (body.details?.spotlightCause === "spotlight_erased") return { kind: "erased" };
			return { kind: "failed", cause: "inject_error", message: body.message ?? `Injection failed with status ${response.status}.` };
		}
		if (body.data?.injection !== undefined) {
			const injection = decodeSpotlightInjection(body.data.injection);
			if (!injection) return { kind: "failed", cause: "inject_error", message: "The participant runtime returned an unknown injection outcome." };
			return injection.kind === "created" ? { kind: "created", injectionId: injection.injectionId } : { kind: "existing", receipt: injection.receipt };
		}
		// A runtime that predates the tagged outcome reports only the ID. It
		// behaves as before this change, so the sender treats it the same way.
		const injectionId = typeof body.data?.injectionId === "string" ? body.data.injectionId : "";
		if (!injectionId) return { kind: "failed", cause: "inject_error", message: `Injection failed with status ${response.status}.` };
		return { kind: "created", injectionId };
	} catch (error) {
		if (error instanceof ServiceRequestTimeoutError) {
			return { kind: "failed", cause: "timeout", message: error.message };
		}
		return {
			kind: "failed",
			cause: "inject_error",
			message: error instanceof Error ? error.message : "Spotlight injection failed.",
		};
	}
}

/**
 * Ask the participant runtime what became of an earlier injection of this
 * Spotlight. Any answer other than a decoded receipt is unavailable: a runtime
 * without the route cannot establish that it holds nothing.
 */
async function lookupSpotlight(
	env: AppEnv,
	request: Request,
	userId: string,
	input: { botId: string; spotlightId: string },
): Promise<SpotlightLookupOutcome> {
	const unavailable = "Bickr could not confirm whether this participant already received the spotlight. Retry to ask again.";
	try {
		const base = serviceRequest(
			env,
			request,
			`/bots/${encodeURIComponent(input.botId)}/spotlights/${encodeURIComponent(input.spotlightId)}/delivery`,
			userId,
		);
		const { response, payload } = await fetchServiceJson(env.AGENT_RUNTIME, new Request(base, { method: "GET" }));
		const body = payload as { ok?: boolean; data?: { receipt?: unknown } };
		const receipt = response.ok && body.ok !== false ? decodeSpotlightReceipt(body.data?.receipt) : null;
		return receipt ? { kind: "receipt", receipt } : { kind: "unavailable", cause: "inject_error", message: unavailable };
	} catch (error) {
		return { kind: "unavailable", cause: error instanceof ServiceRequestTimeoutError ? "timeout" : "inject_error", message: unavailable };
	}
}

async function startSpotlightTick(
	env: AppEnv,
	request: Request,
	userId: string,
	input: { botId: string; injectionId: string; spotlightId: string; deferred: boolean },
): Promise<SpotlightTickOutcome> {
	try {
		const { response, payload } = await fetchServiceJson(
			env.AGENT_RUNTIME,
			serviceRequest(
				env,
				request,
				`/bots/${encodeURIComponent(input.botId)}/tick`,
				userId,
				JSON.stringify({
					mode: "spotlight",
					injectionIds: [input.injectionId],
					spotlightId: input.spotlightId,
					...(input.deferred ? { deferred: true } : { background: true }),
				}),
			),
		);
		const body = payload as {
			ok?: boolean;
			data?: { run?: { status?: string; error?: string; spotlightDelivery?: unknown } };
			message?: string;
		};
		if (!response.ok || body.ok === false) {
			return { kind: "failed", message: body.message ?? `Tick start failed with status ${response.status}.` };
		}
		return spotlightTickOutcome(body.data?.run, input.deferred);
	} catch (error) {
		return { kind: "failed", message: error instanceof Error ? error.message : "Tick start failed." };
	}
}

/**
 * Read a tick reply. The outer status is the one every runtime version sends.
 * A newer runtime adds a tagged `spotlightDelivery` detail on that status,
 * which this sender reads first. A reply without the detail keeps its legacy
 * meaning.
 */
function spotlightTickOutcome(
	run: { status?: string; error?: string; spotlightDelivery?: unknown } | undefined,
	deferred: boolean,
): SpotlightTickOutcome {
	const detail = run?.spotlightDelivery === undefined ? null : decodeSpotlightTickDetail(run.spotlightDelivery);
	if (detail) {
		switch (detail.kind) {
			case "already_read":
				// A retry after a lost answer, or after a queued visit delivered the
				// Spotlight. The runtime started nothing, and the Spotlight is delivered.
				if (run?.status === "completed") return { kind: "already_read" };
				break;
			case "cancelled":
				if (run?.status === "failed") return { kind: "cancelled" };
				break;
			case "queued_after_busy":
				// The database refused the start, and the runtime holds the queue
				// entry for its next attempt. The owner has nothing to resend.
				if (run?.status === "queued") return { kind: "pending", reason: "retry_after_busy" };
				break;
			default:
				return assertNeverTickDetail(detail);
		}
	}
	switch (run?.status) {
		case "started":
		case "completed":
			return { kind: "started" };
		case "queued":
			// A deferred request is queued by definition; an immediate one is queued
			// only because the participant is mid-visit. Both are read at the end of
			// the visit that is running or due, but the owner-facing reasons differ.
			return { kind: "pending", reason: deferred ? "deferred" : "queued_behind_run" };
		case "already_running":
			return {
				kind: "failed",
				message: "This participant is already in a visit that will not read the spotlight.",
			};
		case "paused":
			return { kind: "failed", message: "This participant is paused, so its spotlight visit did not start." };
		default:
			return { kind: "failed", message: run?.error ?? "The spotlight visit did not start." };
	}
}

function assertNeverTickDetail(detail: never): never {
	throw new Error(`Unhandled spotlight tick detail: ${JSON.stringify(detail)}`);
}
