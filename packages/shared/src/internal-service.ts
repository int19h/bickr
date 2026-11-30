import { botServiceIssueManifest } from "./bot-service-issues";
import { isServiceBusyCode, ServiceBusyError } from "./d1-errors";
import { parseInstructionIssue } from "./instruction-issues";
import { MaintenanceModeEnabledError } from "./maintenance";
import { RepositoryError, type RepositoryErrorDetails } from "./repository-error";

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

function parseServiceErrorDetails(value: unknown): RepositoryErrorDetails | undefined {
	if (!value || typeof value !== "object" || Array.isArray(value)) {
		return undefined;
	}
	const record = value as Record<string, unknown>;
	const parsedBotIssue = record.botIssue !== undefined
		? parseInstructionIssue(botServiceIssueManifest, record.botIssue)
		: null;
	if (!parsedBotIssue) {
		return undefined;
	}
	return { botIssue: parsedBotIssue };
}

/**
 * Decode an internal service JSON envelope, preserving typed overload,
 * maintenance, and repository outcomes (including declared `botIssue` details)
 * instead of collapsing them to generic 500 errors.
 */
export async function decodeInternalServiceResponse<TData = unknown>(
	response: Response,
	fallbackMessage: string,
): Promise<TData> {
	const payload = await response.json().catch(() => null);
	const record = payload && typeof payload === "object" && !Array.isArray(payload)
		? payload as Record<string, unknown>
		: null;
	if (response.ok && record && record.ok !== false) {
		return record.data as TData;
	}
	const code = typeof record?.error === "string" && record.error ? record.error : null;
	const message = typeof record?.message === "string" && record.message ? record.message : fallbackMessage;
	if (isServiceBusyCode(code)) {
		throw new ServiceBusyError(code, message);
	}
	if (code === "maintenance") {
		throw new MaintenanceModeEnabledError({
			enabled: true,
			message,
			activatedAt: null,
			updatedAt: new Date().toISOString(),
		});
	}
	if (isRepositoryErrorCode(code)) {
		throw new RepositoryError(code, message, response.status || 500, parseServiceErrorDetails(record?.details));
	}
	throw new RepositoryError("server_error", fallbackMessage, response.status || 500);
}

export async function assertInternalServiceOk(
	response: Response,
	fallbackMessage: string,
): Promise<void> {
	await decodeInternalServiceResponse(response, fallbackMessage);
}
