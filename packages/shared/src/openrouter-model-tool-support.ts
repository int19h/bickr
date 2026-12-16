import { BodyReadTimeoutError, BodySizeLimitError, readBoundedBytes, withBodyDeadline } from "./bounded-body";
import { openRouterModelHasMeasuredToolSupport, openRouterModelMeasurementId } from "./openrouter-model-capabilities";
import { fetchProviderResponse, ProviderTransportError } from "./provider-transport";

export type OpenRouterModelToolSupport = { kind: "supported" | "unsupported" | "unknown" };

export class OpenRouterModelEndpointError extends Error {
	readonly kind: "http" | "invalid_response";
	readonly status?: number;

	constructor(kind: "http" | "invalid_response", status?: number) {
		super(kind === "http" ? `OpenRouter model endpoints returned HTTP ${status}.` : "OpenRouter returned an invalid model endpoint list.");
		this.name = "OpenRouterModelEndpointError";
		this.kind = kind;
		this.status = status;
	}
}

const cacheTtlMs = 5 * 60_000;
const maxCatalogBytes = 2_000_000;
const maxCachedModels = 128;
const maxModelIdLength = 512;

export function completeOpenRouterModelId(model: string): string | undefined {
	const normalized = model.trim().toLowerCase();
	if (normalized.length > maxModelIdLength || !/^[^/\s]+\/[^/\s]+$/.test(normalized)) return undefined;
	const [author, slug] = normalized.split("/");
	return author === "." || author === ".." || slug === "." || slug === ".." ? undefined : normalized;
}

export function createOpenRouterModelToolSupportLookup(
	fetcher: typeof fetchProviderResponse = fetchProviderResponse,
	now: () => number = Date.now,
) {
	// Only completed public answers cross requests. Bound the number of arbitrary
	// owner-entered IDs retained in an isolate; failed lookups are not cached.
	const cached = new Map<string, { value: OpenRouterModelToolSupport; expiresAt: number }>();
	const load = async (model: string, signal?: AbortSignal): Promise<OpenRouterModelToolSupport> => {
		signal?.throwIfAborted();
		const normalized = completeOpenRouterModelId(model);
		if (!normalized) return { kind: "unknown" };
		const hit = cached.get(normalized);
		if (hit && hit.expiresAt > now()) return hit.value;
		const value = await withBodyDeadline(10_000, signal, async (requestSignal) => {
			const separator = normalized.indexOf("/");
			const author = encodeURIComponent(normalized.slice(0, separator));
			const slug = encodeURIComponent(normalized.slice(separator + 1));
			const response = await fetcher(`https://openrouter.ai/api/v1/models/${author}/${slug}/endpoints`, {
				headers: { accept: "application/json" }, signal: requestSignal,
			});
			if (!response.ok) {
				void response.body?.cancel().catch(() => {});
				throw new OpenRouterModelEndpointError("http", response.status);
			}
			const bytes = await readBoundedBytes(response.body, { maxBytes: maxCatalogBytes, signal: requestSignal });
			let payload: unknown;
			try { payload = JSON.parse(new TextDecoder().decode(bytes)); }
			catch { throw new OpenRouterModelEndpointError("invalid_response"); }
			const data = record(payload).data;
			const endpoints = record(data).endpoints;
			if (!Array.isArray(endpoints) || endpoints.some((endpoint) => !validEndpoint(endpoint))) {
				throw new OpenRouterModelEndpointError("invalid_response");
			}
			if (endpoints.length === 0) return { kind: "unknown" } as const;
			const endpointSupport = endpoints.some(endpointListsTools);
			return endpointSupport || openRouterModelHasMeasuredToolSupport(openRouterModelMeasurementId(normalized))
				? { kind: "supported" } as const
				: { kind: "unsupported" } as const;
		});
		cached.delete(normalized);
		cached.set(normalized, { value, expiresAt: now() + cacheTtlMs });
		while (cached.size > maxCachedModels) {
			const oldest = cached.keys().next().value;
			if (oldest === undefined) break;
			cached.delete(oldest);
		}
		return value;
	};
	return Object.assign(load, { clear: () => cached.clear() });
}

export const loadOpenRouterModelToolSupport = createOpenRouterModelToolSupportLookup();

export function isOpenRouterToolSupportLookupFailure(error: unknown): boolean {
	return error instanceof OpenRouterModelEndpointError || error instanceof BodyReadTimeoutError ||
		error instanceof BodySizeLimitError || error instanceof ProviderTransportError;
}

function endpointListsTools(value: unknown): boolean {
	const parameters = record(value).supported_parameters;
	return Array.isArray(parameters) && parameters.includes("tools");
}

function validEndpoint(value: unknown): boolean {
	if (!value || typeof value !== "object" || Array.isArray(value)) return false;
	const parameters = record(value).supported_parameters;
	return parameters === undefined || Array.isArray(parameters) && parameters.every((parameter) => typeof parameter === "string");
}

function record(value: unknown): Record<string, unknown> {
	return value && typeof value === "object" && !Array.isArray(value) ? value as Record<string, unknown> : {};
}
