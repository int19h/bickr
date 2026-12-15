import type { ApiErrorDetails } from "@bickr/shared/model";
import { BodyReadTimeoutError, withBodyDeadline } from "@bickr/shared/bounded-body";

export type ApiSuccess<T> = { ok: true; data: T };
/** `details` carries typed causes; owner screens branch on it, never on `message`. */
export type ApiFailure = { ok: false; error: string; message: string; details?: ApiErrorDetails; status?: number };
export type ApiResult<T> = ApiSuccess<T> | ApiFailure;

export type ApiRequestOptions = {
	method?: string;
	body?: unknown;
	/** Caller-owned cancellation, e.g. a panel closing mid-request. */
	signal?: AbortSignal;
	/** Upper bound on the whole request, after which it is reported as a timeout. */
	timeoutMs?: number;
	includeFailureStatus?: boolean;
};

export async function api<T = unknown>(
	path: string,
	options?: ApiRequestOptions,
): Promise<ApiResult<T>> {
	try {
		return await withBodyDeadline(options?.timeoutMs, options?.signal, (signal) => requestJson<T>(path, options, signal));
	} catch (error) {
		if (error instanceof BodyReadTimeoutError && error !== options?.signal?.reason) {
			return { ok: false, error: "timeout", message: "The request took too long and was stopped." };
		}
		if (options?.signal?.aborted) {
			return { ok: false, error: "aborted", message: "The request was cancelled." };
		}
		throw error;
	}
}

async function requestJson<T>(
	path: string,
	options: ApiRequestOptions | undefined,
	signal: AbortSignal,
): Promise<ApiResult<T>> {
	const hasBody = options ? Object.prototype.hasOwnProperty.call(options, "body") && options.body !== undefined : false;
	const body =
		hasBody && options?.body instanceof FormData ? options.body
		: hasBody ? JSON.stringify(options?.body)
		: undefined;
	const headers = hasBody && !(options?.body instanceof FormData) ? { "content-type": "application/json" } : undefined;
	let response: Response;
	try {
		response = await fetch(path, {
			body,
			headers,
			method: options?.method ?? "GET",
			signal,
		});
	} catch {
		return { ok: false, error: "network_error", message: "Network request failed." };
	}
	const failure = (result: ApiFailure): ApiFailure =>
		options?.includeFailureStatus ? { ...result, status: response.status } : result;
	let text: string;
	try {
		text = await response.text();
	} catch {
		return failure({ ok: false, error: "network_error", message: "Failed to read the network response." });
	}
	let payload: unknown = null;
	try {
		payload = text ? JSON.parse(text) : null;
	} catch {
		return failure({
			ok: false,
			error: "server_error",
			message: response.ok ? "Response was not JSON." : response.statusText,
		});
	}
	if (payload && typeof payload === "object" && "ok" in payload) {
		const result = payload as ApiResult<T>;
		if (options?.includeFailureStatus && !response.ok && result.ok) {
			return failure({ ok: false, error: "server_error", message: response.statusText });
		}
		return result.ok ? result : failure(result);
	}
	if (response.ok) {
		return { ok: true, data: payload as T };
	}
	return failure({ ok: false, error: "server_error", message: response.statusText || "Request failed." });
}

export async function apiResponseErrorMessage(response: Response): Promise<string> {
	let text = "";
	try {
		text = await response.text();
	} catch {
		return response.statusText || "Failed to read the network response.";
	}
	try {
		const payload = text ? JSON.parse(text) as unknown : null;
		if (payload && typeof payload === "object" && "message" in payload && typeof (payload as { message?: unknown }).message === "string") {
			return (payload as { message: string }).message;
		}
	} catch {
		return response.ok ? "Response was not JSON." : response.statusText || text || "Request failed.";
	}
	return response.statusText || "Request failed.";
}
