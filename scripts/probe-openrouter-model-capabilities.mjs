#!/usr/bin/env node

import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { createHash } from "node:crypto";
import { isDeepStrictEqual } from "node:util";
import { fileURLToPath } from "node:url";

const scriptDir = path.dirname(fileURLToPath(import.meta.url));
const repoRoot = path.resolve(scriptDir, "..");
const defaultOutputPath = path.join(repoRoot, "packages/shared/src/openrouter-model-capabilities.generated.ts");
const defaultDevVarsPath = path.join(repoRoot, "workers/agent-runtime/.dev.vars");
const openRouterModelsUrl = "https://openrouter.ai/api/v1/models";
const openRouterChatCompletionsUrl = "https://openrouter.ai/api/v1/chat/completions";
const probeMaxCompletionTokens = 256;
const prefillCapabilityVersion = 2;
const requiredToolCapabilityVersion = 2;
const checkpointSchemaVersion = 8;
// Change this version when a probe body, its prerequisites, or its result classification changes.
const probeWriterVersion = 2;
const evidencePrefix = "// OpenRouter probe evidence ";
const legacyEvidenceRecovery = "Run --mode full --reset-checkpoint without --model, --capability, or --only-affected to remeasure the registry.";
const contextLengthCapabilityName = "contextLength";
const compactionReasoningCapabilityName = "compactionReasoning";
const capabilityNames = [
	"prefill",
	"structuredOutputs",
	"requiredToolCalls",
	"disabledReasoning",
	"cacheControl",
	compactionReasoningCapabilityName,
	contextLengthCapabilityName,
];
const capabilityCliNames = new Map([
	["prefill", "prefill"],
	["structuredOutputs", "structured-outputs"],
	["requiredToolCalls", "required-tool-calls"],
	["disabledReasoning", "disabled-reasoning"],
	["cacheControl", "cache-control"],
	[compactionReasoningCapabilityName, "compaction-reasoning"],
	[contextLengthCapabilityName, "context-length"],
]);
const capabilityNameAliases = new Map([
	["prefill", "prefill"],
	["structured-outputs", "structuredOutputs"],
	["structured_outputs", "structuredOutputs"],
	["structuredOutputs", "structuredOutputs"],
	["required-tool-calls", "requiredToolCalls"],
	["required_tool_calls", "requiredToolCalls"],
	["requiredToolCalls", "requiredToolCalls"],
	["disabled-reasoning", "disabledReasoning"],
	["disabled_reasoning", "disabledReasoning"],
	["disabledReasoning", "disabledReasoning"],
	["cache-control", "cacheControl"],
	["cache_control", "cacheControl"],
	["cacheControl", "cacheControl"],
	["compaction-reasoning", compactionReasoningCapabilityName],
	["compaction_reasoning", compactionReasoningCapabilityName],
	[compactionReasoningCapabilityName, compactionReasoningCapabilityName],
	["context-length", contextLengthCapabilityName],
	["context_length", contextLengthCapabilityName],
	[contextLengthCapabilityName, contextLengthCapabilityName],
]);
const allowedOptionNames = new Set([
	"allow-removals", "artifact", "backfill-reasoning-off", "batch-size", "capability", "checkpoint", "concurrency",
	"delay-ms", "dry-run", "help", "input", "keep-unverified-rows", "mode", "model", "only-affected", "output",
	"reset-checkpoint", "timeout-ms",
]);
const pinnedCapabilityEntries = new Map([
	[
		"openrouter/free",
		{
			prefill: legacyPrefillCapabilities(false, "conservative_policy"),
			structuredOutputs: false,
			requiredToolCalls: legacyRequiredToolCapabilities(false, "conservative_policy"),
			disabledReasoning: false,
			cacheControl: false,
			compactionReasoning: {
				support: { kind: "unknown" },
				modelDefault: { kind: "provider_default", relativeOrder: "unknown" },
			},
		},
	],
]);

const compactionReasoningEffortOrder = ["minimal", "low", "medium", "high", "xhigh"];
const compactionReasoningEfforts = new Set(compactionReasoningEffortOrder);
const reasoningOff = { effort: "none", exclude: false };
const providerMatrixCapabilities = ["requiredToolCalls", "prefill"];

const defaultCatalogGuard = { assertCatalogEvidence };

export async function main(argv = process.argv.slice(2), { assertCatalogEvidence } = defaultCatalogGuard) {
	const args = parseArgs(argv);
	if (booleanOption(args, "help")) {
		console.log(usageText());
		return;
	}
	const mode = stringOption(args, "mode", "new");
	if (mode !== "full" && mode !== "new") {
		throw new Error(`--mode must be "full" or "new", got ${JSON.stringify(mode)}.`);
	}
	const outputPath = path.resolve(stringOption(args, "output", defaultOutputPath));
	const inputPath = path.resolve(stringOption(args, "input", outputPath));
	const delayMs = nonNegativeIntegerOption(args, "delay-ms", 1500);
	const timeoutMs = positiveIntegerOption(args, "timeout-ms", 20_000);
	const concurrency = positiveIntegerOption(args, "concurrency", 1);
	const dryRun = booleanOption(args, "dry-run");
	const onlyAffected = booleanOption(args, "only-affected");
	const allowRemovals = booleanOption(args, "allow-removals");
	const batchSize = positiveIntegerOption(args, "batch-size", Number.POSITIVE_INFINITY);
	const checkpointPath = path.resolve(stringOption(args, "checkpoint", path.join(os.tmpdir(), "bickr-openrouter-capability-checkpoint.json")));
	const artifactPath = stringOption(args, "artifact", "");
	const reset = booleanOption(args, "reset-checkpoint");
	const backfill = booleanOption(args, "backfill-reasoning-off");
	const modelFilter = stringArrayOption(args, "model");
	// The PR that publishes the first full pass removes this option, its tests, and the carry path.
	const keepUnverifiedRows = booleanOption(args, "keep-unverified-rows");
	if (keepUnverifiedRows) {
		if (modelFilter.length === 0 || modelFilter.some((id) => !id.trim() || id === "true")) {
			throw new Error("--keep-unverified-rows requires --model MODEL.");
		}
		const conflicts = ["capability", "only-affected", "backfill-reasoning-off"].filter((name) => args.has(name));
		if (conflicts.length > 0) {
			throw new Error(`--keep-unverified-rows cannot be combined with ${conflicts.map((name) => `--${name}`).join(", ")}.`);
		}
	}
	const capabilityFilter = backfill ? new Set(["disabledReasoning"]) : capabilityFilterOption(args);
	if (backfill && (args.has("capability") || modelFilter.length > 0 || onlyAffected || mode !== "new")) {
		throw new Error("--backfill-reasoning-off scans the whole catalog in new mode and selects its own capabilities.");
	}
	const fullCatalogPass = mode === "full" && !onlyAffected && modelFilter.length === 0 &&
		capabilityNames.every((name) => capabilityFilter.has(name));
	const selection = { mode: keepUnverifiedRows ? "full" : mode, onlyAffected, capabilities: capabilityFilter };
	const reconcileOnly = { mode: "new", onlyAffected: false, capabilities: new Set() };

	const { entries: existing, evidence, fingerprint, rowJson } = await readRegistry(inputPath, keepUnverifiedRows);
	const passKey = capabilityProbePassKey(mode, onlyAffected, capabilityFilter, modelFilter, backfill, keepUnverifiedRows);
	if (reset && !dryRun) await fs.rm(checkpointPath, { force: true });
	const checkpoint = reset ? emptyCheckpoint(passKey) : await readCheckpoint(checkpointPath, passKey, fingerprint);
	if (!keepUnverifiedRows && !fullCatalogPass &&
		[...existing.keys()].some((id) => !pinnedCapabilityEntries.has(id) && !evidence?.has(id))) {
		throw new Error(`The input registry lacks current request evidence: ${inputPath}. ${legacyEvidenceRecovery}`);
	}
	checkpoint.inputFingerprints = new Set([fingerprint]);
	applyPinnedCapabilityEntries(existing);

	const key = await openRouterApiKey();
	const limiter = new RequestLimiter(delayMs);
	const models = await fetchOpenRouterTextModels(key);
	assertCatalogRemovalIsSafe(existing, models, allowRemovals);
	const catalogFingerprint = capabilityProbeCatalogFingerprint(models);
	const currentIds = new Set(models.map(({ id }) => id));
	if (keepUnverifiedRows) {
		const missing = modelFilter.filter((id) => !currentIds.has(id));
		if (missing.length > 0) {
			throw new Error(`--keep-unverified-rows cannot measure models missing from the catalog: ${missing.join(", ")}.`);
		}
	}
	for (const id of checkpoint.observations.keys()) {
		if (!currentIds.has(id)) checkpoint.observations.delete(id);
	}
	if (backfill && (existing.size !== currentIds.size || models.some(({ id }) => !existing.has(id)))) {
		throw new Error("The reasoning-off backfill requires an existing row for each current catalog model and no retired rows.");
	}
	const requestedIds = modelFilter.length > 0 ? new Set(modelFilter) : currentIds;
	const canCreateCompleteEntry = capabilityNames.every((name) => capabilityFilter.has(name));
	const selected = new Set(models
		.map(({ id }) => id)
		.filter((id) => requestedIds.has(id) && !pinnedCapabilityEntries.has(id))
		.filter((id) => existing.has(id) || (!onlyAffected && canCreateCompleteEntry)));
	const totals = checkpoint.totals;
	const providerCatalogs = new Map();
	const readEndpoints = (models) => runWithConcurrency(models, Math.min(4, concurrency), async ({ id }) => {
		providerCatalogs.set(id, await fetchEligibleOpenRouterProviderCatalog(id, key, timeoutMs, totals));
	});
	// Retained rows must pass the same evidence rules even when excluded by a
	// selector. Defer endpoint reads for new rows until their batch.
	await readEndpoints(models.filter(({ id }) => !pinnedCapabilityEntries.has(id) &&
		(existing.has(id) || (selected.has(id) && checkpoint.observations.has(id)))));

	const next = new Map();
	const nextEvidence = new Map();
	const plans = new Map();
	const pending = [];
	const unready = new Set();
	const carried = new Map();
	const unverifiedRowWarnings = keepUnverifiedRows ? [] : undefined;
	const prepare = (model, rowSelection = selected.has(model.id) ? selection : reconcileOnly) => planModelProbes(
		model, providerCatalogs.get(model.id), evidence?.get(model.id) ?? [],
		checkpoint.observations.get(model.id) ?? [], rowSelection,
	);
	const stage = (model, plan) => {
		const { capabilities, observations } = projectModelRow(model, plan, existing.get(model.id));
		const progress = checkpoint.observations.get(model.id);
		if (progress) {
			const currentProgress = observations.filter(({ request }) => findObservation(request, progress));
			// Presence also records completion for a row with no chat jobs.
			checkpoint.observations.set(model.id, currentProgress);
		}
		next.set(model.id, capabilities);
		nextEvidence.set(model.id, observations);
		unready.delete(model.id);
	};
	for (const model of models) {
		const { id } = model;
		if (pinnedCapabilityEntries.has(id)) continue;
		if (keepUnverifiedRows && existing.has(id) && !selected.has(id) && !evidence?.has(id)) {
			const row = existing.get(id);
			next.set(id, row);
			carried.set(id, rowJson.get(id));
			const problems = carriedRowCatalogProblems(model, providerCatalogs.get(id), row);
			if (problems.length > 0) {
				unverifiedRowWarnings.push({ model: id, problems });
				console.warn(`Carried unverified row ${id}: ${problems.join("; ")}`);
			}
			continue;
		}
		if (existing.has(id)) unready.add(id);
		if (providerCatalogs.has(id)) {
			const plan = prepare(model);
			plans.set(id, plan);
			if (pendingProbeJobs(plan).length === 0) {
				stage(model, plan);
				continue;
			}
		}
		if (selected.has(id)) pending.push(model);
	}
	const batch = pending.slice(0, batchSize);
	for (const model of pending.slice(batch.length)) {
		if (!unready.has(model.id)) continue;
		// A row can await a requested remeasurement while its saved evidence
		// still matches the catalog. Publish that evidence until its turn.
		const retained = prepare(model, reconcileOnly);
		if (pendingProbeJobs(retained).length === 0) stage(model, retained);
	}
	await readEndpoints(batch.filter(({ id }) => !providerCatalogs.has(id)));
	for (const model of batch) {
		if (!plans.has(model.id)) plans.set(model.id, prepare(model));
	}
	const capabilityProjection = emptyCapabilityProbeProjection();
	for (const { id } of batch) {
		addCapabilityProbeProjection(capabilityProjection, projectProbePlan(plans.get(id), capabilityFilter));
	}
	const reasoningOffTargets = backfill ? pending.map(({ id }) => id) : undefined;
	const startedAt = checkpoint.startedAt;
	console.log(`OpenRouter returned ${models.length} text-output models.`);
	console.log(
		`${dryRun ? "Projecting" : "Probing"} ${batch.length} model(s) in ${mode} mode with concurrency=${concurrency}, delay=${delayMs}ms, onlyAffected=${onlyAffected}, capabilities=${capabilityFilterLabel(capabilityFilter)}.`,
	);
	console.log(
		`Capability projection: ${capabilityProjection.logicalProbes} logical probe(s), ` +
		`${capabilityProjection.minimumActualHttpRequests}-${capabilityProjection.maximumActualHttpRequests} actual HTTP request(s), ` +
		`known-priced upper subtotal $${capabilityProjection.knownPricedUpperSubtotalUsd.toFixed(6)}.`,
	);
	if (dryRun) {
		if (artifactPath) {
			await writeRefreshArtifact(path.resolve(artifactPath), {
				schemaVersion: checkpointSchemaVersion,
				dryRun,
				startedAt,
				finishedAt: new Date().toISOString(),
				catalogFingerprint,
				catalogModelCount: models.length,
				catalogCoverage: capabilityProbeCatalogCoverage(models, [...next.keys(), ...batch.map(({ id }) => id)]),
				capabilityProbeProjection: capabilityProjection,
				unverifiedRowWarnings,
				reasoningOffTargets,
				requests: 0,
				metadataRequests: totals.metadataRequests,
				promptTokens: 0,
				completionTokens: 0,
				spendUsd: 0,
			});
		}
		console.log("Dry run: no chat requests were sent and no registry or checkpoint was written.");
		return;
	}

	let checkpointWrite = Promise.resolve();
	const saveCheckpoint = () => {
		checkpointWrite = checkpointWrite.then(() => writeCheckpoint(checkpointPath, checkpoint));
		return checkpointWrite;
	};
	let completed = 0;
	await runWithConcurrency(batch, concurrency, async (model) => {
		const plan = plans.get(model.id);
		const cached = checkpoint.observations.get(model.id) ?? [];
		checkpoint.observations.set(model.id, cached);
		await executeProbePlan(plan, key, limiter, timeoutMs, totals, async (observation) => {
			const old = findObservation(observation.request, cached);
			if (old) cached.splice(cached.indexOf(old), 1);
			cached.push(observation);
			await saveCheckpoint();
		});
		stage(model, plan);
		await saveCheckpoint();
		completed += 1;
		console.log(`${completed}/${batch.length} ${model.id}: ${capabilitySummary(next.get(model.id))}`);
	});

	if (unready.size > 0) {
		throw new Error(`Generated evidence contradicts the catalog. Finish the refresh before publishing. Rows need current request evidence: ${[...unready].join(", ")}. ${legacyEvidenceRecovery}`);
	}
	applyPinnedCapabilityEntries(next);
	const written = entriesForCurrentModels(next, currentIds);
	assertCatalogEvidence(written.filter(([id]) => !carried.has(id)), new Map(models.map((model) => [model.id, model])), providerCatalogs);
	const output = generatedRegistryText(written, nextEvidence, carried);
	checkpoint.inputFingerprints.add(sha256(output));
	await saveCheckpoint();
	await atomicWrite(outputPath, output);
	console.log(`Wrote ${written.length} capability entries to ${path.relative(repoRoot, outputPath)}.`);
	if (artifactPath) {
		await writeRefreshArtifact(path.resolve(artifactPath), {
			schemaVersion: checkpointSchemaVersion,
			dryRun,
			startedAt,
			finishedAt: new Date().toISOString(),
			catalogFingerprint,
			catalogModelCount: models.length,
			processedModelCount: checkpoint.observations.size,
			processedProbeCount: [...checkpoint.observations.values()].reduce((count, observations) => count + observations.length, 0),
			catalogCoverage: capabilityProbeCatalogCoverage(models, next.keys()),
			capabilityProbeProjection: capabilityProjection,
			unverifiedRowWarnings,
			reasoningOffTargets,
			...totals,
		});
	}
}

export function parseArgs(values) {
	const parsed = new Map();
	for (let index = 0; index < values.length; index += 1) {
		const item = values[index];
		if (!item.startsWith("--")) {
			throw new Error(`Unexpected positional argument ${JSON.stringify(item)}.`);
		}
		const raw = item.slice(2);
		const equalsIndex = raw.indexOf("=");
		const key = equalsIndex >= 0 ? raw.slice(0, equalsIndex) : raw;
		if (!allowedOptionNames.has(key)) {
			throw new Error(`Unknown option --${key}.\n${usageText()}`);
		}
		const value = equalsIndex >= 0 ? raw.slice(equalsIndex + 1) : values[index + 1]?.startsWith("--") || values[index + 1] === undefined ? "true" : values[++index];
		const current = parsed.get(key);
		if (current === undefined) {
			parsed.set(key, [value]);
		} else {
			current.push(value);
		}
	}
	return parsed;
}

function usageText() {
	return [
		"Usage: node scripts/probe-openrouter-model-capabilities.mjs [options]",
		"  --mode new|full --capability NAME --model MODEL",
		"  --keep-unverified-rows (requires --model and carries unverified rows unchanged)",
		"  --backfill-reasoning-off (fill missing model and provider evidence across the catalog)",
		"  --batch-size N --checkpoint PATH --reset-checkpoint",
		"  A checkpoint resumes the same pass and input. Reset it to start a different pass.",
		`  ${legacyEvidenceRecovery}`,
		"  --artifact PATH --allow-removals --dry-run --only-affected",
		"  --concurrency N --delay-ms N --timeout-ms N --input PATH --output PATH",
	].join("\n");
}

function stringOption(options, key, fallback) {
	return options.get(key)?.at(-1) ?? fallback;
}

function nonNegativeIntegerOption(options, key, fallback) {
	const value = options.get(key)?.at(-1);
	if (value === undefined) {
		return fallback;
	}
	const parsed = Number(value);
	if (!Number.isSafeInteger(parsed) || parsed < 0) {
		throw new Error(`--${key} must be a non-negative integer.`);
	}
	return parsed;
}

function positiveIntegerOption(options, key, fallback) {
	const value = options.get(key)?.at(-1);
	if (value === undefined) return fallback;
	const parsed = Number(value);
	if (!Number.isSafeInteger(parsed) || parsed < 1) throw new Error(`--${key} must be a positive integer.`);
	return parsed;
}

function booleanOption(options, key) {
	return options.get(key)?.at(-1) === "true";
}

function stringArrayOption(options, key) {
	return options.get(key) ?? [];
}

function capabilityFilterOption(options) {
	const raw = stringArrayOption(options, "capability");
	if (raw.length === 0 || raw.includes("all")) {
		return new Set(capabilityNames);
	}
	const filter = new Set();
	for (const item of raw) {
		const capability = capabilityNameAliases.get(item);
		if (!capability) {
			throw new Error(`Unknown --capability ${JSON.stringify(item)}. Expected all, ${[...capabilityNameAliases.keys()].join(", ")}.`);
		}
		filter.add(capability);
	}
	return filter;
}

function capabilityFilterLabel(filter) {
	return [...filter].map((capability) => capabilityCliNames.get(capability) ?? capability).join(",");
}

function disabledReasoningProbeForModel(model) {
	return model.reasoning?.mandatory === true ? "required_tool_call" : "plain";
}

function catalogEvidenceProblems(model, providerCatalog, row) {
	const problems = [];
	const batch = model.id.endsWith(":batch");
	if (batch) {
		if (row.disabledReasoning || row.disabledReasoningProbe !== undefined) {
			problems.push("batch rows have no synchronous reasoning-off acceptance probe");
		}
	} else if (row.disabledReasoningProbe !== disabledReasoningProbeForModel(model)) {
		problems.push("disabledReasoning requires evidence from the current request shape");
	}
	const providerNames = providerCatalog.map(({ provider }) => provider);
	const offShape = reasoningOffProviderShape(model, row.disabledReasoning);
	for (const capability of providerMatrixCapabilities) {
		const matrix = row[capability].providers;
		if (matrix.length !== providerNames.length || matrix.some(({ provider }, index) => provider !== providerNames[index])) {
			problems.push(`${capability} provider rows differ from the endpoint list`);
		}
		if (matrix.some(({ reasoningOff }) => !observationMatchesShape(reasoningOff, offShape))) {
			problems.push(`${capability} reasoning-off applicability differs from the model decision`);
		}
		if (batch && providerObservations(row[capability]).some(isConclusiveProviderObservation)) {
			problems.push(`${capability} batch rows have no synchronous provider evidence`);
		}
	}
	const evidence = row.modelReasoningOff;
	if (providerNames.length > 0) {
		if (evidence !== undefined) problems.push("model observations require an empty endpoint list");
	} else if (evidence?.requiredToolCalls === undefined || evidence.prefill === undefined) {
		problems.push("an empty endpoint list requires both model observations");
	} else if (model.reasoning?.mandatory === true && row.disabledReasoning !== (evidence.requiredToolCalls === "supported")) {
		problems.push("disabledReasoning disagrees with the required-tool observation");
	} else if (batch && (evidence.prefill !== "unknown" || evidence.requiredToolCalls !== "unknown")) {
		problems.push("batch model observations must be unknown");
	}
	return problems;
}

function carriedRowCatalogProblems(model, providers, row) {
	const problems = catalogEvidenceProblems(model, providers, row);
	if (row.contextLength !== modelContextLengthForModel(model)) {
		problems.push("contextLength differs from the catalog");
	}
	if (!isDeepStrictEqual(row.compactionReasoning, compactionReasoningCapabilitiesFromModelMetadata(model))) {
		problems.push("compactionReasoning differs from the catalog");
	}
	return problems;
}

export function assertCatalogEvidence(entries, modelsById, providerCatalogs) {
	const invalid = entries.flatMap(([id, row]) => {
		if (pinnedCapabilityEntries.has(id)) return [];
		const catalog = providerCatalogs.get(id);
		const model = modelsById.get(id);
		const problems = model && catalog ? catalogEvidenceProblems(model, catalog, row) : ["missing endpoint metadata"];
		return problems.length === 0 ? [] : [`${id}: ${problems.join("; ")}`];
	});
	if (invalid.length > 0) {
		throw new Error(`Generated evidence contradicts the catalog. Finish the refresh before publishing.\n${invalid.join("\n")}`);
	}
}

function capabilitySummary(capabilities) {
	const requiredTools = providerObservations(capabilities.requiredToolCalls).map(({ status }) => status).join("/");
	return [
		`prefill=${capabilities.prefill.providers.length}_providers:${providerObservations(capabilities.prefill).map(({ status }) => status).join("/") || "unobserved"}`,
		`structured=${capabilities.structuredOutputs}`,
		`required_tools=${capabilities.requiredToolCalls.providers.length}_providers:${requiredTools || "unobserved"}`,
		`reasoning_none=${capabilities.disabledReasoning}`,
		`cache_control=${capabilities.cacheControl}`,
		`compaction_reasoning=${capabilities.compactionReasoning.support.kind}`,
		`compaction_default=${capabilities.compactionReasoning.modelDefault.kind}`,
		`context_length=${capabilities.contextLength}`,
	].join(" ");
}

function providerObservations(capabilities) {
	return capabilities.providers.flatMap((provider) => [provider.providerDefault, provider.reasoningOff, provider.reasoningOn]);
}

function isConclusiveProviderObservation({ status }) {
	return status === "supported" || status === "unsupported";
}

function applyPinnedCapabilityEntries(entries) {
	// openrouter/free is a multi-dispatch route. A single successful probe only
	// describes the backend selected for that request, so keep the generated
	// table aligned with the conservative runtime policy.
	for (const [model, capabilities] of pinnedCapabilityEntries) {
		entries.set(model, capabilities);
	}
}

async function openRouterApiKey() {
	if (process.env.OPENROUTER_API_KEY) {
		return process.env.OPENROUTER_API_KEY.trim();
	}
	try {
		const text = await fs.readFile(defaultDevVarsPath, "utf8");
		for (const line of text.split(/\r?\n/)) {
			const match = /^\s*OPENROUTER_API_KEY\s*=\s*(.*?)\s*$/.exec(line);
			if (match?.[1]) {
				return match[1].replace(/^['"]|['"]$/g, "").trim();
			}
		}
	} catch {
		// A missing local dev vars file is fine; OpenRouter also exposes public model metadata.
	}
	return "";
}

export async function readExistingEntries(filePath) {
	return (await readRegistry(filePath)).entries;
}

async function readRegistry(filePath, preserveRows = false) {
	let text;
	try {
		text = await fs.readFile(filePath, "utf8");
	} catch (error) {
		if (error?.code === "ENOENT") {
			return { entries: new Map(), evidence: undefined, fingerprint: null };
		}
		throw error;
	}
	const match = /generatedOpenRouterModelCapabilityEntries(?:\s*:\s*readonly\s+GeneratedOpenRouterModelCapabilityEntry\[\])?\s*=\s*(\[[\s\S]*?\n\])(?:\s*as const)?/.exec(text);
	if (!match) throw new Error(`Existing generated capability file is malformed: ${filePath}`);
	const arrayJson = match[1];
	const entries = JSON.parse(preserveRows ? arrayJson.replace(/,\s*\]$/, "\n]") : arrayJson.replace(/,\s*\]/g, "\n]"));
	validateCapabilityEntriesInput(entries, filePath);
	const upgraded = entries.map(([model, capabilities]) => [model, upgradeLegacyModelCapabilities(capabilities)]);
	validateCapabilityEntries(upgraded, filePath);
	const evidenceLines = text.slice(match.index + match[0].length).split("\n")
		.filter((line) => line.startsWith(evidencePrefix));
	let evidence;
	if (evidenceLines.length > 0) {
		const format = evidenceLines.shift();
		if (format === `${evidencePrefix}v${probeWriterVersion}`) {
			evidence = readObservationEntries(evidenceLines.map((line) => JSON.parse(line.slice(evidencePrefix.length))));
		}
	}
	const rowJson = preserveRows ? registryRowJson(arrayJson, entries) : undefined;
	return { entries: new Map(upgraded), evidence, fingerprint: sha256(text), rowJson };
}

function registryRowJson(arrayJson, entries) {
	// The parsed table is an array of pairs. Preserve the source of each pair,
	// skipping brackets inside strings, so an unverified row keeps its exact JSON.
	const rows = new Map();
	let depth = 0;
	let quoted = false;
	let start;
	let entry = 0;
	for (let index = 0; index < arrayJson.length; index += 1) {
		const character = arrayJson[index];
		if (quoted && character === "\\") {
			index += 1;
		} else if (character === '"') {
			quoted = !quoted;
		} else if (!quoted && character === "[") {
			if (depth === 1) start = index;
			depth += 1;
		} else if (!quoted && character === "]") {
			depth -= 1;
			if (depth === 1) rows.set(entries[entry++][0], arrayJson.slice(start, index + 1));
		}
	}
	return rows;
}

export function validateCapabilityEntries(entries, source = "capability entries") {
	if (!Array.isArray(entries)) throw new Error(`Generated capability entries are malformed: ${source}`);
	const ids = new Set();
	for (const entry of entries) {
		if (!Array.isArray(entry) || entry.length !== 2 || typeof entry[0] !== "string" || !entry[0] || ids.has(entry[0])) {
			throw new Error(`Generated capability entry is malformed or duplicated: ${source}`);
		}
		ids.add(entry[0]);
		validateModelCapabilities(entry[1], `${source} (${entry[0]})`);
	}
}

function validateModelCapabilities(value, source) {
	assertExactRecord(value, [
		"cacheControl", "compactionReasoning", "contextLength", "disabledReasoning",
		"disabledReasoningProbe", "modelReasoningOff", "prefill", "requiredToolCalls", "structuredOutputs",
	], ["cacheControl", "compactionReasoning", "disabledReasoning", "prefill", "requiredToolCalls", "structuredOutputs"], source);
	for (const key of ["cacheControl", "disabledReasoning", "structuredOutputs"]) {
		if (typeof value[key] !== "boolean") throw new Error(`Generated capability ${source}.${key} must be boolean.`);
	}
	if (value.disabledReasoningProbe !== undefined &&
		value.disabledReasoningProbe !== "plain" && value.disabledReasoningProbe !== "required_tool_call") {
		throw new Error(`Generated capability ${source}.disabledReasoningProbe has an invalid request shape.`);
	}
	if (value.contextLength !== undefined && (!Number.isSafeInteger(value.contextLength) || value.contextLength < 1)) {
		throw new Error(`Generated capability ${source}.contextLength must be a positive integer.`);
	}
	validateCompactionReasoningCapabilities(value.compactionReasoning, source);
	validatePrefillCapabilities(value.prefill, source);
	validateRequiredToolCapabilities(value.requiredToolCalls, source);
	if (value.modelReasoningOff !== undefined) {
		const evidence = value.modelReasoningOff;
		const evidenceSource = `${source}.modelReasoningOff`;
		assertExactRecord(evidence, ["prefill", "requiredToolCalls"], ["requiredToolCalls"], evidenceSource);
		for (const status of Object.values(evidence)) {
			if (!requiredToolStatuses.has(status) || status === "not_applicable") {
				throw new Error(`Generated capability ${evidenceSource} has an invalid observation status.`);
			}
		}
	}
}

/**
 * The checked-in table historically used booleans for provider-interaction
 * capabilities. Accept those shapes only while reading an old table, then
 * upgrade them before they can enter checkpoints, probe decisions, or output.
 */
function validateCapabilityEntriesInput(entries, source) {
	if (!Array.isArray(entries)) throw new Error(`Generated capability entries are malformed: ${source}`);
	const ids = new Set();
	for (const entry of entries) {
		if (!Array.isArray(entry) || entry.length !== 2 || typeof entry[0] !== "string" || !entry[0] || ids.has(entry[0])) {
			throw new Error(`Generated capability entry is malformed or duplicated: ${source}`);
		}
		ids.add(entry[0]);
		const capabilities = entry[1];
		const prefill = capabilities?.prefill;
		const requiredToolCalls = capabilities?.requiredToolCalls;
		if (typeof requiredToolCalls !== "boolean" && requiredToolCalls?.version === 1) {
			validateLegacyRequiredToolCapabilities(requiredToolCalls, `${source} (${entry[0]}).requiredToolCalls`);
		}
		if (typeof prefill !== "boolean" && prefill?.version !== prefillCapabilityVersion) {
			throw new Error(`Legacy prefill capability is malformed: ${source} (${entry[0]}).prefill`);
		}
		validateModelCapabilities(upgradeLegacyModelCapabilities(capabilities), `${source} (${entry[0]})`);
	}
}

function upgradeLegacyModelCapabilities(capabilities) {
	const prefill = capabilities?.prefill;
	const requiredToolCalls = capabilities?.requiredToolCalls;
	return {
		...capabilities,
		prefill: typeof prefill === "boolean" ? legacyPrefillCapabilities(prefill, "legacy_boolean") : prefill,
		requiredToolCalls: typeof requiredToolCalls === "boolean" || requiredToolCalls?.version === 1
			? legacyRequiredToolCapabilities(
				typeof requiredToolCalls === "boolean" ? requiredToolCalls : Boolean(requiredToolCalls.fallback?.supported),
				typeof requiredToolCalls === "boolean" ? "legacy_boolean" : requiredToolCalls.fallback?.source ?? "legacy_boolean",
			)
			: requiredToolCalls,
	};
}

function validatePrefillCapabilities(value, source) {
	assertExactRecord(value, ["fallback", "kind", "providers", "version"], ["fallback", "kind", "providers", "version"], `${source}.prefill`);
	if (value.kind !== "provider_matrix" || value.version !== prefillCapabilityVersion || !Array.isArray(value.providers)) {
		throw new Error(`Generated capability ${source} has an unsupported prefill schema version.`);
	}
	let previousProvider;
	const providerNames = new Set();
	for (const row of value.providers) {
		assertExactRecord(row, ["provider", "providerDefault", "reasoningOff", "reasoningOn"],
			["provider", "providerDefault", "reasoningOff", "reasoningOn"], `${source}.prefill.providers`);
		if (typeof row.provider !== "string" || !row.provider || row.provider !== row.provider.trim().toLowerCase() || providerNames.has(row.provider) ||
			previousProvider !== undefined && codeUnitCompare(previousProvider, row.provider) >= 0) {
			throw new Error(`Generated capability ${source} has a malformed, duplicate, or unordered prefill provider slug.`);
		}
		providerNames.add(row.provider);
		previousProvider = row.provider;
		validateRequiredToolObservation(row.providerDefault, false, `${source}.prefill.${row.provider}.providerDefault`);
		validateRequiredToolObservation(row.reasoningOff, false, `${source}.prefill.${row.provider}.reasoningOff`);
		validateRequiredToolObservation(row.reasoningOn, true, `${source}.prefill.${row.provider}.reasoningOn`);
	}
	assertExactRecord(value.fallback, ["source", "supported"], ["source", "supported"], `${source}.prefill.fallback`);
	if (typeof value.fallback.supported !== "boolean" || !["legacy_boolean", "custom_provider_policy", "conservative_policy"].includes(value.fallback.source)) {
		throw new Error(`Generated capability ${source} has an invalid prefill fallback.`);
	}
}

function validateLegacyRequiredToolCapabilities(value, source) {
	assertExactRecord(value, ["fallback", "providerDefault", "reasoningOff", "reasoningOn", "version"],
		["fallback", "providerDefault", "reasoningOff", "reasoningOn", "version"], source);
	if (value.version !== 1 || typeof value.fallback?.supported !== "boolean") {
		throw new Error(`Legacy required-tool capability is malformed: ${source}`);
	}
}

function validateCompactionReasoningCapabilities(value, source) {
	assertExactRecord(value, ["modelDefault", "support"], ["modelDefault", "support"], `${source}.compactionReasoning`);
	const support = value.support;
	assertExactRecord(support, ["efforts", "kind"], ["kind"], `${source}.compactionReasoning.support`);
	if (!new Set(["known", "partially_known", "unknown", "unsupported"]).has(support.kind)) {
		throw new Error(`Generated capability ${source} has an invalid compaction support kind.`);
	}
	if (support.kind === "known" || support.kind === "partially_known") {
		if (!Array.isArray(support.efforts) || support.efforts.some((effort) => !compactionReasoningEfforts.has(effort)) ||
			new Set(support.efforts).size !== support.efforts.length || support.kind === "known" && support.efforts.length === 0) {
			throw new Error(`Generated capability ${source} has invalid compaction efforts.`);
		}
	} else if (support.efforts !== undefined) {
		throw new Error(`Generated capability ${source} has efforts for a non-effort support kind.`);
	}
	const modelDefault = value.modelDefault;
	assertExactRecord(modelDefault, ["effort", "kind", "relativeOrder"], ["kind"], `${source}.compactionReasoning.modelDefault`);
	switch (modelDefault.kind) {
		case "absent":
			if (Object.keys(modelDefault).length !== 1) throw new Error(`Generated capability ${source} has malformed absent model-default metadata.`);
			break;
		case "explicit_effort":
			if (!compactionReasoningEfforts.has(modelDefault.effort) || Object.keys(modelDefault).length !== 2) {
				throw new Error(`Generated capability ${source} has malformed explicit model-default metadata.`);
			}
			break;
		case "provider_default":
			if (!["below_minimal", "above_xhigh", "unknown"].includes(modelDefault.relativeOrder) || Object.keys(modelDefault).length !== 2) {
				throw new Error(`Generated capability ${source} has malformed provider-default metadata.`);
			}
			break;
		default: throw new Error(`Generated capability ${source} has an invalid model-default kind.`);
	}
}

function validateRequiredToolCapabilities(value, source) {
	assertExactRecord(
		value,
		["fallback", "kind", "providers", "version"],
		["fallback", "kind", "providers", "version"],
		`${source}.requiredToolCalls`,
	);
	if (value.kind !== "provider_matrix" || value.version !== requiredToolCapabilityVersion || !Array.isArray(value.providers)) {
		throw new Error(`Generated capability ${source} has an unsupported required-tool schema version.`);
	}
	const providerNames = new Set();
	let previousProvider;
	for (const provider of value.providers) {
		assertExactRecord(provider, ["provider", "providerDefault", "reasoningOff", "reasoningOn"],
			["provider", "providerDefault", "reasoningOff", "reasoningOn"], `${source}.requiredToolCalls.providers`);
		if (typeof provider.provider !== "string" || !provider.provider || provider.provider !== provider.provider.trim().toLowerCase() || providerNames.has(provider.provider)) {
			throw new Error(`Generated capability ${source} has a malformed or duplicate provider slug.`);
		}
		providerNames.add(provider.provider);
		if (previousProvider !== undefined && codeUnitCompare(previousProvider, provider.provider) >= 0) {
			throw new Error(`Generated capability ${source} provider rows must be in canonical order.`);
		}
		previousProvider = provider.provider;
		validateRequiredToolObservation(provider.providerDefault, false, `${source}.requiredToolCalls.${provider.provider}.providerDefault`);
		validateRequiredToolObservation(provider.reasoningOff, false, `${source}.requiredToolCalls.${provider.provider}.reasoningOff`);
		validateRequiredToolObservation(provider.reasoningOn, true, `${source}.requiredToolCalls.${provider.provider}.reasoningOn`);
	}
	assertExactRecord(value.fallback, ["source", "supported"], ["source", "supported"], `${source}.requiredToolCalls.fallback`);
	if (typeof value.fallback.supported !== "boolean" || value.fallback.source === "probe" || !requiredToolSources.has(value.fallback.source)) {
		throw new Error(`Generated capability ${source} has an invalid required-tool fallback.`);
	}
}

const requiredToolStatuses = new Set(["supported", "unsupported", "unknown", "not_applicable"]);
const requiredToolSources = new Set(["probe", "legacy_boolean", "custom_provider_policy", "conservative_policy"]);

function validateRequiredToolObservation(value, reasoningOn, source) {
	assertExactRecord(value, ["effort", "source", "status"], ["source", "status", ...(reasoningOn ? ["effort"] : [])], source);
	if (!requiredToolStatuses.has(value.status) || value.source !== "probe") {
		throw new Error(`Generated capability ${source} has an invalid required-tool observation.`);
	}
	if (reasoningOn && (value.status === "not_applicable" ? value.effort !== null : !compactionReasoningEfforts.has(value.effort))) {
		throw new Error(`Generated capability ${source} has invalid reasoning-on effort evidence.`);
	}
}

function assertExactRecord(value, allowedKeys, requiredKeys, source) {
	if (!value || typeof value !== "object" || Array.isArray(value) ||
		Object.keys(value).some((key) => !allowedKeys.includes(key)) || requiredKeys.some((key) => !Object.prototype.hasOwnProperty.call(value, key))) {
		throw new Error(`Generated capability shape is malformed: ${source}`);
	}
}

export function assertCatalogRemovalIsSafe(existing, models, allowRemovals) {
	const current = new Set(models.map(({ id }) => id));
	const removed = [...existing.keys()].filter((id) => !current.has(id) && !pinnedCapabilityEntries.has(id)).sort(codeUnitCompare);
	if (removed.length === 0) return;
	console.log(`Capability refresh removes ${removed.length} generated model(s) no longer selected from the catalog: ${removed.join(", ")}`);
	const suspiciousLimit = Math.max(5, Math.floor(existing.size * 0.1));
	if (!allowRemovals && removed.length > suspiciousLimit) {
		throw new Error(`Refusing suspicious catalog shrinkage (${removed.length}/${existing.size}); inspect it and rerun with --allow-removals.`);
	}
}

function emptyCheckpoint(passKey) {
	return {
		passKey,
		inputFingerprints: new Set(),
		observations: new Map(),
		startedAt: new Date().toISOString(),
		totals: { requests: 0, metadataRequests: 0, promptTokens: 0, completionTokens: 0, spendUsd: 0 },
	};
}

export async function readCheckpoint(filePath, passKey, inputFingerprint) {
	try {
		const saved = JSON.parse(await fs.readFile(filePath, "utf8"));
		if (saved?.schemaVersion !== checkpointSchemaVersion || saved.passKey !== passKey ||
			!Array.isArray(saved.inputFingerprints) || !saved.inputFingerprints.includes(inputFingerprint)) {
			throw new Error(`Checkpoint does not match the current writer, pass, or input registry: ${filePath}. Use --reset-checkpoint. ${legacyEvidenceRecovery}`);
		}
		return {
			...emptyCheckpoint(passKey),
			startedAt: saved.startedAt,
			inputFingerprints: new Set(saved.inputFingerprints),
			observations: readObservationEntries(saved.observations),
			totals: Object.fromEntries(Object.keys(emptyCheckpoint(passKey).totals)
				.map((key) => [key, nonNegativeNumber(saved.totals?.[key])])),
		};
	} catch (error) {
		if (error?.code === "ENOENT") return emptyCheckpoint(passKey);
		throw error;
	}
}

async function atomicWrite(filePath, content) {
	await fs.mkdir(path.dirname(filePath), { recursive: true });
	const temporary = `${filePath}.${process.pid}.tmp`;
	await fs.writeFile(temporary, content);
	await fs.rename(temporary, filePath);
}

async function writeCheckpoint(filePath, checkpoint) {
	await atomicWrite(filePath, `${canonicalGeneratedJson({
		...checkpoint,
		schemaVersion: checkpointSchemaVersion,
		inputFingerprints: [...checkpoint.inputFingerprints],
		observations: [...checkpoint.observations],
	})}\n`);
}

function capabilityProbePassKey(mode, onlyAffected, capabilityFilter, modelFilter, backfill, keepUnverifiedRows) {
	return sha256(canonicalGeneratedJson({
		writerVersion: probeWriterVersion,
		mode,
		onlyAffected,
		capabilities: [...capabilityFilter].sort(codeUnitCompare),
		models: [...modelFilter].sort(codeUnitCompare),
		backfill,
		...(keepUnverifiedRows && { keepUnverifiedRows }),
	}));
}

function generatedRegistryText(entries, evidence, carried) {
	// Keep the runtime projection and its generator input in one atomic file.
	// Line comments keep the evidence out of the runtime bundle.
	const lines = [`${evidencePrefix}v${probeWriterVersion}`];
	for (const entry of [...evidence].sort(([left], [right]) => codeUnitCompare(left, right))) {
		const json = canonicalGeneratedJson(entry).replaceAll("\u2028", "\\u2028").replaceAll("\u2029", "\\u2029");
		lines.push(evidencePrefix + json);
	}
	return `${generatedTableText(entries, carried)}\n${lines.join("\n")}\n`;
}

function capabilityProbeCatalogFingerprint(models) {
	return sha256(canonicalGeneratedJson(models.map((model) => ({
		id: model.id,
		...modelProbeConditions(model),
	}))));
}

async function writeRefreshArtifact(filePath, artifact) {
	await fs.mkdir(path.dirname(filePath), { recursive: true });
	await fs.writeFile(filePath, `${canonicalGeneratedJson(artifact)}\n`);
}

function recordProbeUsage(totals, payload) {
	if (!totals) return;
	const usage = recordValue(recordValue(payload).usage);
	totals.promptTokens += nonNegativeNumber(usage.prompt_tokens);
	totals.completionTokens += nonNegativeNumber(usage.completion_tokens);
	totals.spendUsd += nonNegativeNumber(usage.cost);
}

function nonNegativeNumber(value) {
	return typeof value === "number" && Number.isFinite(value) && value >= 0 ? value : 0;
}

function sha256(value) {
	return createHash("sha256").update(value).digest("hex");
}

function openRouterModelIsExpired(expirationDate) {
	if (typeof expirationDate !== "string") return false;
	const match = /^(\d{4})-(\d{2})-(\d{2})$/.exec(expirationDate);
	if (!match) return false;
	const timestamp = Date.UTC(Number(match[1]), Number(match[2]) - 1, Number(match[3]));
	if (!Number.isFinite(timestamp) || new Date(timestamp).toISOString().slice(0, 10) !== expirationDate) return false;
	// OpenRouter can retain a retired model in the catalog after its endpoints
	// disappear. Exclude it once its advertised expiration day has passed in UTC.
	return expirationDate <= new Date().toISOString().slice(0, 10);
}

async function fetchOpenRouterTextModels(apiKey) {
	const response = await fetch(openRouterModelsUrl, {
		headers: {
			accept: "application/json",
			...(apiKey ? { authorization: `Bearer ${apiKey}` } : {}),
		},
	});
	if (!response.ok) {
		throw new Error(`OpenRouter model list returned HTTP ${response.status}: ${(await response.text()).slice(0, 500)}`);
	}
	const payload = await response.json();
	const data = Array.isArray(payload.data) ? payload.data : [];
	return data
		.map((value) => {
			const record = recordValue(value);
			const id = stringValue(record.id);
			const architecture = recordValue(record.architecture);
			const outputModalities = stringArray(architecture.output_modalities);
			const supportedParameters = stringArray(record.supported_parameters);
			const mediaGeneratorWithoutTools = (outputModalities.includes("audio") || outputModalities.includes("video")) &&
				!supportedParameters.includes("tools");
			// :tee is the same model in a protected enclave at a higher price, usually
			// from one provider. Leave it out; an owner can still type its ID.
			const teeVariant = id?.endsWith(":tee") === true;
			return id && !teeVariant && !openRouterModelIsExpired(record.expiration_date) && outputModalities.includes("text") && !mediaGeneratorWithoutTools
				? {
						id,
						contextLength: modelContextLengthForModel(record),
						reasoning: record.reasoning,
						supportedParameters: record.supported_parameters,
					}
				: null;
		})
		.filter(Boolean)
		.sort((left, right) => codeUnitCompare(left.id, right.id));
}

async function fetchEligibleOpenRouterProviderCatalog(model, apiKey, timeoutMs, totals) {
	const separator = model.indexOf("/");
	if (separator <= 0 || separator === model.length - 1) {
		throw new Error(`Cannot enumerate OpenRouter providers for malformed model id ${JSON.stringify(model)}.`);
	}
	const author = encodeURIComponent(model.slice(0, separator));
	const slug = encodeURIComponent(model.slice(separator + 1));
	const url = `${openRouterModelsUrl}/${author}/${slug}/endpoints`;
	let response;
	for (let attempt = 1; attempt <= 3; attempt += 1) {
		if (totals) totals.metadataRequests += 1;
		try {
			response = await fetch(url, {
				headers: {
					accept: "application/json",
					...(apiKey ? { authorization: `Bearer ${apiKey}` } : {}),
				},
				signal: AbortSignal.timeout(timeoutMs),
			});
		} catch (error) {
			if (attempt < 3 && (error?.name === "TimeoutError" || error?.name === "AbortError" || error instanceof TypeError)) {
				await sleep(attempt * 1000);
				continue;
			}
			throw new Error(`OpenRouter provider endpoint request failed for ${model}.`, { cause: error });
		}
		if (response.ok) break;
		if (attempt < 3 && (response.status === 429 || response.status >= 500)) {
			await sleep(attempt * 1000);
			continue;
		}
		throw new Error(`OpenRouter provider endpoints for ${model} returned HTTP ${response.status}: ${(await response.text()).slice(0, 500)}`);
	}
	if (!response?.ok) {
		throw new Error(`OpenRouter provider endpoint enumeration was exhausted for ${model}.`);
	}
	const payload = await response.json();
	if (!Array.isArray(payload?.data?.endpoints)) {
		throw new Error(`OpenRouter provider endpoints for ${model} did not contain an endpoint list.`);
	}
	return eligibleOpenRouterProviderCatalog(payload);
}

/**
 * OpenRouter's per-model endpoint data is the source of truth for the possible
 * provider set. supported_parameters is diagnostic only: default routing may
 * still send a request to a provider that ignores an unknown parameter unless
 * the caller opts into require_parameters, which Bickr deliberately does not
 * use as a substitute for probing this parameter interaction.
 *
 * The endpoint feed uses status -2 for unavailable endpoints and 0 for active
 * endpoints. Unknown or missing statuses stay eligible by construction; a new
 * status must never silently shrink the conservative runtime provider set.
 */
export function eligibleOpenRouterProviderCatalog(payload) {
	const endpoints = Array.isArray(recordValue(payload).data?.endpoints)
		? recordValue(payload).data.endpoints
		: Array.isArray(recordValue(recordValue(payload).data).endpoints)
			? recordValue(recordValue(payload).data).endpoints
			: [];
	const rows = endpoints.map((value) => {
		const endpoint = recordValue(value);
		const provider = stringValue(endpoint.tag)?.toLowerCase();
		const availability = openRouterEndpointAvailability(endpoint.status);
		if (!provider || availability === "unavailable") return null;
		const supportedParameters = uniqueStrings(endpoint.supported_parameters);
		const pricing = recordValue(endpoint.pricing);
		return {
			provider,
			availability,
			declaration: endpointProbeConditions(endpoint),
			supportsTools: supportedParameters.includes("tools"),
			promptPrice: nonNegativePrice(pricing.prompt),
			completionPrice: nonNegativePrice(pricing.completion),
			requestPrice: nonNegativePrice(pricing.request),
		};
	}).filter(Boolean);
	const grouped = new Map();
	for (const row of rows) {
		const current = grouped.get(row.provider);
		grouped.set(row.provider, {
			provider: row.provider,
			endpointDeclarations: canonicalCatalogOrder([...(current?.endpointDeclarations ?? []), row.declaration]),
			advertisesTools: Boolean(current?.advertisesTools || row.supportsTools),
			hasUnknownAvailability: Boolean(current?.hasUnknownAvailability || row.availability === "unknown_included"),
			promptPrice: maximumKnownPrice(current?.promptPrice, row.promptPrice),
			completionPrice: maximumKnownPrice(current?.completionPrice, row.completionPrice),
			requestPrice: maximumKnownPrice(current?.requestPrice, row.requestPrice),
		});
	}
	return [...grouped.values()].sort((left, right) => codeUnitCompare(left.provider, right.provider));
}

export function openRouterEndpointAvailability(status) {
	if (status === -2) return "unavailable";
	if (status === 0) return "active";
	return "unknown_included";
}

function nonNegativePrice(value) {
	const number = typeof value === "number" ? value : typeof value === "string" && value.trim() ? Number(value) : Number.NaN;
	return Number.isFinite(number) && number >= 0 ? number : null;
}

function maximumKnownPrice(left, right) {
	if (left === null || left === undefined) return right ?? null;
	if (right === null || right === undefined) return left;
	return Math.max(left, right);
}

function emptyCapabilityProbeBreakdown() {
	return {
		logicalProbes: 0,
		minimumActualHttpRequests: 0,
		maximumActualHttpRequests: 0,
		unknownPricedPairs: 0,
		unknownPricedModelProbes: 0,
		knownPricedUpperSubtotalUsd: 0,
	};
}

function emptyCapabilityProbeProjection() {
	return {
		models: 0,
		providerCatalogEntries: 0,
		...emptyCapabilityProbeBreakdown(),
		byCapability: Object.fromEntries(capabilityNames.map((capability) => [capability, emptyCapabilityProbeBreakdown()])),
	};
}

export function projectCapabilityProbe(model, providerCatalog, selectedCapabilities) {
	const plan = planModelProbes(model, providerCatalog, [], [], {
		mode: "full", onlyAffected: false, capabilities: selectedCapabilities,
	});
	return projectProbePlan(plan, selectedCapabilities);
}

function projectProbePlan(plan, selectedCapabilities) {
	const projection = emptyCapabilityProbeProjection();
	projection.models = 1;
	projection.providerCatalogEntries = plan.providers.length;
	const catalogByProvider = new Map(plan.providers.map((provider) => [provider.provider, provider]));
	for (const { request, capability } of pendingProbeJobs(plan)) {
		const breakdown = projection.byCapability[capability];
		breakdown.logicalProbes += 1;
		if (request.route.kind === "provider") {
			const conditional = plan.mandatory && request.reasoning.mode === "off" && !plan.acceptance.observation;
			const maximumPosts = request.shape === "providerPrefill" ? 6 : 9;
			// Only the control is certain. Its result gates the test and can
			// also skip the confirmation for a weak required-tool response.
			breakdown.minimumActualHttpRequests += conditional ? 0 : 1;
			breakdown.maximumActualHttpRequests += maximumPosts;
			const price = maximumProbeRequestPrice(catalogByProvider.get(request.route.provider), probeMaxCompletionTokens);
			if (price === null) {
				breakdown.unknownPricedPairs += 1;
			} else {
				breakdown.knownPricedUpperSubtotalUsd += price * maximumPosts;
			}
		} else {
			const maxTokens = request.shape === "acceptancePlain" ? 32
				: request.shape === "cacheControl" ? 16 : probeMaxCompletionTokens;
			projectModelCapability(breakdown, plan.providers, maxTokens);
		}
	}
	for (const capability of [compactionReasoningCapabilityName, contextLengthCapabilityName]) {
		if (selectedCapabilities.has(capability)) projection.byCapability[capability].logicalProbes = 1;
	}
	for (const breakdown of Object.values(projection.byCapability)) {
		addCapabilityProbeBreakdown(projection, breakdown);
	}
	return projection;
}

function projectModelCapability(breakdown, providerCatalog, maxCompletionTokens) {
	breakdown.minimumActualHttpRequests += 1;
	breakdown.maximumActualHttpRequests += 3;
	const prices = providerCatalog.map((provider) => maximumProbeRequestPrice(provider, maxCompletionTokens));
	const knownPrices = prices.filter((price) => price !== null);
	const unknownPrices = prices.length - knownPrices.length;
	breakdown.unknownPricedPairs += unknownPrices;
	if (providerCatalog.length === 0 || unknownPrices > 0) {
		breakdown.unknownPricedModelProbes += 1;
	}
	if (knownPrices.length > 0) {
		breakdown.knownPricedUpperSubtotalUsd += Math.max(...knownPrices) * 3;
	}
}

function maximumProbeRequestPrice(provider, maxCompletionTokens) {
	if (!provider || provider.promptPrice === null || provider.completionPrice === null) {
		return null;
	}
	return (provider.requestPrice ?? 0) + maxCompletionTokens * (provider.promptPrice + provider.completionPrice);
}

function addCapabilityProbeBreakdown(total, value) {
	for (const key of [
		"logicalProbes", "minimumActualHttpRequests", "maximumActualHttpRequests",
		"unknownPricedPairs", "unknownPricedModelProbes", "knownPricedUpperSubtotalUsd",
	]) {
		total[key] += value[key];
	}
}

function addCapabilityProbeProjection(total, value) {
	total.models += value.models;
	total.providerCatalogEntries += value.providerCatalogEntries;
	for (const key of capabilityNames) {
		addCapabilityProbeBreakdown(total.byCapability[key], value.byCapability[key]);
	}
	for (const key of [
		"logicalProbes", "minimumActualHttpRequests", "maximumActualHttpRequests",
		"unknownPricedPairs", "unknownPricedModelProbes", "knownPricedUpperSubtotalUsd",
	]) {
		total[key] += value[key];
	}
}

export function projectRequiredToolProbe(model, providerCatalog) {
	const projection = projectCapabilityProbe(model, providerCatalog, new Set(["requiredToolCalls"]));
	const required = projection.byCapability.requiredToolCalls;
	return {
		models: 1,
		providers: providerCatalog.length,
		providerShapes: required.logicalProbes,
		minimumChatRequests: required.minimumActualHttpRequests,
		maximumChatRequests: required.maximumActualHttpRequests,
		unknownPricedPairs: required.unknownPricedPairs,
		knownPricedUpperSubtotalUsd: required.knownPricedUpperSubtotalUsd,
		projectedMaximumSpendUsd: required.unknownPricedPairs > 0 ? null : required.knownPricedUpperSubtotalUsd,
	};
}

export function capabilityProbeCatalogCoverage(models, projectedIds) {
	const currentIds = new Set(models.map(({ id }) => id));
	const pinned = new Set([...pinnedCapabilityEntries.keys()].filter((id) => currentIds.has(id)));
	const projected = new Set([...projectedIds].filter((id) => currentIds.has(id) && !pinned.has(id)));
	const uncoveredModelIds = [...currentIds]
		.filter((id) => !projected.has(id) && !pinned.has(id))
		.sort(codeUnitCompare);
	return {
		catalogModelCount: currentIds.size,
		projectedModelCount: projected.size,
		pinnedModelCount: pinned.size,
		complete: uncoveredModelIds.length === 0 && projected.size + pinned.size === currentIds.size,
		uncoveredModelIds,
	};
}

/** @typedef {"supported" | "unsupported" | "unknown"} ProbeStatus */
/** @typedef {null | boolean | number | string | CatalogValue[] | {[key: string]: CatalogValue}} CatalogValue */
/** @typedef {{reasoning?: CatalogValue, supportedParameters?: CatalogValue}} ModelProbeConditions */
/** @typedef {{status?: CatalogValue, supportedParameters?: CatalogValue}} EndpointProbeConditions */
/** @typedef {{provider: string, endpointDeclarations: EndpointProbeConditions[]}} ProviderProbeConditions */
/** @typedef {{kind: "provider"} & ProviderProbeConditions} ProviderProbeRoute */
/** @typedef {{kind: "unpinned", providers: ProviderProbeConditions[]}} UnpinnedProbeRoute */
/** @typedef {"minimal" | "low" | "medium" | "high" | "xhigh"} ProbeEffort */
/** @typedef {{mode: "provider_default", effort: null}} DefaultProbeReasoning */
/** @typedef {{mode: "off", effort: "none"}} OffProbeReasoning */
/** @typedef {DefaultProbeReasoning | OffProbeReasoning | {mode: "on", effort: ProbeEffort}} ProbeReasoning */
/** @typedef {{writerVersion: number, model: string, catalogModel: ModelProbeConditions} & (
 *   {shape: "providerRequiredToolCalls" | "providerPrefill", route: ProviderProbeRoute, reasoning: ProbeReasoning} |
 *   {shape: "acceptancePlain" | "modelRequiredToolCalls" | "modelPrefill", route: UnpinnedProbeRoute, reasoning: OffProbeReasoning} |
 *   {shape: "structuredOutputs" | "cacheControl", route: UnpinnedProbeRoute, reasoning: DefaultProbeReasoning}
 * )} ProbeRequest */
/** @typedef {{request: ProbeRequest, status: ProbeStatus}} ProbeObservation */

/** @param {ProbeRequest} request @param {ProbeObservation[]} observations */
function findObservation(request, observations) {
	return observations.find((observation) => isDeepStrictEqual(observation.request, request));
}

function readObservationEntries(entries) {
	if (!Array.isArray(entries)) throw new Error(`Malformed probe evidence. ${legacyEvidenceRecovery}`);
	const byModel = new Map();
	for (const entry of entries) {
		if (!Array.isArray(entry) || entry.length !== 2 || typeof entry[0] !== "string" ||
			!Array.isArray(entry[1]) || byModel.has(entry[0])) {
			throw new Error(`Malformed probe evidence row. ${legacyEvidenceRecovery}`);
		}
		const [model, observations] = entry;
		const seen = [];
		for (const observation of observations) {
			const request = observation?.request;
			if (!request || request.model !== model || !Number.isSafeInteger(request.writerVersion) ||
				!request.catalogModel || !validProbeShape(request) ||
				!isDeepStrictEqual(request.catalogModel, modelProbeConditions(request.catalogModel)) ||
				!requiredToolStatuses.has(observation.status) || observation.status === "not_applicable" ||
				findObservation(request, seen)) {
				throw new Error(`Invalid or duplicate probe observation for ${model}. ${legacyEvidenceRecovery}`);
			}
			seen.push(observation);
		}
		byModel.set(model, observations);
	}
	return byModel;
}

function validProbeShape({ shape, route, reasoning }) {
	if (!validProbeRoute(route) || !validProbeReasoning(reasoning)) return false;
	switch (shape) {
		case "providerRequiredToolCalls":
		case "providerPrefill":
			return route.kind === "provider";
		case "acceptancePlain":
		case "modelRequiredToolCalls":
		case "modelPrefill":
			return route.kind === "unpinned" && reasoning.mode === "off";
		case "structuredOutputs":
		case "cacheControl":
			return route.kind === "unpinned" && reasoning.mode === "provider_default";
		default:
			return false;
	}
}

function validProbeRoute(route) {
	if (route?.kind === "provider") return validProviderProbeConditions(route);
	return route?.kind === "unpinned" && Array.isArray(route.providers) &&
		route.providers.every((entry, index) => validProviderProbeConditions(entry) &&
			(index === 0 || codeUnitCompare(route.providers[index - 1].provider, entry.provider) < 0));
}

function validProviderProbeConditions(entry) {
	return typeof entry?.provider === "string" && entry.provider.length > 0 &&
		Array.isArray(entry.endpointDeclarations) &&
		entry.endpointDeclarations.every((declaration) => declaration !== null && typeof declaration === "object" &&
			isDeepStrictEqual(declaration, probeParameterConditions(declaration.status, declaration.supportedParameters))) &&
		isDeepStrictEqual(entry.endpointDeclarations, canonicalCatalogOrder(entry.endpointDeclarations));
}

function validProbeReasoning(reasoning) {
	switch (reasoning?.mode) {
		case "provider_default": return reasoning.effort === null;
		case "off": return reasoning.effort === "none";
		case "on": return compactionReasoningEfforts.has(reasoning.effort);
		default: return false;
	}
}

// Preserve the complete reasoning declaration. Only its effort set and the
// parameter sets have order-independent semantics. Absence and null are distinct.
function canonicalCatalogOrder(value) {
	if (!Array.isArray(value)) return canonicalGeneratedValue(value);
	return value.map(canonicalGeneratedValue)
		.sort((left, right) => codeUnitCompare(JSON.stringify(left), JSON.stringify(right)));
}

function modelProbeConditions(model) {
	const reasoning = canonicalGeneratedValue(model.reasoning);
	if (Object.hasOwn(recordValue(reasoning), "supported_efforts")) {
		reasoning.supported_efforts = canonicalCatalogOrder(reasoning.supported_efforts);
	}
	return {
		...(reasoning !== undefined && { reasoning }),
		...(model.supportedParameters !== undefined && { supportedParameters: canonicalCatalogOrder(model.supportedParameters) }),
	};
}

function endpointProbeConditions(endpoint) {
	return probeParameterConditions(endpoint.status, endpoint.supported_parameters);
}

function probeParameterConditions(status, supportedParameters) {
	return {
		...(status !== undefined && { status }),
		...(supportedParameters !== undefined && { supportedParameters: canonicalCatalogOrder(supportedParameters) }),
	};
}

export function planModelProbes(model, providers, saved, progress, selection) {
	const batch = model.id?.endsWith(":batch") === true;
	const mandatory = model.reasoning?.mandatory === true;
	const catalogReasoning = compactionReasoningCapabilitiesFromModelMetadata(model);
	const catalogModel = modelProbeConditions(model);
	const providerConditions = providers.map(({ provider, endpointDeclarations }) => ({
		provider, endpointDeclarations: endpointDeclarations ?? [],
	}));
	const route = { kind: "unpinned", providers: providerConditions };
	const buildRequest = (shape, reasoning, requestRoute = route) => ({
		writerVersion: probeWriterVersion,
		model: model.id,
		route: requestRoute,
		shape,
		reasoning,
		catalogModel,
	});
	const jobFor = (request, capability, { force = false, retryNegative = false } = {}) => {
		const checkpoint = findObservation(request, progress);
		const stored = findObservation(request, saved);
		const selected = selection.capabilities.has(capability);
		const refresh = selected && (selection.onlyAffected
			? stored?.status === "unknown" || (retryNegative && stored?.status === "unsupported")
			: selection.mode === "full");
		return { request, capability, observation: checkpoint ?? (force || refresh ? undefined : stored) };
	};
	const off = { mode: "off", effort: "none" };
	const providerDefault = { mode: "provider_default", effort: null };
	const acceptanceRequest = buildRequest(mandatory ? "modelRequiredToolCalls" : "acceptancePlain", off);

	const providerCells = (accepted) => providerConditions.flatMap((conditions) =>
		providerMatrixCapabilities.flatMap((capability) =>
			requiredToolProbeShapes(model, accepted).map((shape) => {
				const requestShape = capability === "prefill" ? "providerPrefill" : "providerRequiredToolCalls";
				const reasoning = shape.key === "reasoningOn" ? { mode: "on", effort: shape.effort }
					: shape.key === "reasoningOff" ? off : providerDefault;
				const job = batch || shape.notApplicable ? undefined :
					jobFor(buildRequest(requestShape, reasoning, { kind: "provider", ...conditions }), capability);
				return { provider: conditions.provider, capability, shape, job };
			}),
		),
	);
	const ifAccepted = providerCells(true);
	const ifRejected = mandatory ? providerCells(false) : ifAccepted;

	// Determine whether pinned work will run with the saved answer. A missing
	// acceptance, including one for an obsolete roster, is already a probe job.
	const priorAcceptance = findObservation(acceptanceRequest, progress) ?? findObservation(acceptanceRequest, saved);
	const priorCells = priorAcceptance?.status === "supported" ? ifAccepted : ifRejected;
	const toolSelected = selection.capabilities.has("requiredToolCalls");
	const prefillSelected = selection.capabilities.has("prefill");
	const retryPinnedAcceptance = mandatory && providers.length > 0 && (
		priorCells.some(({ job }) => job && !job.observation) ||
		(selection.onlyAffected && (toolSelected || prefillSelected) && priorAcceptance?.status !== "supported")
	);
	const refreshAliasTool = mandatory && providers.length === 0 && toolSelected && (selection.onlyAffected
		? priorAcceptance?.status === "unknown" : selection.mode === "full");
	const acceptance = batch ? undefined : jobFor(acceptanceRequest, "disabledReasoning", {
		force: retryPinnedAcceptance || refreshAliasTool,
		retryNegative: true,
	});

	const aliasJob = (shape, capability) => {
		const force = selection.capabilities.has("disabledReasoning") &&
			(selection.onlyAffected
				? findObservation(buildRequest(shape, off), saved)?.status === "unknown"
				: selection.mode === "full");
		return jobFor(buildRequest(shape, off), capability, { force });
	};
	const alias = !batch && providers.length === 0;
	const modelTools = alias ? (mandatory ? acceptance : aliasJob("modelRequiredToolCalls", "requiredToolCalls")) : undefined;
	const modelPrefill = alias ? aliasJob("modelPrefill", "prefill") : undefined;
	const structuredOutputs = batch ? undefined : jobFor(
		buildRequest("structuredOutputs", providerDefault), "structuredOutputs", { retryNegative: true },
	);
	const cacheControl = batch || !topLevelCacheControlCandidate(model.id ?? "") ? undefined : jobFor(
		buildRequest("cacheControl", providerDefault), "cacheControl", { retryNegative: true },
	);
	const modelJobs = [acceptance, modelTools === acceptance ? undefined : modelTools, modelPrefill, structuredOutputs, cacheControl]
		.filter(Boolean);
	return { providers, mandatory, batch, acceptance, modelTools, modelPrefill, structuredOutputs, cacheControl, modelJobs,
		ifAccepted, ifRejected, catalogReasoning };
}

function plannedProviderCells(plan) {
	if (!plan.mandatory || plan.acceptance?.observation?.status === "supported") return plan.ifAccepted;
	if (plan.acceptance && !plan.acceptance.observation) return plan.ifAccepted;
	return plan.ifRejected;
}

function pendingProbeJobs(plan) {
	return [...plan.modelJobs, ...plannedProviderCells(plan).map(({ job }) => job)]
		.filter((job) => job && !job.observation);
}

async function executeProbePlan(plan, apiKey, limiter, timeoutMs, totals, onObservation) {
	const execute = async (job) => {
		if (job.observation) return;
		const status = await observeRequest(job.request, apiKey, limiter, timeoutMs, totals);
		job.observation = { request: job.request, status };
		await onObservation(job.observation);
	};
	// Acceptance is first. Its observed result selects the actual pinned work.
	for (const job of plan.modelJobs) await execute(job);
	for (const { job } of plannedProviderCells(plan)) {
		if (job) await execute(job);
	}
}

async function observeRequest(request, apiKey, limiter, timeoutMs, totals) {
	const { model, route, reasoning } = request;
	const wireReasoning = reasoning.mode === "provider_default" ? undefined : { effort: reasoning.effort, exclude: false };
	switch (request.shape) {
		case "providerPrefill":
			return (await probePrefillShape(model, route.provider, wireReasoning, apiKey, limiter, timeoutMs, totals)).status;
		case "providerRequiredToolCalls":
			return (await probeRequiredToolShape(model, route.provider, wireReasoning, apiKey, limiter, timeoutMs, totals)).status;
		case "modelRequiredToolCalls":
			return probeModelReasoningOffShape(providerRequiredToolCallRequest(model, wireReasoning),
				classifyRequiredToolProbeResponse, apiKey, limiter, timeoutMs, totals);
		case "modelPrefill":
			return probeModelReasoningOffShape(providerPrefillRequest(model, wireReasoning),
				classifyPrefillProbeResponse, apiKey, limiter, timeoutMs, totals);
		case "acceptancePlain":
			return probeBooleanStatus(apiKey, limiter, timeoutMs, providerDisabledReasoningRequest(model), responseOk, totals);
		case "structuredOutputs":
			return probeBooleanStatus(apiKey, limiter, timeoutMs, providerStructuredOutputRequest(model), structuredOutputSupported, totals);
		case "cacheControl":
			return probeBooleanStatus(apiKey, limiter, timeoutMs, providerCacheControlRequest(model), responseOk, totals);
		default:
			throw new Error(`Unknown probe request shape: ${request.shape}`);
	}
}

function projectModelRow(model, plan, previous) {
	const cells = plannedProviderCells(plan);
	const observations = [];
	const observedStatus = (job) => {
		if (!job?.observation || !findObservation(job.request, [job.observation])) {
			throw new Error(`Cannot publish ${model.id} without current request evidence. ${legacyEvidenceRecovery}`);
		}
		observations.push(job.observation);
		return job.observation.status;
	};
	const supported = (job) => Boolean(job && observedStatus(job) === "supported");
	const disabledReasoning = supported(plan.acceptance);
	const modelReasoningOff = plan.providers.length === 0 ? {
		requiredToolCalls: plan.batch ? "unknown" : plan.modelTools === plan.acceptance
			? plan.acceptance.observation.status : observedStatus(plan.modelTools),
		prefill: plan.batch ? "unknown" : observedStatus(plan.modelPrefill),
	} : undefined;
	const matrices = Object.fromEntries(providerMatrixCapabilities.map((capability) => {
		const rows = new Map(plan.providers.map(({ provider }) => [provider, { provider }]));
		for (const { provider, shape, job } of cells.filter((cell) => cell.capability === capability)) {
			rows.get(provider)[shape.key] = {
				status: shape.notApplicable ? "not_applicable" : plan.batch ? "unknown" : observedStatus(job),
				source: "probe",
				...(shape.key === "reasoningOn" && { effort: shape.effort }),
			};
		}
		return [capability, {
			kind: "provider_matrix",
			version: 2,
			providers: [...rows.values()],
			fallback: previous?.[capability].fallback ?? { supported: false, source: "conservative_policy" },
		}];
	}));
	return {
		capabilities: {
			...matrices,
			disabledReasoning,
			...(plan.acceptance && { disabledReasoningProbe: disabledReasoningProbeForModel(model) }),
			...(modelReasoningOff && { modelReasoningOff }),
			structuredOutputs: supported(plan.structuredOutputs),
			cacheControl: supported(plan.cacheControl),
			compactionReasoning: plan.catalogReasoning,
			contextLength: modelContextLengthForModel(model),
		},
		observations,
	};
}

async function probeModelReasoningOffShape(body, classify, apiKey, limiter, timeoutMs, totals) {
	const result = classify(await postOpenRouter(apiKey, limiter, timeoutMs, body, totals));
	return result === "weak_success" ? "unknown" : result;
}

export function compactionReasoningCapabilitiesFromModelMetadata(model) {
	const reasoningValue = model?.reasoning;
	const reasoning = recordValue(reasoningValue);
	const supportedParametersObserved = Array.isArray(model?.supportedParameters);
	const supportsReasoningParameter = stringArray(model?.supportedParameters).includes("reasoning");
	const hasSupportedEfforts = Object.prototype.hasOwnProperty.call(reasoning, "supported_efforts");
	let support;
	if (reasoning.supported_efforts === null && hasSupportedEfforts) {
		// OpenRouter defines null as accepting every gateway effort value. Store
		// the intersection with Phase 2's modelled ladder; see the reasoning guide:
		// https://openrouter.ai/docs/guides/best-practices/reasoning-tokens
		support = { kind: "known", efforts: [...compactionReasoningEfforts].sort(codeUnitCompare) };
	} else if (Array.isArray(reasoning.supported_efforts)) {
		const observedEffortValues = uniqueStrings(reasoning.supported_efforts);
		const observedModelledEfforts = observedEffortValues
			.filter((effort) => compactionReasoningEfforts.has(effort))
			.sort(codeUnitCompare);
		const hasUnmodelledEffort = observedEffortValues.some((effort) => !compactionReasoningEfforts.has(effort));
		if (reasoning.supported_efforts.length === 0) {
			support = { kind: "unsupported" };
		} else if (observedEffortValues.length === 0) {
			support = { kind: "unknown" };
		} else if (hasUnmodelledEffort) {
			support = { kind: "partially_known", efforts: observedModelledEfforts };
		} else {
			support = { kind: "known", efforts: observedModelledEfforts };
		}
	} else if (reasoningValue === null || reasoningValue === undefined) {
		support = !supportedParametersObserved || supportsReasoningParameter
			? { kind: "unknown" }
			: { kind: "unsupported" };
	} else {
		support = { kind: "unknown" };
	}
	const defaultEffort = stringValue(reasoning.default_effort);
	// default_effort is only the preselection when reasoning is enabled;
	// default_enabled is the on/off state when the caller has not selected one.
	// Explicit off evidence must therefore win over every enabled effort hint:
	// https://openrouter.ai/docs/guides/best-practices/reasoning-tokens
	const modelDefault = defaultEffort === "none" || reasoning.default_enabled === false
		? { kind: "provider_default", relativeOrder: "below_minimal" }
		: defaultEffort && compactionReasoningEfforts.has(defaultEffort)
			? { kind: "explicit_effort", effort: defaultEffort }
			: defaultEffort === "max"
				? { kind: "provider_default", relativeOrder: "above_xhigh" }
		: Object.keys(reasoning).length > 0 || supportsReasoningParameter
			? { kind: "provider_default", relativeOrder: "unknown" }
			: { kind: "absent" };
	return { support, modelDefault };
}

async function probePrefillShape(modelId, provider, reasoning, apiKey, limiter, timeoutMs, totals) {
	const control = await postOpenRouter(
		apiKey, limiter, timeoutMs, providerPrefillControlRequest(modelId, reasoning, provider), totals,
	);
	const tested = control.ok && providerMessage(control.payload) !== null
		? await postOpenRouter(apiKey, limiter, timeoutMs, providerPrefillRequest(modelId, reasoning, provider), totals)
		: undefined;
	return { status: classifyPrefillProbePair(control, tested), source: "probe" };
}

function observationMatchesShape(observation, { notApplicable, effort }) {
	return (observation.status === "not_applicable") === notApplicable &&
		(!Object.hasOwn(observation, "effort") || observation.effort === effort);
}

function reasoningOffProviderShape(model, disabledReasoning) {
	return {
		key: "reasoningOff",
		reasoning: { ...reasoningOff },
		notApplicable: model.reasoning?.mandatory === true && !disabledReasoning,
		effort: null,
	};
}

export function requiredToolProbeShapes(model, disabledReasoning) {
	const reasoningCapabilities = compactionReasoningCapabilitiesFromModelMetadata(model);
	const reasoningEffort = requiredToolProbeEffort(reasoningCapabilities);
	return [
		{ key: "providerDefault", reasoning: undefined, notApplicable: false, effort: null },
		reasoningOffProviderShape(model, disabledReasoning),
		{
			key: "reasoningOn",
			reasoning: { effort: reasoningEffort, exclude: false },
			notApplicable: reasoningCapabilities.support.kind === "unsupported",
			effort: reasoningCapabilities.support.kind === "unsupported" ? null : reasoningEffort,
		},
	];
}

export function requiredToolProbeMatrix(model, providerCatalog, disabledReasoning = true) {
	const shapes = requiredToolProbeShapes(model, disabledReasoning);
	return providerCatalog.flatMap(({ provider }) => shapes.map((shape) => ({ provider, ...shape })));
}

async function probeRequiredToolShape(model, provider, reasoning, apiKey, limiter, timeoutMs, totals) {
	const control = await postOpenRouter(
		apiKey,
		limiter,
		timeoutMs,
		providerRequiredToolControlRequest(model, reasoning, provider),
		totals,
	);
	if (!control.ok) return { status: "unknown", source: "probe" };
	const request = providerRequiredToolCallRequest(model, reasoning, provider);
	const first = await postOpenRouter(apiKey, limiter, timeoutMs, request, totals);
	const firstStatus = classifyRequiredToolProbeResponse(first);
	if (firstStatus !== "weak_success") return { status: firstStatus, source: "probe" };
	// A single compliant HTTP response that ignores tool_choice is weak evidence:
	// retry the identical pinned request before recording unsupported.
	const second = await postOpenRouter(apiKey, limiter, timeoutMs, request, totals);
	return {
		status: classifyRequiredToolProbeAttempts(first, second),
		source: "probe",
	};
}

export function classifyRequiredToolProbeAttempts(first, second) {
	const firstStatus = classifyRequiredToolProbeResponse(first);
	if (firstStatus !== "weak_success") return firstStatus;
	if (!second) return "unknown";
	const secondStatus = classifyRequiredToolProbeResponse(second);
	return secondStatus === "weak_success" ? "unsupported" : secondStatus;
}

export function classifyRequiredToolProbeResponse(response) {
	if (response.ok) return requiredToolCallSupported(response.payload) ? "supported" : "weak_success";
	// A validation failure rejects this request shape. Per-provider probes
	// require a successful paired control before attributing it to tool choice.
	// Authentication, quota, transport, and routing failures remain unknown.
	return response.status === 400 || response.status === 422 ? "unsupported" : "unknown";
}

function requiredToolProbeEffort(capabilities) {
	if (capabilities.support.kind === "known" || capabilities.support.kind === "partially_known") {
		for (const effort of compactionReasoningEffortOrder) {
			if (capabilities.support.efforts.includes(effort)) return effort;
		}
	}
	return "minimal";
}

export function legacyPrefillCapabilities(supported, source) {
	return {
		kind: "provider_matrix",
		version: prefillCapabilityVersion,
		providers: [],
		fallback: { supported, source },
	};
}

export function legacyRequiredToolCapabilities(supported, source) {
	return {
		kind: "provider_matrix",
		version: requiredToolCapabilityVersion,
		providers: [],
		fallback: { supported, source },
	};
}

async function probeBooleanStatus(apiKey, limiter, timeoutMs, requestBody, supported, totals) {
	const response = await postOpenRouter(apiKey, limiter, timeoutMs, requestBody, totals);
	if (response.ok) return supported(response.payload) ? "supported" : "unsupported";
	return response.status === 400 || response.status === 422 ? "unsupported" : "unknown";
}

async function postOpenRouter(apiKey, limiter, timeoutMs, body, totals) {
	// Batch-only ids have no synchronous chat route to measure.
	if (body.model.endsWith(":batch")) return { ok: false, status: 0, payload: {} };
	const headers = {
		"content-type": "application/json",
		accept: "application/json",
		...(apiKey ? { authorization: `Bearer ${apiKey}` } : {}),
	};
	for (let attempt = 1; attempt <= 3; attempt += 1) {
		await limiter.wait();
		if (totals) totals.requests += 1;
		let response;
		let text;
		try {
			response = await fetch(openRouterChatCompletionsUrl, {
				method: "POST",
				headers,
				body: JSON.stringify(body),
				signal: AbortSignal.timeout(timeoutMs),
			});
			text = await response.text();
		} catch (error) {
			if (error?.name === "TimeoutError" || error?.name === "AbortError") {
				return { ok: false, status: 0, payload: {} };
			}
			if (attempt < 3) {
				await sleep(attempt * 3000);
				continue;
			}
			return { ok: false, status: 0, payload: {} };
		}
		let payload;
		try {
			payload = text ? JSON.parse(text) : {};
		} catch {
			payload = {};
		}
		if (response.ok) {
			recordProbeUsage(totals, payload);
			return { ok: true, status: response.status, payload };
		}
		if (attempt < 3 && (response.status === 429 || response.status >= 500)) {
			const retryAfter = Number(response.headers.get("retry-after"));
			await sleep(Number.isFinite(retryAfter) && retryAfter > 0 ? retryAfter * 1000 : attempt * 3000);
			continue;
		}
		return { ok: false, status: response.status, payload };
	}
	return { ok: false, status: 0, payload: {} };
}

export function providerPrefillControlRequest(model, reasoning, provider) {
	return {
		model,
		messages: [
			{ role: "system", content: "Continue the participant's first-person narration or use the available tool when appropriate." },
			{ role: "user", content: "Continue briefly." },
		],
		stream: false,
		max_completion_tokens: probeMaxCompletionTokens,
		temperature: 0,
		tools: [capabilityProbeTool()],
		tool_choice: "auto",
		parallel_tool_calls: true,
		...(provider ? { provider: { only: [provider], allow_fallbacks: false } } : {}),
		...(reasoning ? { reasoning } : {}),
	};
}

export function providerPrefillRequest(model, reasoning, provider) {
	const control = providerPrefillControlRequest(model, reasoning, provider);
	return {
		...control,
		messages: [...control.messages, { role: "assistant", content: "I" }],
	};
}

function providerStructuredOutputRequest(model) {
	return {
		model,
		messages: [{ role: "user", content: "Return JSON with ok set to true." }],
		stream: false,
		max_completion_tokens: probeMaxCompletionTokens,
		temperature: 0,
		response_format: {
			type: "json_schema",
			json_schema: {
				name: "capability_probe",
				strict: true,
				schema: {
					type: "object",
					properties: { ok: { type: "boolean" } },
					required: ["ok"],
					additionalProperties: false,
				},
			},
		},
	};
}

export function providerRequiredToolControlRequest(model, reasoning, provider) {
	return {
		model,
		messages: [{ role: "user", content: "Use the capability_probe tool now." }],
		stream: false,
		max_completion_tokens: probeMaxCompletionTokens,
		temperature: 0,
		tools: [capabilityProbeTool()],
		parallel_tool_calls: false,
		...(provider ? { provider: { only: [provider], allow_fallbacks: false } } : {}),
		...(reasoning ? { reasoning } : {}),
	};
}

export function providerRequiredToolCallRequest(model, reasoning, provider) {
	return {
		...providerRequiredToolControlRequest(model, reasoning, provider),
		tool_choice: "required",
	};
}

function providerDisabledReasoningRequest(model) {
	return {
		model,
		messages: [{ role: "user", content: "Reply with ok." }],
		stream: false,
		max_completion_tokens: 32,
		temperature: 0,
		reasoning: reasoningOff,
	};
}

function providerCacheControlRequest(model) {
	return {
		model,
		messages: [{ role: "user", content: "Reply with ok." }],
		stream: false,
		max_completion_tokens: 16,
		temperature: 0,
		cache_control: { type: "ephemeral" },
	};
}

function topLevelCacheControlCandidate(model) {
	const normalized = model.trim().toLowerCase();
	return normalized.startsWith("anthropic/claude") || normalized.startsWith("~anthropic/claude");
}

function capabilityProbeTool() {
	return {
		type: "function",
		function: {
			name: "capability_probe",
			description: "Record that the model can call the required probe tool.",
			parameters: {
				type: "object",
				properties: { ok: { type: "boolean" } },
				required: ["ok"],
				additionalProperties: false,
			},
		},
	};
}

function responseOk() {
	return true;
}

export function classifyPrefillProbeResponse(response) {
	if (response.ok) return providerMessage(response.payload) === null ? "unknown" : "supported";
	return response.status === 400 || response.status === 422 ? "unsupported" : "unknown";
}

export function classifyPrefillProbePair(control, tested) {
	if (!control?.ok || providerMessage(control.payload) === null || !tested) return "unknown";
	return classifyPrefillProbeResponse(tested);
}

function structuredOutputSupported(payload) {
	const message = providerMessage(payload);
	const content = typeof message?.content === "string" ? message.content.trim() : "";
	if (!content) {
		return false;
	}
	try {
		return JSON.parse(content).ok === true;
	} catch {
		return false;
	}
}

function requiredToolCallSupported(payload) {
	const message = providerMessage(payload);
	const toolCalls = Array.isArray(message?.tool_calls) ? message.tool_calls : [];
	return toolCalls.some((toolCall) => recordValue(recordValue(toolCall).function).name === "capability_probe");
}

function providerMessage(payload) {
	const choices = Array.isArray(recordValue(payload).choices) ? recordValue(payload).choices : [];
	const first = recordValue(choices[0]);
	const message = recordValue(first.message);
	return Object.keys(message).length > 0 ? message : null;
}

async function runWithConcurrency(items, count, worker) {
	let index = 0;
	await Promise.all(Array.from({ length: count }, async () => {
		for (;;) {
			const current = index;
			index += 1;
			if (current >= items.length) {
				return;
			}
			await worker(items[current]);
		}
	}));
}

export function entriesForCurrentModels(entries, currentIds) {
	return [...entries.entries()].filter(([id]) => currentIds.has(id));
}

export function generatedTableText(entries, carried = new Map()) {
	validateCapabilityEntries(entries, "generated output");
	const sorted = [...entries].sort(([left], [right]) => codeUnitCompare(left, right));
	const lines = [
		"export type GeneratedCompactionReasoningEffort = \"minimal\" | \"low\" | \"medium\" | \"high\" | \"xhigh\";",
		"",
		"export type GeneratedCompactionReasoningCapabilities = {",
		"\tsupport:",
		"\t\t| { kind: \"known\"; efforts: readonly GeneratedCompactionReasoningEffort[] }",
		"\t\t| { kind: \"partially_known\"; efforts: readonly GeneratedCompactionReasoningEffort[] }",
		"\t\t| { kind: \"unknown\" }",
		"\t\t| { kind: \"unsupported\" };",
		"\tmodelDefault:",
		"\t\t| { kind: \"absent\" }",
		"\t\t| { kind: \"provider_default\"; relativeOrder: \"below_minimal\" | \"above_xhigh\" | \"unknown\" }",
		"\t\t| { kind: \"explicit_effort\"; effort: GeneratedCompactionReasoningEffort };",
		"};",
		"",
		"export type GeneratedOpenRouterModelCapabilities = {",
		"\tprefill: GeneratedPrefillCapabilities;",
		"\tstructuredOutputs: boolean;",
		"\trequiredToolCalls: GeneratedRequiredToolCallCapabilities;",
		"\tdisabledReasoning: boolean;",
		"\t// Synchronous request shape used to establish disabledReasoning.",
		"\tdisabledReasoningProbe?: \"plain\" | \"required_tool_call\";",
		"\t// Unpinned request evidence, separate from provider fallback policy.",
		"\tmodelReasoningOff?: {",
		"\t\trequiredToolCalls: GeneratedReasoningOffStatus;",
		"\t\tprefill?: GeneratedReasoningOffStatus;",
		"\t};",
		"\tcacheControl: boolean;",
		"\tcompactionReasoning: GeneratedCompactionReasoningCapabilities;",
		"\tcontextLength?: number;",
		"};",
		"",
		"type GeneratedReasoningOffStatus = Exclude<GeneratedRequiredToolCallObservation[\"status\"], \"not_applicable\">;",
		"",
		"export type GeneratedPrefillCapabilities = {",
		"\tkind: \"provider_matrix\";",
		"\tversion: 2;",
		"\tproviders: readonly {",
		"\t\tprovider: string;",
		"\t\tproviderDefault: GeneratedRequiredToolCallObservation;",
		"\t\treasoningOff: GeneratedRequiredToolCallObservation;",
		"\t\treasoningOn:",
		"\t\t\t| (GeneratedRequiredToolCallObservation & { status: Exclude<GeneratedRequiredToolCallObservation[\"status\"], \"not_applicable\">; effort: GeneratedCompactionReasoningEffort })",
		"\t\t\t| (GeneratedRequiredToolCallObservation & { status: \"not_applicable\"; effort: null });",
		"\t}[];",
		"\tfallback: { supported: boolean; source: \"legacy_boolean\" | \"custom_provider_policy\" | \"conservative_policy\" };",
		"};",
		"",
		"export type GeneratedRequiredToolCallObservation = {",
		"\tstatus: \"supported\" | \"unsupported\" | \"unknown\" | \"not_applicable\";",
		"\tsource: \"probe\";",
		"};",
		"",
		"export type GeneratedRequiredToolCallProviderCapabilities = {",
		"\tprovider: string;",
		"\tproviderDefault: GeneratedRequiredToolCallObservation;",
		"\treasoningOff: GeneratedRequiredToolCallObservation;",
		"\treasoningOn:",
		"\t\t| (GeneratedRequiredToolCallObservation & { status: Exclude<GeneratedRequiredToolCallObservation[\"status\"], \"not_applicable\">; effort: GeneratedCompactionReasoningEffort })",
		"\t\t| (GeneratedRequiredToolCallObservation & { status: \"not_applicable\"; effort: null });",
		"};",
		"",
		"export type GeneratedRequiredToolCallCapabilities = {",
		"\tkind: \"provider_matrix\";",
		"\tversion: 2;",
		"\tproviders: readonly GeneratedRequiredToolCallProviderCapabilities[];",
		"\tfallback: { supported: boolean; source: \"legacy_boolean\" | \"custom_provider_policy\" | \"conservative_policy\" };",
		"};",
		"",
		"export type GeneratedOpenRouterModelCapabilityEntry = readonly [string, GeneratedOpenRouterModelCapabilities];",
		"",
		"export const generatedOpenRouterModelCapabilityEntries: readonly GeneratedOpenRouterModelCapabilityEntry[] = [",
		...sorted.map(([model, capabilities], index) => {
			const json = carried.get(model) ?? canonicalGeneratedJson([model, capabilities]);
			return `\t${json}${index === sorted.length - 1 ? "" : ","}`;
		}),
		"];",
		"",
	];
	return lines.join("\n");
}

/** Stable across hosts regardless of their installed ICU locale data. */
function codeUnitCompare(left, right) {
	return left < right ? -1 : left > right ? 1 : 0;
}

function canonicalGeneratedJson(value) {
	return JSON.stringify(canonicalGeneratedValue(value));
}

function canonicalGeneratedValue(value) {
	if (Array.isArray(value)) {
		return value.map(canonicalGeneratedValue);
	}
	if (!value || typeof value !== "object") {
		return value;
	}
	return Object.fromEntries(Object.entries(value)
		.sort(([left], [right]) => codeUnitCompare(left, right))
		.map(([key, child]) => [key, canonicalGeneratedValue(child)]));
}

class RequestLimiter {
	next = 0;

	constructor(delay) {
		this.delay = delay;
	}

	async wait() {
		const now = Date.now();
		const waitMs = Math.max(0, this.next - now);
		this.next = Math.max(this.next, now) + this.delay;
		if (waitMs > 0) {
			await sleep(waitMs);
		}
	}
}

function sleep(ms) {
	return new Promise((resolve) => setTimeout(resolve, ms));
}

function recordValue(value) {
	return value && typeof value === "object" && !Array.isArray(value) ? value : {};
}

function stringValue(value) {
	return typeof value === "string" && value.trim() ? value.trim() : undefined;
}

function stringArray(value) {
	return Array.isArray(value) ? value.filter((item) => typeof item === "string") : [];
}

function uniqueStrings(value) {
	return [...new Set(stringArray(value).map((item) => item.trim().toLowerCase()).filter(Boolean))];
}

function modelContextLengthForModel(model) {
	const contextLength = numberValue(model?.context_length ?? model?.contextLength);
	return contextLength === undefined ? undefined : Math.max(1, Math.floor(contextLength));
}

function numberValue(value) {
	const parsed = typeof value === "number" && Number.isFinite(value) ? value : undefined;
	return parsed;
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
	await main();
}
