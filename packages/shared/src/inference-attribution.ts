import type {
	InferenceAttribution,
	JsonObject,
	JsonValue,
	PublicInferenceAttribution,
} from "./model";
import { InputError } from "./validation";

// This is an explicit public allowlist. Request messages, schemas, tools,
// session identifiers, credentials, and custom endpoints never enter attribution.
const scalarParameters = ["temperature", "top_k", "top_p", "min_p", "frequency_penalty", "presence_penalty", "repetition_penalty", "max_completion_tokens", "max_tokens", "tool_choice", "parallel_tool_calls"] as const;
const reasoningParameters = ["effort", "max_tokens", "enabled", "exclude"] as const;
const providerParameters = ["order", "only", "ignore", "allow_fallbacks", "require_parameters", "data_collection", "sort", "quantizations", "zdr", "enforce_distillable_text"] as const;

function record(value: unknown): Record<string, unknown> {
	return value && typeof value === "object" && !Array.isArray(value) ? value as Record<string, unknown> : {};
}

function publicParameterValue(value: unknown): JsonValue | undefined {
	if (value === null || typeof value === "boolean") return value;
	if (typeof value === "number") return Number.isFinite(value) ? value : undefined;
	if (typeof value === "string") return value;
	if (Array.isArray(value) && value.every((item): item is string => typeof item === "string")) return [...value];
	// Objects require their own allowlist below. This prevents a secret nested
	// under an otherwise allowed provider key from becoming public metadata.
	return undefined;
}

function pick(value: unknown, keys: readonly string[]): JsonObject {
	const input = record(value);
	const output: JsonObject = {};
	for (const key of keys) {
		const safe = publicParameterValue(input[key]);
		if (safe !== undefined) output[key] = safe;
	}
	return output;
}

export function projectPublicInferenceParameters(value: unknown): JsonObject {
	const input = record(value);
	const parameters = pick(input, scalarParameters);
	const runtime = pick(input.bickr, ["contextWindowTokens", "compactionThreshold", "compactionSummaryPercent", "compactionMaxCharacters", "maxToolCallsPerTick", "maxSuccessfulToolCallsPerIteration", "maxGeneratedTokensPerTick", "maxGeneratedTokensPerIteration", "maxGeneratedTokensPerRequest"]);
	if (Object.keys(runtime).length) parameters.bickr = runtime;
	const cache = pick(input.cache_control, ["type", "ttl"]);
	if (Object.keys(cache).length) parameters.cache_control = cache;
	for (const [key, keys] of [["reasoning", reasoningParameters], ["provider", providerParameters]] as const) {
		const values = pick(input[key], keys);
		if (key === "provider") {
			const provider = record(input.provider);
			for (const name of ["max_price", "preferred_min_throughput", "preferred_max_latency"]) {
				const field = provider[name];
				if (typeof field === "number" && Number.isFinite(field)) values[name] = field;
				else {
					const fields = pick(field, ["prompt", "completion", "p50", "p75", "p90", "p99"]);
					if (Object.keys(fields).length) values[name] = fields;
				}
			}
			if (typeof provider.sort !== "string") {
				delete values.sort;
				const sort = pick(provider.sort, ["by", "partition"]);
				if (Object.keys(sort).length) values.sort = sort;
			}
		}
		if (Object.keys(values).length) parameters[key] = values;
	}
	return parameters;
}

const maxInferenceAttributionModelLength = 512;
const maxInferenceAttributionSourceFieldLength = 128;

function isValidAttributionModel(value: unknown): value is string {
	return typeof value === "string" && value.trim().length > 0 && value.length <= maxInferenceAttributionModelLength;
}

function isValidAttributionSourceField(value: unknown): value is string {
	return typeof value === "string" && value.trim().length > 0 && value.length <= maxInferenceAttributionSourceFieldLength;
}

function isValidAttributionRequestSeq(value: unknown): value is number {
	return typeof value === "number" && Number.isSafeInteger(value) && value >= 1;
}

/**
 * Project stored or wire inference attribution into the public shape, stripping
 * historical routing handles (`worldHandle`, `botHandle`) so renames are never
 * exposed through older artifacts.
 */
export function tryProjectPublicInferenceAttribution(
	value: unknown,
	expectedBotId?: string,
): PublicInferenceAttribution | null {
	if (!value || typeof value !== "object" || Array.isArray(value)) return null;
	const input = value as Record<string, unknown>;
	if (!isValidAttributionModel(input.model)) return null;
	if (!input.parameters || typeof input.parameters !== "object" || Array.isArray(input.parameters)) {
		return null;
	}
	if (!input.source || typeof input.source !== "object" || Array.isArray(input.source)) {
		return null;
	}
	const source = input.source as Record<string, unknown>;
	if (
		!isValidAttributionSourceField(source.botId)
		|| (expectedBotId !== undefined && source.botId !== expectedBotId)
		|| !isValidAttributionSourceField(source.runId)
		|| !isValidAttributionRequestSeq(source.requestSeq)
	) {
		return null;
	}
	return {
		model: input.model,
		parameters: projectPublicInferenceParameters(input.parameters),
		source: {
			botId: source.botId,
			runId: source.runId,
			requestSeq: source.requestSeq,
		},
	};
}

export function tryProjectInferenceAttribution(
	value: unknown,
	expectedBotId?: string,
): InferenceAttribution | null {
	if (!value || typeof value !== "object" || Array.isArray(value)) return null;
	const input = value as Record<string, unknown>;
	if (!isValidAttributionModel(input.model)) return null;
	if (!input.parameters || typeof input.parameters !== "object" || Array.isArray(input.parameters)) {
		return null;
	}
	if (!input.source || typeof input.source !== "object" || Array.isArray(input.source)) {
		return null;
	}
	const source = input.source as Record<string, unknown>;
	if (
		!isValidAttributionSourceField(source.botId)
		|| (expectedBotId !== undefined && source.botId !== expectedBotId)
		|| !isValidAttributionSourceField(source.worldHandle)
		|| !isValidAttributionSourceField(source.botHandle)
		|| !isValidAttributionSourceField(source.runId)
		|| !isValidAttributionRequestSeq(source.requestSeq)
	) {
		return null;
	}
	return {
		model: input.model,
		parameters: projectPublicInferenceParameters(input.parameters),
		source: {
			botId: source.botId,
			worldHandle: source.worldHandle,
			botHandle: source.botHandle,
			runId: source.runId,
			requestSeq: source.requestSeq,
		},
	};
}

export function inferenceAttributionForRequest(request: unknown, source: InferenceAttribution["source"]): InferenceAttribution {
	const input = record(request);
	if (!isValidAttributionModel(input.model)) throw new InputError("Inference model is required.");
	return { model: input.model, parameters: projectPublicInferenceParameters(input), source: { ...source } };
}

/** Internal service boundary only. Public input parsers deliberately discard this field. */
export function parseInferenceAttribution(value: unknown, botId: string): InferenceAttribution | undefined {
	if (value === undefined || value === null) return undefined;
	const input = record(value);
	const source = record(input.source);
	if (
		source.botId !== botId
		|| !isValidAttributionSourceField(source.botId)
		|| !isValidAttributionSourceField(source.worldHandle)
		|| !isValidAttributionSourceField(source.botHandle)
		|| !isValidAttributionSourceField(source.runId)
		|| !isValidAttributionRequestSeq(source.requestSeq)
	) {
		throw new InputError("Inference attribution must identify the author and request.");
	}
	return inferenceAttributionForRequest({ ...record(input.parameters), model: input.model }, {
		botId, worldHandle: source.worldHandle, botHandle: source.botHandle, runId: source.runId, requestSeq: source.requestSeq,
	});
}

export function storedPublicInferenceAttribution(
	json: string | null | undefined,
	expectedBotId: string,
): { inferenceAttribution?: PublicInferenceAttribution } {
	if (!json) return {};
	try {
		const projected = tryProjectPublicInferenceAttribution(JSON.parse(json), expectedBotId);
		return projected ? { inferenceAttribution: projected } : {};
	} catch {
		return {};
	}
}

export function storedInferenceAttribution(
	json: string | null | undefined,
	expectedBotId: string,
): { inferenceAttribution?: InferenceAttribution } {
	if (!json) return {};
	try {
		const projected = tryProjectInferenceAttribution(JSON.parse(json), expectedBotId);
		return projected ? { inferenceAttribution: projected } : {};
	} catch {
		return {};
	}
}

/** HTTP headers accept bytes, while handles and provider names can contain Unicode. */
export function inferenceAttributionHeader(attribution: InferenceAttribution): string {
	return JSON.stringify(attribution).replace(/[\u007f-\uffff]/g, character => `\\u${character.charCodeAt(0).toString(16).padStart(4, "0")}`);
}
