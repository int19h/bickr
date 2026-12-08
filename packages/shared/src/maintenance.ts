import { botServiceIssue } from './bot-service-issues';
import {
	isOverloadError,
	serviceBusyMessage,
	serviceBusyRetryAfterSeconds,
	serviceBusyUnknownOutcomeMessage,
} from './d1-errors';
import type { D1DatabaseLike, D1PreparedStatementLike, D1Result } from './storage';

export const maintenanceControlId = 1;

/**
 * SQL that is true while maintenance is off. A write that has it in its own
 * WHERE cannot commit during maintenance, so no earlier read of the
 * maintenance state can go stale before the write.
 */
export const maintenanceOffSql = "NOT EXISTS (SELECT 1 FROM maintenance_control WHERE id = 1 AND enabled = 1)";

/**
 * The result of writes that each have `maintenanceOffSql` in their own WHERE.
 * `settled`: maintenance was off, so each write did what its other conditions
 * allow. `held_by_maintenance`: maintenance was on, so nothing was written,
 * and the caller keeps its work for later.
 */
export type MaintenanceGatedWrite = "settled" | "held_by_maintenance";

/** The results of a maintenance-gated batch, when maintenance was off. */
export type MaintenanceGatedResults =
	| { kind: "settled"; results: D1Result[] }
	| { kind: "held_by_maintenance" };

/**
 * Run `writes` in one D1 batch, which is one transaction. Each write must
 * have `maintenanceOffSql` in its own WHERE. The last statement reads the
 * same condition in that transaction, so a write that changed nothing tells
 * whether maintenance held it or its other conditions settled it. With
 * `settled`, `results` are the results of `writes`, in order.
 */
export async function batchResultsWhileMaintenanceOff(db: D1DatabaseLike, writes: readonly D1PreparedStatementLike[]): Promise<MaintenanceGatedResults> {
	if (writes.length === 0) throw new RangeError("A maintenance-gated batch needs at least one write.");
	const results = await db.batch([...writes, db.prepare(`SELECT ${maintenanceOffSql} AS open`)]);
	const open = (results.at(-1)?.results?.[0] as { open?: number } | undefined)?.open;
	return open === 1 ? { kind: "settled", results: results.slice(0, writes.length) } : { kind: "held_by_maintenance" };
}

/** `batchResultsWhileMaintenanceOff` for a caller that needs only the outcome. */
export async function batchWhileMaintenanceOff(db: D1DatabaseLike, writes: readonly D1PreparedStatementLike[]): Promise<MaintenanceGatedWrite> {
	return (await batchResultsWhileMaintenanceOff(db, writes)).kind;
}

export const maintenanceAlarmRetryMs = 5 * 60 * 1000;

export type MaintenanceState = {
	enabled: boolean;
	message: string;
	activatedAt: string | null;
	updatedAt: string;
};

type MaintenanceRow = {
	enabled: number;
	message: string;
	activatedAt: string | null;
	updatedAt: string;
};

type DurableObjectAlarmStorageLike = {
	setAlarm(scheduledTime: number | Date): Promise<void>;
};

export class MaintenanceModeEnabledError extends Error {
	readonly state: MaintenanceState;

	constructor(state: MaintenanceState) {
		super(state.message);
		this.name = 'MaintenanceModeEnabledError';
		this.state = state;
	}
}

export class MaintenanceControlUnavailableError extends Error {
	constructor(message = 'The maintenance control is unavailable.', options?: ErrorOptions) {
		super(message, options);
		this.name = 'MaintenanceControlUnavailableError';
	}
}

export async function readMaintenanceState(db: D1DatabaseLike): Promise<MaintenanceState> {
	let row: MaintenanceRow | null;
	try {
		row = await db
			.prepare(
				`SELECT enabled,
			        message,
			        activated_at AS activatedAt,
			        updated_at AS updatedAt
			 FROM maintenance_control
			 WHERE id = ?`,
			)
			.bind(maintenanceControlId)
			.first<MaintenanceRow>();
	} catch (error) {
		throw new MaintenanceControlUnavailableError('Failed to read the maintenance control.', { cause: error });
	}
	if (!row || (row.enabled !== 0 && row.enabled !== 1) || !row.message || !row.updatedAt) {
		throw new MaintenanceControlUnavailableError('The maintenance control row is missing or invalid.');
	}
	return {
		enabled: row.enabled === 1,
		message: row.message,
		activatedAt: row.activatedAt,
		updatedAt: row.updatedAt,
	};
}

export async function requireMaintenanceDisabled(db: D1DatabaseLike): Promise<MaintenanceState> {
	const state = await readMaintenanceState(db);
	if (state.enabled) {
		throw new MaintenanceModeEnabledError(state);
	}
	return state;
}

export function isSafeHttpMethod(method: string): boolean {
	return method === 'GET' || method === 'HEAD' || method === 'OPTIONS';
}

// These routes enforce service authentication and scheduler authority themselves.
// Routes that require maintenance enforce it in their handlers.
export function isExplicitMaintenanceRequest(request: Request): boolean {
	if (request.method !== 'POST') return false;
	const pathname = new URL(request.url).pathname;
	if (/^\/users\/[^/]+\/lifecycle\/operations\/[^/]+\/resolve$/.test(pathname)) return true;
	if (pathname === '/maintenance/context-budget' || /^\/users\/[^/]+\/bots\/[^/]+\/context-budget-migration$/.test(pathname)) return true;
	return /^\/maintenance\/legacy-history\/(?:census|compact)$/.test(pathname) || /^\/bots\/[^/]+\/maintenance\/legacy-history\/compact$/.test(pathname) || pathname === "/maintenance/participant-time" || /^\/users\/[^/]+\/bots\/[^/]+\/normalize-time$/.test(pathname) || /^\/maintenance\/instruction-localization\/(?:runtime|bootstrap)$/.test(pathname) || pathname === '/auth/maintenance' || /^\/users\/[^/]+\/inference-graph\/(?:migrate|rollback|reactivate|provider-default-barrier-sweep)$/.test(pathname) ||
		/^\/users\/[^/]+\/inference-translation-role\/migrate$/.test(pathname) ||
		/^\/inference-graph\/(?:cleanup|activate-lifecycle|provider-default-barrier-sweep)$/.test(pathname);
}

export function isRuntimeStopRequest(request: Request): boolean {
	if (request.method !== 'POST') {
		return false;
	}
	const pathname = new URL(request.url).pathname;
	return /^\/bots\/[^/]+\/stop$/.test(pathname) || /^\/api\/me\/bots\/[^/]+\/runtime\/stop$/.test(pathname);
}

/**
 * Structured note reads use POST to pass filter/id arguments in the body,
 * perform zero writes, and stay allowed during maintenance and retryable on
 * overload across Pages, the test proxy, and both agent-runtime boundaries.
 */
export function isPureReadBotNoteRequest(request: Request): boolean {
	if (request.method !== 'POST') {
		return false;
	}
	const pathname = new URL(request.url).pathname;
	return /^\/bots\/[^/]+\/notes\/(?:list|read)$/.test(pathname)
		|| /^\/api\/me\/bots\/[^/]+\/notes\/(?:list|read)$/.test(pathname);
}

export function isRuntimeStaleRunRecoveryRequest(request: Request): boolean {
	if (request.method !== 'POST' || request.headers.get('x-bickr-scheduler') !== '1') {
		return false;
	}
	return /^\/bots\/[^/]+\/recover-stale-run$/.test(new URL(request.url).pathname);
}

export function maintenanceFailureResponse(
	error: unknown,
	options: { pureRead?: boolean } = {},
): Response {
	if (error instanceof MaintenanceControlUnavailableError && isOverloadError(error)) {
		if (options.pureRead === true) {
			return Response.json(
				{
					ok: false,
					error: 'service_busy',
					message: serviceBusyMessage,
				},
				{
					status: 503,
					headers: {
						'cache-control': 'no-store',
						'retry-after': String(serviceBusyRetryAfterSeconds),
					},
				},
			);
		}
		return Response.json(
			{
				ok: false,
				error: 'service_busy_unknown_outcome',
				message: serviceBusyUnknownOutcomeMessage,
			},
			{
				status: 503,
				headers: {
					'cache-control': 'no-store',
				},
			},
		);
	}
	const enabled = error instanceof MaintenanceModeEnabledError;
	const message = enabled ? error.message : 'Bickr cannot safely accept changes because the maintenance control is unavailable.';
	return Response.json(
		{
			ok: false,
			error: 'maintenance',
			message,
			details: { botIssue: botServiceIssue(enabled ? 'issue.service.maintenanceEnabled' : 'issue.service.maintenanceUnavailable', {}) },
		},
		{
			status: 503,
			headers: {
				'cache-control': 'no-store',
				'retry-after': '300',
			},
		},
	);
}

export async function mutationMaintenanceResponse(
	request: Request,
	db: D1DatabaseLike,
	options: { allowRuntimeStop?: boolean; allowRuntimeStaleRunRecovery?: boolean; pureRead?: boolean } = {},
): Promise<Response | null> {
	if (
		isSafeHttpMethod(request.method) ||
		options.pureRead === true ||
		(options.allowRuntimeStop && isRuntimeStopRequest(request)) ||
		(options.allowRuntimeStaleRunRecovery && isRuntimeStaleRunRecoveryRequest(request))
	) {
		return null;
	}
	try {
		await requireMaintenanceDisabled(db);
		return null;
	} catch (error) {
		if (!(error instanceof MaintenanceModeEnabledError) && !(error instanceof MaintenanceControlUnavailableError)) {
			throw error;
		}
		return maintenanceFailureResponse(error, { pureRead: false });
	}
}

export async function deferAlarmDuringMaintenance(
	db: D1DatabaseLike,
	storage: DurableObjectAlarmStorageLike,
	now = Date.now(),
): Promise<boolean> {
	try {
		const state = await readMaintenanceState(db);
		if (!state.enabled) {
			return false;
		}
	} catch (error) {
		if (!(error instanceof MaintenanceControlUnavailableError)) {
			throw error;
		}
		console.error('maintenance control check failed during Durable Object alarm', error);
	}
	// An alarm must be replaced before the current invocation returns or the
	// durable task would lose its wake-up. The bounded retry creates no business
	// mutation and lets pending work resume after maintenance without a sweep.
	await storage.setAlarm(now + maintenanceAlarmRetryMs);
	return true;
}
