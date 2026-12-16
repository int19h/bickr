import { useLayoutEffect, useRef, useState } from "react";
import {
	publicParticipantSummary,
	type BotSummary,
	type OwnedParticipantDetail,
	type PublicParticipantDetail,
	type PublicUser,
} from "@bickr/shared/model";
import { effectivePostingSettings } from "@bickr/shared/posting";
import { api, type ApiFailure, type ApiResult } from "./api";
import { useRequestIdentity } from "./use-request-identity";

export type ParticipantRoute = { homeWorldHandle: string; handle: string };
export type ParticipantIdentity = ParticipantRoute & Pick<BotSummary, "id" | "ownerUserId" | "homeWorldId">;

export function isParticipantView(route: string): boolean {
	return route === "bot-profile" || route === "bot-edit" || route === "bot-loop" || route === "bot-avatar";
}

export function participantRouteOf(route: { route: string; worldHandle?: string | null; botHandle?: string | null }): ParticipantRoute | null {
	return isParticipantView(route.route) && route.worldHandle && route.botHandle
		? { homeWorldHandle: route.worldHandle, handle: route.botHandle } : null;
}

export function participantIdentity(bot: ParticipantIdentity): ParticipantIdentity {
	const { id, ownerUserId, homeWorldId, homeWorldHandle, handle } = bot;
	return { id, ownerUserId, homeWorldId, homeWorldHandle, handle };
}

export function sameParticipantRoute(left: ParticipantRoute, right: ParticipantRoute): boolean {
	return left.handle === right.handle && left.homeWorldHandle === right.homeWorldHandle;
}

export function sameParticipant(left: ParticipantIdentity, right: ParticipantIdentity): boolean {
	return sameParticipantId(left, right) && sameParticipantRoute(left, right);
}

export function sameParticipantId(left: ParticipantIdentity, right: ParticipantIdentity): boolean {
	return left.id === right.id && left.ownerUserId === right.ownerUserId && left.homeWorldId === right.homeWorldId;
}

export function ownerPublicDetail(
	bot: BotSummary, owner?: PublicParticipantDetail["owner"] | PublicUser, read?: PublicParticipantDetail,
): PublicParticipantDetail {
	const summary = publicParticipantSummary(bot, { owner: bot.owner ?? owner });
	return {
		...summary,
		tick: read ? read.tick : bot.tickSettings.enabled ? "enabled" : "paused",
		tickIntervalSeconds: read ? read.tickIntervalSeconds : bot.tickSettings.intervalSeconds,
		...(read ? {
			handle: read.handle,
			homeWorldHandle: read.homeWorldHandle,
			owner: read.owner ?? (owner ? summary.owner : undefined),
			cloneSource: read.cloneSource,
		} : {}),
	};
}

// Cloudflare documents KV reads can lag for 60 seconds or more. We measured 54 seconds.
const savedParticipantDetailWindowMs = 2 * 60 * 1000;

export type SavedParticipantDetail = { bot: BotSummary; receivedAt: number };

export function detailIsLater(left: Pick<BotSummary, "updatedAt">, right: Pick<BotSummary, "updatedAt">): boolean {
	return Date.parse(left.updatedAt) > Date.parse(right.updatedAt);
}

export function savedDetailForRead(
	writes: Map<string, SavedParticipantDetail>, read: ParticipantIdentity & Pick<BotSummary, "updatedAt">,
	requestedRoute?: ParticipantRoute,
): BotSummary | undefined {
	const saved = writes.get(read.id);
	if (!saved || !sameParticipantId(read, saved.bot)) return undefined;
	if (Date.now() - saved.receivedAt >= savedParticipantDetailWindowMs) {
		writes.delete(read.id);
		return undefined;
	}
	if (requestedRoute) {
		if (!sameParticipantRoute(saved.bot, requestedRoute)) return undefined;
		if (!sameParticipantRoute(read, requestedRoute)) return saved.bot;
	}
	return detailIsLater(read, saved.bot) ? undefined : saved.bot;
}

const detailTimeoutMs = 10_000;
const mismatch: ApiFailure = { ok: false, error: "invalid_detail", message: "" };

export function reconcileOwnerDetail(
	writes: Map<string, SavedParticipantDetail>, read: OwnedParticipantDetail, requestedRoute?: ParticipantRoute,
): ApiResult<OwnedParticipantDetail> {
	const saved = savedDetailForRead(writes, read, requestedRoute);
	const readMatchesRoute = !requestedRoute || sameParticipantRoute(read, requestedRoute);
	// A stale document route can signal stale editable fields. Only a write reply for this route can replace it.
	if (!saved) return readMatchesRoute ? { ok: true, data: read } : mismatch;
	const { handle, homeWorldHandle } = readMatchesRoute ? read : saved;
	return { ok: true, data: {
		...saved,
		handle,
		homeWorldHandle,
		owner: read.owner,
		cloneSource: saved.cloneSource ?? read.cloneSource,
		lastActiveAt: read.lastActiveAt,
		nextDueAt: read.nextDueAt,
		inheritedPostingSettings: read.inheritedPostingSettings,
		effectivePostingSettings: read.inheritedPostingSettings
			? effectivePostingSettings(read.inheritedPostingSettings, saved.postingSettings) : read.effectivePostingSettings,
	} };
}

export async function readPublicDetail(target: ParticipantRoute, signal: AbortSignal): Promise<ApiResult<PublicParticipantDetail>> {
	const result = await api<{ bot: PublicParticipantDetail }>(
		`/api/worlds/${encodeURIComponent(target.homeWorldHandle)}/bots/${encodeURIComponent(target.handle)}`,
		{ signal, timeoutMs: detailTimeoutMs, includeFailureStatus: true },
	);
	if (!result.ok) return result;
	const bot = result.data?.bot;
	return bot?.id && bot.ownerUserId && bot.homeWorldId && sameParticipantRoute(bot, target)
		? { ok: true, data: bot }
		: mismatch;
}

export async function readOwnerDetail(
	target: ParticipantIdentity,
	signal: AbortSignal,
): Promise<ApiResult<OwnedParticipantDetail>> {
	const result = await api<{ bot: OwnedParticipantDetail }>(`/api/me/bots/${encodeURIComponent(target.id)}`,
		{ signal, timeoutMs: detailTimeoutMs, includeFailureStatus: true });
	if (!result.ok) return result;
	const bot = result.data?.bot;
	if (bot && bot.ownerUserId !== target.ownerUserId) return { ok: false, error: "unauthorized", message: "" };
	return bot && sameParticipantId(bot, target) ? { ok: true, data: bot } : mismatch;
}

export type DetailRead<T> =
	| { kind: "loading" | "failed"; value?: T }
	| { kind: "ready"; value: T }
	| { kind: "unavailable" | "unauthorized"; value?: undefined };

type ScopedRead<T> = { scope: string | null; state: DetailRead<T> };
type Load<T> = (signal: AbortSignal) => Promise<ApiResult<T>>;

export function useDetailRead<T>(
	scope: string | null,
	load: Load<T>,
	options: {
		retry?: boolean;
		isCurrent?: () => boolean;
		onDeny?: (kind: "unauthorized" | "forbidden") => void;
		onError?: (message: string) => void;
		reconcile?: (read: T) => ApiResult<T>;
	} = {},
) {
	const requests = useRequestIdentity();
	const [stored, setStored] = useState<ScopedRead<T>>({ scope: null, state: { kind: "loading" } });
	const snapshot = useRef(stored);
	const pending = useRef<AbortController | null>(null);
	const settings = useRef({ scope, load, options });

	function publish(nextScope: string | null, state: DetailRead<T>): void {
		snapshot.current = { scope: nextScope, state };
		setStored(snapshot.current);
	}

	function invalidate(): void {
		requests.invalidate();
		pending.current?.abort();
		pending.current = null;
	}

	async function refresh(): Promise<void> {
		const { scope, load, options } = settings.current;
		if (!scope || options.isCurrent?.() === false) return;
		invalidate();
		const controller = new AbortController();
		pending.current = controller;
		const current = requests.begin();
		const isCurrent = () => current() && (options.isCurrent?.() ?? true);
		const value = snapshot.current.scope === scope ? snapshot.current.state.value : undefined;
		publish(scope, { kind: "loading", value });
		let reported = false;
		try {
			for (let attempt = 0; attempt < 2; attempt += 1) {
				const response = await load(controller.signal);
				if (!isCurrent()) return;
				const result = response.ok && options.reconcile ? options.reconcile(response.data) : response;
				if (result.ok) {
					publish(scope, { kind: "ready", value: result.data });
					return;
				}
				const { error, status, message } = result;
				if (error === "unauthorized" || status === 401) {
					publish(scope, { kind: "unauthorized" });
					options.onDeny?.("unauthorized");
					return;
				}
				if (error === "forbidden" || status === 403) {
					publish(scope, { kind: "unauthorized" });
					options.onDeny?.("forbidden");
					return;
				}
				const absent = error === "not_found" || status === 404;
				const temporary = error === "network_error" || error === "timeout" ||
					(status !== undefined ? status >= 500 : error === "server_error" || error === "service_busy");
				if (!absent && !reported) {
					reported = true;
					options.onError?.(message);
				}
				if (options.retry && attempt === 0 && (absent || temporary)) continue;
				publish(scope, absent ? { kind: "unavailable" } : { kind: "failed", value });
				return;
			}
		} finally {
			if (pending.current === controller) pending.current = null;
		}
	}

	useLayoutEffect(() => {
		settings.current = { scope, load, options };
	});
	useLayoutEffect(() => {
		if (snapshot.current.scope !== scope) publish(scope, { kind: "loading" });
		const current = requests.begin();
		// React replays effects in StrictMode. Only the surviving setup sends a GET.
		queueMicrotask(() => {
			if (current() && snapshot.current.state.kind === "loading") void refresh();
		});
		return invalidate;
	}, [scope]);

	return {
		state: stored.scope === scope ? stored.state : { kind: "loading" } as DetailRead<T>,
		snapshot,
		refresh,
		refreshAutomatically() {
			if (snapshot.current.state.kind !== "unauthorized") void refresh();
		},
		invalidate,
		replace(state: DetailRead<T>, nextScope = settings.current.scope) {
			invalidate();
			publish(nextScope, state);
		},
	};
}
