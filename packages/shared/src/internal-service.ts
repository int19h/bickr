import { extractPublicBotServiceIssue } from "./bot-service-issues";
import { classifyServiceFailurePrecedence, ServiceBusyError } from "./d1-errors";
import { MaintenanceControlUnavailableError, MaintenanceModeEnabledError } from "./maintenance";
import { projectOwnerEditError } from "./owner-edit-server";
import { RepositoryError, type RepositoryErrorDetails } from "./repository-error";
export {
	projectBotDocument,
	projectBotGroupSummary,
	projectCommentDocument,
	projectForumDocument,
	projectForumSummary,
	projectIndexedDocument,
	projectThreadDocument,
	projectUserDocument,
	projectWorldDocument,
	projectWorldSummary,
} from "./internal-documents";

export const internalServiceHost = "internal.bickr";
export const internalServiceAuthHeader = "x-bickr-internal-auth";

const loopbackHostnames = new Set(["localhost", "127.0.0.1", "[::1]", "::1"]);
let warnedMissingInternalServiceSecret = false;

export function internalServiceUrl(path: string): string {
	return `https://${internalServiceHost}${path}`;
}

export type InternalServiceAuthEnv = {
	INTERNAL_SERVICE_SECRET?: string;
};

export function isLoopbackHostname(hostname: string): boolean {
	return loopbackHostnames.has(hostname.toLowerCase());
}

export function addInternalServiceAuthHeader(headers: Headers, secret: string | undefined): void {
	headers.delete(internalServiceAuthHeader);
	if (hasConfiguredInternalServiceSecret(secret)) {
		headers.set(internalServiceAuthHeader, secret);
	}
}

export function isTrustedInternalServiceRequest(request: Request, secret: string | undefined): boolean {
	const hostname = new URL(request.url).hostname.toLowerCase();
	if (isLoopbackHostname(hostname)) {
		return true;
	}
	if (hostname !== internalServiceHost) {
		return false;
	}
	if (!hasConfiguredInternalServiceSecret(secret)) {
		warnMissingInternalServiceSecret();
		return false;
	}
	return request.headers.get(internalServiceAuthHeader) === secret;
}

function hasConfiguredInternalServiceSecret(secret: string | undefined): secret is string {
	return typeof secret === "string" && secret.length > 0;
}

function warnMissingInternalServiceSecret(): void {
	if (warnedMissingInternalServiceSecret) {
		return;
	}
	warnedMissingInternalServiceSecret = true;
	console.warn(
		"Bickr internal-service auth is not configured; rejecting internal.bickr requests. " +
			"Set INTERNAL_SERVICE_SECRET on every internal service sender and receiver.",
	);
}

const repositoryErrorCodes = new Set<RepositoryError["code"]>([
	"bad_request",
	"conflict",
	"forbidden",
	"not_found",
	"server_error",
	"unauthorized",
]);

function isRepositoryErrorCode(value: unknown): value is RepositoryError["code"] {
	return typeof value === "string" && repositoryErrorCodes.has(value as RepositoryError["code"]);
}

function isPlainRecord(value: unknown): value is Record<string, unknown> {
	return Boolean(value) && typeof value === "object" && !Array.isArray(value);
}

function parseServiceErrorDetails(record: Record<string, unknown>): RepositoryErrorDetails | undefined {
	const parsedBotIssue = extractPublicBotServiceIssue(record);
	const edit = projectOwnerEditError(record);
	if (parsedBotIssue) return { ...edit, botIssue: parsedBotIssue };
	return edit;
}

export type DecodeInternalServiceOptions<TData> = {
	/**
	 * Validate and extract the expected success payload from `record.data`.
	 * Returning `null` rejects the response as a 502 protocol error so a
	 * malformed or unexpected 2xx body can never be treated as an
	 * acknowledgment or blamed on the caller.
	 */
	parseData: (data: unknown) => TData | null;
	/**
	 * Accept a historical HTTP 2xx `{ data: ... }` payload without an explicit
	 * `ok: true` flag (still rejecting any `ok !== undefined` or `error` field).
	 */
	allowOmittedOk?: boolean;
	/**
	 * Optional hook invoked on parsed non-2xx error envelopes before standard
	 * service error decoding (used by lifecycle callers to rehydrate injected
	 * failure metadata).
	 */
	onErrorPayload?: (record: Record<string, unknown>, response: Response) => void;
};

/**
 * Decode an internal service JSON envelope with an explicit expected success
 * shape. A 2xx response must carry valid JSON matching `{ ok: true, data }`
 * (or `{ data }` when `allowOmittedOk` is explicitly enabled and `ok`/`error`
 * are absent) and pass `options.parseData`; any other 2xx response throws a
 * 502 `server_error` protocol failure instead of succeeding or blaming the
 * caller. Non-2xx responses preserve typed overload, maintenance (distinguishing
 * enabled vs unavailable control), and repository outcomes with declared
 * `botIssue` parameters projected by name.
 */
export async function decodeInternalServiceResponse<TData>(
	response: Response,
	fallbackMessage: string,
	options: DecodeInternalServiceOptions<TData>,
): Promise<TData> {
	const payload = await response.json().catch(() => null);
	const record = isPlainRecord(payload) ? payload : null;
	if (response.ok) {
		// Reject any 2xx response that carries contradictory error fields
		// alongside ok/data before invoking the caller's data parser.
		const hasErrorField = record !== null && (record.error !== undefined || record.lifecycleFailure !== undefined);
		const validSuccessEnvelope = Boolean(
			record
			&& !hasErrorField
			&& Object.hasOwn(record, "data")
			&& (
				record.ok === true
				|| (options.allowOmittedOk === true && record.ok === undefined)
			),
		);
		if (validSuccessEnvelope && record) {
			const parsed = options.parseData(record.data);
			if (parsed !== null) {
				return parsed;
			}
		}
		throw new RepositoryError("server_error", fallbackMessage, 502);
	}
	const errorStatus = response.status >= 400 ? response.status : 502;
	if (record) {
		options.onErrorPayload?.(record, response);
		const precedence = classifyServiceFailurePrecedence(record, { status: errorStatus, fallbackMessage });
		if (precedence.kind === "declared_issue") {
			if (precedence.issue.key === "issue.service.maintenanceUnavailable") {
				throw new MaintenanceControlUnavailableError(precedence.message);
			}
			if (precedence.issue.key === "issue.service.maintenanceEnabled") {
				throw new MaintenanceModeEnabledError({
					enabled: true,
					message: precedence.message,
					activatedAt: null,
					updatedAt: new Date().toISOString(),
				});
			}
			const repoCode = isRepositoryErrorCode(precedence.code) ? precedence.code : "server_error";
			const parsedDetails = parseServiceErrorDetails(record);
			throw new RepositoryError(repoCode, precedence.message, errorStatus, {
				...(parsedDetails ?? {}),
				botIssue: precedence.issue,
			});
		}
		if (precedence.kind === "overload") {
			throw new ServiceBusyError(precedence.code, precedence.message);
		}
		if (precedence.code === "maintenance") {
			throw new MaintenanceModeEnabledError({
				enabled: true,
				message: precedence.message ?? fallbackMessage,
				activatedAt: null,
				updatedAt: new Date().toISOString(),
			});
		}
		if (isRepositoryErrorCode(precedence.code)) {
			throw new RepositoryError(
				precedence.code,
				precedence.message ?? fallbackMessage,
				errorStatus,
				parseServiceErrorDetails(record),
			);
		}
	}
	throw new RepositoryError("server_error", fallbackMessage, errorStatus);
}
