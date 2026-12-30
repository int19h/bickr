import { describe, expect, it, vi } from "vitest";
import type { JsonObject } from "./model";
import {
	compactionReasoningCapabilitiesForModel,
	compactionReasoningPolicyForModel,
	compactAppliedPrefillPolicy,
	compactAppliedToolCallPolicy,
	effectiveCompactionModeForModel,
	isCompactionReasoningResolution,
	openRouterFreeModel,
	openRouterModelCapabilities,
	openRouterModelIdentity,
	openRouterModelPolicy,
	reasoningHistoryReplayPolicyForModel,
	requiredToolCallResolution,
	structuredCompactionToolsPolicyForModel,
	tokenProbeCompletionTokensForModel,
	resolveCompactionReasoningSelection,
	resolvePrefillPolicy,
	resolvePrefillPolicyForModel,
	resolveToolCallPolicyForModel,
	type CompactionReasoningCapabilities,
	type CompactionReasoningEffort,
	type CompactionReasoningPolicy,
} from "./openrouter-model-capabilities";

const allEfforts = ["minimal", "low", "medium", "high", "xhigh"] as const;

vi.mock("./openrouter-model-capabilities.generated", async (importOriginal) => {
	const registry = await importOriginal<typeof import("./openrouter-model-capabilities.generated")>();
	const alias = registry.generatedOpenRouterModelCapabilityEntries.find(([model]) => model === "~anthropic/claude-haiku-latest")?.[1];
	if (!alias) throw new Error("Missing a routing alias with positive legacy fallbacks.");
	return {
		...registry,
		generatedOpenRouterModelCapabilityEntries: [
			...registry.generatedOpenRouterModelCapabilityEntries,
			["~test/unknown-latest", { ...alias, modelReasoningOff: { prefill: "unknown", requiredToolCalls: "unknown" } }],
			["~test/unprobed-prefill-latest", { ...alias, modelReasoningOff: { requiredToolCalls: "unsupported" } }],
			["~test/unsupported-reasoning", {
				...alias,
				disabledReasoning: false,
				compactionReasoning: { support: { kind: "unsupported" }, modelDefault: { kind: "absent" } },
			}],
		],
	} satisfies typeof registry;
});

describe("model-level reasoning-off evidence", () => {
	it("keeps the legacy fallbacks for reasoning on and provider default", () => {
		const model = "~anthropic/claude-haiku-latest";
		for (const shape of ["reasoning_on", "provider_default"] as const) {
			expect(resolvePrefillPolicyForModel(model, true, true, undefined, shape)).toMatchObject({
				applied: true,
				capability: { kind: "fallback", status: "supported" },
			});
			expect(resolveToolCallPolicyForModel(model, true, { kind: "strategy", strategy: "require" }, undefined, shape)).toMatchObject({
				appliedStrategy: "require",
				capability: { observation: { kind: "fallback", status: "supported" } },
			});
		}
	});

	it("keeps positive legacy fallbacks when both model observations are unknown", () => {
		const model = "~test/unknown-latest";
		expect(resolvePrefillPolicyForModel(model, true, true, undefined, "reasoning_off"))
			.toMatchObject({ applied: true, capability: { kind: "fallback", status: "supported" } });
		expect(resolveToolCallPolicyForModel(model, true, { kind: "strategy", strategy: "require" }, undefined, "reasoning_off"))
			.toMatchObject({ appliedStrategy: "require", capability: { observation: { kind: "fallback", status: "supported" } } });
	});

	it("denies only the rejected shape when a model has no provider rows", () => {
		const model = "~test/unprobed-prefill-latest";
		const routing = { only: ["unobserved"] };
		expect(resolvePrefillPolicyForModel(model, true, true, routing, "reasoning_off"))
			.toMatchObject({ applied: true, capability: { kind: "fallback_observation", status: "supported" } });
		const tools = resolveToolCallPolicyForModel(model, true, { kind: "bickr_automatic" }, routing, "reasoning_off");
		expect(tools).toMatchObject({
			requestedStrategy: "require",
			appliedStrategy: "railroad",
			capability: { adjustment: "required_tool_calls_unsupported" },
		});
		expect(compactAppliedToolCallPolicy(tools).capability?.observation)
			.toEqual({ kind: "model_observation", status: "unsupported", source: "probe" });
	});
});

describe("required tool-call request-shape evidence", () => {
	const capabilities = {
		kind: "provider_matrix",
		version: 2,
		providers: [
			{
				provider: "decart/fp4",
				providerDefault: { status: "supported", source: "probe" },
				reasoningOff: { status: "supported", source: "probe" },
				reasoningOn: { status: "supported", source: "probe", effort: "low" },
			},
			{
				provider: "deepseek/fp8",
				providerDefault: { status: "supported", source: "probe" },
				reasoningOff: { status: "supported", source: "probe" },
				reasoningOn: { status: "unsupported", source: "probe", effort: "low" },
			},
		],
		fallback: { supported: true, source: "legacy_boolean" },
	} as const;

	it("selects the provider matrix only after the actual reasoning shape", () => {
		expect(requiredToolCallResolution(capabilities, "require", "provider_default"))
			.toMatchObject({ applied: "require", adjustment: null });
		expect(requiredToolCallResolution(capabilities, "require", "reasoning_on"))
			.toMatchObject({ applied: "railroad", adjustment: "required_tool_calls_unsupported" });
		expect(requiredToolCallResolution(capabilities, "require", "reasoning_off"))
			.toMatchObject({ applied: "require", adjustment: null });
	});

	it("requires compatibility from every possible unpinned or explicitly allowed provider", () => {
		expect(requiredToolCallResolution(capabilities, "require", "reasoning_on"))
			.toMatchObject({ applied: "railroad", adjustment: "required_tool_calls_unsupported", observation: { status: "unsupported" } });
		expect(requiredToolCallResolution(capabilities, "require", "reasoning_on", { only: ["decart/fp4"] }))
			.toMatchObject({ applied: "require", adjustment: null, observation: { status: "supported" } });
		expect(requiredToolCallResolution(capabilities, "require", "reasoning_on", { only: ["deepseek/fp8"] }))
			.toMatchObject({ applied: "railroad", adjustment: "required_tool_calls_unsupported" });
		expect(requiredToolCallResolution(capabilities, "require", "reasoning_on", { only: ["decart/fp4", "deepseek/fp8"] }))
			.toMatchObject({ applied: "railroad", adjustment: "required_tool_calls_unsupported" });
		expect(requiredToolCallResolution(capabilities, "require", "reasoning_on", { ignore: ["deepseek"] }))
			.toMatchObject({ applied: "require", adjustment: null });
		expect(requiredToolCallResolution(capabilities, "require", "reasoning_on", { only: ["unobserved/provider"] }))
			.toMatchObject({
				applied: "require",
				adjustment: null,
				observation: {
					kind: "fallback_observation",
					status: "supported",
					observedStatus: "unknown",
					source: "legacy_boolean",
				},
			});
	});

	it("keeps the exact Decart-supported/DeepSeek-reasoning-on-unsupported split conservative", () => {
		const resolution = requiredToolCallResolution(capabilities, "require", "reasoning_on");
		expect(resolution).toMatchObject({
			applied: "railroad",
			adjustment: "required_tool_calls_unsupported",
			observation: {
				status: "unsupported",
				providers: [
					{ provider: "decart/fp4", observation: { status: "supported", effort: "low" } },
					{ provider: "deepseek/fp8", observation: { status: "unsupported", effort: "low" } },
				],
			},
		});
	});

	it("uses fallback evidence when a generated matrix has no provider rows", () => {
		const empty = { ...capabilities, providers: [] } as const;
		expect(requiredToolCallResolution(empty, "require", "provider_default")).toMatchObject({
			applied: "require",
			adjustment: null,
			observation: { kind: "fallback", status: "supported", source: "legacy_boolean" },
		});
		expect(requiredToolCallResolution(empty, "require", "provider_default", { only: ["unknown/provider"] }))
			.toMatchObject({
				applied: "require",
				adjustment: null,
				observation: { kind: "fallback_observation", status: "supported", observedStatus: "unknown" },
			});
	});

	it("ignores model evidence whenever the provider matrix has rows", () => {
		const withModelEvidence = { ...capabilities, modelReasoningOff: "unsupported" } as const;
		const routes: (JsonObject | undefined)[] = [undefined, { only: ["deepseek"] }, { ignore: ["decart", "deepseek"] }];
		for (const routing of routes) {
			expect(requiredToolCallResolution(withModelEvidence, "require", "reasoning_off", routing))
				.toEqual(requiredToolCallResolution(capabilities, "require", "reasoning_off", routing));
			expect(resolvePrefillPolicy(withModelEvidence, true, routing, "reasoning_off"))
				.toEqual(resolvePrefillPolicy(capabilities, true, routing, "reasoning_off"));
		}
	});
});

describe("prefill-plus-tools request-shape evidence", () => {
	const capabilities = {
		kind: "provider_matrix",
		version: 2,
		providers: [
			{
				provider: "decart/fp4",
				providerDefault: { status: "supported", source: "probe" },
				reasoningOff: { status: "supported", source: "probe" },
				reasoningOn: { status: "supported", source: "probe", effort: "low" },
			},
			{
				provider: "deepseek/fp8",
				providerDefault: { status: "supported", source: "probe" },
				reasoningOff: { status: "unsupported", source: "probe" },
				reasoningOn: { status: "unsupported", source: "probe", effort: "low" },
			},
		],
		fallback: { supported: false, source: "conservative_policy" },
	} as const;

	it("keeps unset opt-in off and preserves an explicit off without consulting capability evidence", () => {
		expect(resolvePrefillPolicy(capabilities, undefined, undefined, "reasoning_off")).toEqual({
			request: null,
			reasoningShape: "reasoning_off",
			applied: false,
			adjustment: null,
			capability: null,
		});
		expect(resolvePrefillPolicy(capabilities, false, undefined, "reasoning_on")).toEqual({
			request: false,
			reasoningShape: "reasoning_on",
			applied: false,
			adjustment: null,
			capability: null,
		});
	});

	it("compacts provider-request observability without persisting provider rows", () => {
		const capability = requiredToolCallResolution(
			capabilities,
			"require",
			"reasoning_on",
			{ only: ["decart/fp4", "deepseek/fp8"] },
		);
		const toolPolicy = compactAppliedToolCallPolicy({
			intent: { kind: "bickr_automatic" },
			reasoningShape: "reasoning_on",
			requestedStrategy: "require",
			appliedStrategy: capability.applied,
			emission: "emit_tool_choice",
			capability,
		});
		expect(toolPolicy.capability?.observation).toEqual({
			kind: "provider_aggregate",
			status: "unsupported",
			candidateProviderCount: 2,
			observedProviderCount: 2,
		});
		expect(JSON.stringify(toolPolicy)).not.toContain("deepseek/fp8");

		const prefill = compactAppliedPrefillPolicy(resolvePrefillPolicy(
			{ ...capabilities, fallback: { supported: true, source: "legacy_boolean" } },
			true,
			{ only: ["unobserved/provider"] },
			"reasoning_on",
		));
		expect(prefill.capability).toEqual({
			kind: "fallback_observation",
			status: "supported",
			observedStatus: "unknown",
			source: "legacy_boolean",
			candidateProviderCount: 1,
			observedProviderCount: 0,
		});
		expect(JSON.stringify(prefill)).not.toContain("unobserved/provider");
	});

	it("keeps the exact Decart-supported/DeepSeek-unsupported Off and Low evidence provider-scoped", () => {
		for (const reasoningShape of ["reasoning_off", "reasoning_on"] as const) {
			expect(resolvePrefillPolicy(capabilities, true, { only: ["deepseek/fp8"] }, reasoningShape)).toMatchObject({
				request: true,
				reasoningShape,
				applied: false,
				adjustment: "prefill_unsupported",
				capability: { status: "unsupported" },
			});
			expect(resolvePrefillPolicy(capabilities, true, { only: ["decart/fp4"] }, reasoningShape)).toMatchObject({
				request: true,
				reasoningShape,
				applied: true,
				adjustment: null,
				capability: { status: "supported" },
			});
			expect(resolvePrefillPolicy(capabilities, true, undefined, reasoningShape)).toMatchObject({
				applied: false,
				adjustment: "prefill_unsupported",
			});
		}
		expect(capabilities.providers[1].reasoningOn).toEqual({ status: "unsupported", source: "probe", effort: "low" });
	});

	it("uses only the active shape and never lets a sibling shape bless or clamp it", () => {
		const split = {
			...capabilities,
			providers: [{
				provider: "split/provider",
				providerDefault: { status: "unknown", source: "probe" },
				reasoningOff: { status: "supported", source: "probe" },
				reasoningOn: { status: "unsupported", source: "probe", effort: "low" },
			}],
		} as const;
		expect(resolvePrefillPolicy(split, true, undefined, "reasoning_off")).toMatchObject({ applied: true, adjustment: null });
		expect(resolvePrefillPolicy(split, true, undefined, "reasoning_on")).toMatchObject({
			applied: false,
			adjustment: "prefill_unsupported",
		});
		expect(resolvePrefillPolicy(split, true, undefined, "provider_default")).toMatchObject({
			applied: false,
			adjustment: "prefill_unsupported",
			capability: {
				kind: "fallback_observation",
				status: "unsupported",
				observedStatus: "unknown",
			},
		});
	});

	it("uses fallback evidence when a generated matrix has no provider rows", () => {
		const empty = { ...capabilities, providers: [], fallback: { supported: true, source: "legacy_boolean" } } as const;
		expect(resolvePrefillPolicy(empty, true, undefined, "provider_default")).toMatchObject({
			applied: true,
			adjustment: null,
			capability: { kind: "fallback", status: "supported", source: "legacy_boolean" },
		});
		expect(resolvePrefillPolicy(empty, true, { only: ["unknown/provider"] }, "provider_default"))
			.toMatchObject({
				applied: true,
				adjustment: null,
				capability: { kind: "fallback_observation", status: "supported", observedStatus: "unknown" },
			});
	});
});

function disabledBaselinePolicy(): CompactionReasoningPolicy {
	return {
		floor: { kind: "reasoning_disabled" },
		modelDefaultSelection: { kind: "model_default", effort: "minimal" },
		runtimeFallback: {
			kind: "unknown_model",
			selection: { kind: "model_default", effort: "minimal" },
		},
		selection: { kind: "reasoning_disabled" },
		source: "custom_provider",
	};
}

function knownCapabilities(
	efforts: readonly CompactionReasoningEffort[] = allEfforts,
): CompactionReasoningCapabilities {
	return {
		support: { kind: "known", efforts },
		modelDefault: { kind: "explicit_effort", effort: "minimal" },
	};
}

describe("compaction reasoning capability metadata", () => {
	it("loads explicit effort/default metadata for exact models and normalized IDs", () => {
		expect(openRouterModelCapabilities("openai/gpt-5-mini").compactionReasoning).toEqual({
			support: { kind: "known", efforts: ["high", "low", "medium", "minimal"] },
			modelDefault: { kind: "explicit_effort", effort: "medium" },
		});
		expect(openRouterModelCapabilities("  OPENAI/GPT-6.1-SOL ").compactionReasoning).toEqual({
			support: { kind: "partially_known", efforts: ["high", "low", "medium", "xhigh"] },
			modelDefault: { kind: "explicit_effort", effort: "medium" },
		});
	});

	it("keeps retired catalog aliases unknown instead of preserving stale observations", () => {
		expect(openRouterModelCapabilities("  ~OPENAI/GPT-LATEST ").compactionReasoning).toEqual({
			support: { kind: "unknown" },
			modelDefault: { kind: "provider_default", relativeOrder: "unknown" },
		});
	});

	it("distinguishes custom-provider and unlisted-model metadata", () => {
		expect(compactionReasoningCapabilitiesForModel("local/model", false)).toEqual({
			support: { kind: "unknown" },
			modelDefault: { kind: "explicit_effort", effort: "minimal" },
		});
		expect(compactionReasoningCapabilitiesForModel("unknown/provider-model", true)).toEqual({
			support: { kind: "unknown" },
			modelDefault: { kind: "provider_default", relativeOrder: "unknown" },
		});
	});

	it("keeps ordinary-loop reasoning defaults unchanged", () => {
		expect(openRouterModelPolicy("openai/gpt-5-mini").defaultReasoningEffort).toBe("minimal");
	});

	it.each(["openai/gpt-4o-mini", "amazon/nova-lite-v1"])(
		"keeps non-reasoning model defaults in the provider-default capability shape for %s",
		(model) => {
			expect(openRouterModelPolicy(model).defaultReasoningEffort).toBeUndefined();
			expect(resolveToolCallPolicyForModel(model, true, { kind: "bickr_automatic" })).toMatchObject({
				reasoningShape: "provider_default",
				appliedStrategy: "require",
				capability: { observation: { status: "supported" } },
			});
			expect(resolvePrefillPolicyForModel(model, true, true)).toMatchObject({
				reasoningShape: "provider_default",
				applied: true,
				adjustment: null,
			});
		},
	);
});

describe("compaction reasoning policy", () => {
	it("joins the exact DeepSeek safety floor with its metadata default without shadowing generated capabilities", () => {
		const policy = openRouterModelPolicy("deepseek/deepseek-v4-flash-0731");

		expect(policy).toMatchObject({
			cacheControl: false,
			compactionReasoningFloor: { kind: "explicit_effort", effort: "low" },
			contextLength: 1_048_576,
			disabledReasoning: true,
			prefill: { kind: "provider_matrix", version: 2 },
			requiredToolCalls: { fallback: { supported: true } },
			structuredOutputs: true,
		});
		expect(compactionReasoningPolicyForModel("deepseek/deepseek-v4-flash-0731", true)).toMatchObject({
			floor: { kind: "explicit_effort", effort: "low" },
			selection: { kind: "model_default", effort: "high" },
			source: "openrouter_semantic_override",
		});
		expect(compactionReasoningPolicyForModel("deepseek/deepseek-v4-flash-0731:free", true)).toMatchObject({
			floor: { kind: "model_default" },
			selection: { kind: "model_default" },
			source: "openrouter_unknown",
		});
	});

	it("folds serviced reasoning-on probe observations into unknown compaction support", () => {
		// Xiaomi MiMo V2.6 Flash publishes no effort metadata, but every provider route
		// serviced the reasoning-on probes at minimal; monotonic effort support
		// then serves any explicit compaction effort instead of refusing.
		const model = "xiaomi/mimo-v2.6-flash";
		expect(compactionReasoningCapabilitiesForModel(model, true)).toEqual({
			support: { kind: "partially_known", efforts: ["minimal"] },
			modelDefault: { kind: "provider_default", relativeOrder: "unknown" },
		});
		expect(openRouterModelCapabilities(model).compactionReasoning.support).toEqual({ kind: "unknown" });
		expect(resolveCompactionReasoningSelection({
			policy: compactionReasoningPolicyForModel(model, true, { only: ["xiaomi/fp8"] }),
			request: { kind: "explicit_effort", effort: "high" },
			capabilities: compactionReasoningCapabilitiesForModel(model, true, { only: ["xiaomi/fp8"] }),
		})).toMatchObject({
			kind: "selected",
			decision: { kind: "configuration", request: { kind: "explicit_effort", effort: "high" } },
			selection: { kind: "explicit_effort", effort: "high" },
			provenance: { support: "partially_known" },
		});
	});

	it("keeps the Xiaomi minimum route-sensitive and metadata-driven", () => {
		const model = "xiaomi/mimo-v2.6-flash";
		expect(compactionReasoningPolicyForModel(model, true, { only: ["xiaomi/fp8"] })).toMatchObject({
			floor: { kind: "model_default" },
			knownFailure: "server_tool_crash",
			selection: { kind: "model_default" },
		});
		expect(compactionReasoningPolicyForModel(model, true)).toMatchObject({
			floor: { kind: "reasoning_disabled" },
			selection: { kind: "reasoning_disabled" },
		});
	});
});

describe("canonical compaction reasoning resolution", () => {
	it.each(allEfforts)("uses the canonical ordering for an explicit %s request", (effort) => {
		const resolution = resolveCompactionReasoningSelection({
			policy: disabledBaselinePolicy(),
			request: { kind: "explicit_effort", effort },
			capabilities: knownCapabilities(),
		});

		expect(resolution).toMatchObject({
			kind: "selected",
			decision: { kind: "configuration", request: { kind: "explicit_effort", effort } },
			selection: { kind: "explicit_effort", effort },
			provenance: {
				configuration: { kind: "explicit_effort", effort },
				modelDefault: { kind: "explicit_effort", effort: "minimal" },
				safetyFloor: { kind: "reasoning_disabled" },
				learnedFloor: null,
			},
		});
	});

	it("accepts any effort at or above the weakest known-supported effort", () => {
		// Effort support is monotonic: reasoning observed at low validates every
		// stronger effort, so a gap in the observed set never rejects or rewrites
		// a request above the weakest observation.
		const resolution = resolveCompactionReasoningSelection({
			policy: disabledBaselinePolicy(),
			request: { kind: "explicit_effort", effort: "medium" },
			capabilities: knownCapabilities(["xhigh", "low", "high"]),
		});

		expect(resolution).toMatchObject({
			kind: "selected",
			decision: { kind: "configuration", request: { kind: "explicit_effort", effort: "medium" } },
			selection: { kind: "explicit_effort", effort: "medium" },
		});
	});

	it.each(["known", "partially_known"] as const)("uses the disabled baseline below the weakest %s effort", kind => {
		const resolution = resolveCompactionReasoningSelection({
			policy: disabledBaselinePolicy(),
			request: { kind: "explicit_effort", effort: "minimal" },
			capabilities: { ...knownCapabilities(), support: { kind, efforts: ["xhigh", "low", "high"] } },
		});

		expect(resolution).toMatchObject({
			kind: "selected",
			decision: {
				kind: "below_minimum_disabled",
				requestedEffort: "minimal",
				minimumEffort: "low",
			},
			selection: { kind: "reasoning_disabled" },
			runtimeFallback: disabledBaselinePolicy().runtimeFallback,
		});
		expect(isCompactionReasoningResolution(JSON.parse(JSON.stringify(resolution)))).toBe(true);
		expect(isCompactionReasoningResolution({ ...resolution, decision: { ...resolution.decision, minimumEffort: "none" } })).toBe(false);
	});

	it("raises an explicit request when a learned floor still requires reasoning", () => {
		expect(resolveCompactionReasoningSelection({
			policy: disabledBaselinePolicy(),
			request: { kind: "explicit_effort", effort: "minimal" },
			learnedFloor: { kind: "explicit_effort", effort: "minimal" },
			capabilities: knownCapabilities(["low", "high"]),
		})).toMatchObject({
			selection: { kind: "explicit_effort", effort: "low" },
			decision: { kind: "supported_effort_normalization", requiredEffort: "minimal", appliedEffort: "low" },
		});
	});

	it("raises a below-minimum effort when the routed baseline requires reasoning", () => {
		const model = "xiaomi/mimo-v2.6-flash";
		const policy = compactionReasoningPolicyForModel(model, true, { only: ["xiaomi/fp8"] });
		expect(policy.selection.kind).toBe("model_default");
		expect(resolveCompactionReasoningSelection({
			policy,
			request: { kind: "explicit_effort", effort: "minimal" },
			capabilities: knownCapabilities(["low", "high"]),
		})).toMatchObject({
			selection: { kind: "explicit_effort", effort: "low" },
			decision: { kind: "supported_effort_normalization" },
		});
	});

	it("preserves no-request baselines for known, custom-provider, and unlisted models", () => {
		for (const input of [
			{ model: "openai/gpt-5-mini", openRouter: true },
			{ model: "local/model", openRouter: false },
			{ model: "unknown/provider-model", openRouter: true },
		]) {
			const policy = compactionReasoningPolicyForModel(input.model, input.openRouter);
			const resolution = resolveCompactionReasoningSelection({
				policy,
				capabilities: compactionReasoningCapabilitiesForModel(input.model, input.openRouter),
			});

			expect(resolution).toMatchObject({
				kind: "selected",
				selection: policy.selection,
				runtimeFallback: policy.runtimeFallback,
			});
		}
	});

	it("attributes an unchanged permissive policy outcome to its baseline", () => {
		const resolution = resolveCompactionReasoningSelection({
			policy: disabledBaselinePolicy(),
			capabilities: knownCapabilities(),
		});
		expect(resolution).toMatchObject({
			kind: "selected",
			decision: { kind: "baseline", selection: { kind: "reasoning_disabled" } },
			selection: { kind: "reasoning_disabled" },
		});
		expect(isCompactionReasoningResolution(resolution)).toBe(true);
		expect(isCompactionReasoningResolution({ ...resolution, decision: undefined })).toBe(false);
	});

	it("preserves an explicit effort for an unlisted OpenRouter model", () => {
		const model = "provider/not-yet-in-the-capabilities-table";
		const resolution = resolveCompactionReasoningSelection({
			policy: compactionReasoningPolicyForModel(model, true),
			request: { kind: "explicit_effort", effort: "low" },
			capabilities: compactionReasoningCapabilitiesForModel(model, true),
		});

		expect(resolution).toEqual({
			kind: "selected",
			decision: {
				kind: "configuration",
				request: { kind: "explicit_effort", effort: "low" },
			},
			selection: { kind: "explicit_effort", effort: "low" },
			runtimeFallback: { kind: "none" },
			provenance: {
				configuration: { kind: "explicit_effort", effort: "low" },
				modelDefault: { kind: "provider_default", relativeOrder: "unknown" },
				safetyFloor: { kind: "model_default" },
				learnedFloor: null,
				baselineSelection: { kind: "model_default" },
				support: "unknown",
				policySource: "openrouter_unknown",
			},
		});
	});

	it("selects explicit efforts for registered and manual unknown-support policies", () => {
		for (const [model, policySource] of [
			["~test/unknown-latest", "openrouter_generated"],
			[openRouterFreeModel, "openrouter_manual"],
		] as const) {
			const capabilities = compactionReasoningCapabilitiesForModel(model, true);
			expect(capabilities.support).toEqual({ kind: "unknown" });
			expect(resolveCompactionReasoningSelection({
				policy: compactionReasoningPolicyForModel(model, true),
				request: { kind: "explicit_effort", effort: "low" },
				capabilities,
			})).toMatchObject({
				kind: "selected",
				decision: {
					kind: "configuration",
					request: { kind: "explicit_effort", effort: "low" },
				},
				selection: { kind: "explicit_effort", effort: "low" },
				runtimeFallback: { kind: "none" },
				provenance: { policySource, support: "unknown" },
			});
		}
	});

	it("refuses an explicit effort for a registered unsupported model", () => {
		const model = "google/gemini-2.5-flash-image";
		const capabilities = compactionReasoningCapabilitiesForModel(model, true);
		expect(capabilities.support).toEqual({ kind: "unsupported" });
		const resolution = resolveCompactionReasoningSelection({
			policy: compactionReasoningPolicyForModel(model, true),
			request: { kind: "explicit_effort", effort: "low" },
			capabilities,
		});
		expect(resolution).toMatchObject({
			kind: "refused",
			refusal: {
				kind: "no_supported_effort",
				required: { kind: "explicit_effort", effort: "low" },
				supportedEfforts: [],
			},
			provenance: { policySource: "openrouter_generated", support: "unsupported" },
		});
		expect(isCompactionReasoningResolution(resolution)).toBe(true);
	});

	it("uses a max provider default only as the no-request baseline", () => {
		const model = "~moonshotai/kimi-latest";
		expect(compactionReasoningCapabilitiesForModel(model, true)).toMatchObject({
			modelDefault: { kind: "provider_default", relativeOrder: "above_xhigh" },
		});

		const configuredResolution = resolveCompactionReasoningSelection({
			policy: compactionReasoningPolicyForModel(model, true),
			request: { kind: "explicit_effort", effort: "high" },
			capabilities: compactionReasoningCapabilitiesForModel(model, true),
		});

		expect(configuredResolution).toMatchObject({
			kind: "selected",
			decision: { kind: "configuration" },
			selection: { kind: "explicit_effort", effort: "high" },
			provenance: {
				configuration: { kind: "explicit_effort", effort: "high" },
				modelDefault: { kind: "provider_default", relativeOrder: "above_xhigh" },
			},
		});
		expect(resolveCompactionReasoningSelection({
			policy: compactionReasoningPolicyForModel(model, true),
			capabilities: compactionReasoningCapabilitiesForModel(model, true),
			learnedFloor: { kind: "explicit_effort", effort: "minimal" },
		})).toMatchObject({
			kind: "selected",
			decision: {
				kind: "supported_effort_normalization",
				requiredEffort: "minimal",
				appliedEffort: "low",
			},
			selection: { kind: "explicit_effort", effort: "low" },
			provenance: {
				learnedFloor: { kind: "explicit_effort", effort: "minimal" },
			},
		});
		expect(resolveCompactionReasoningSelection({
			policy: compactionReasoningPolicyForModel(model, true),
			request: { kind: "explicit_effort", effort: "low" },
			capabilities: compactionReasoningCapabilitiesForModel(model, true),
		})).toMatchObject({
			kind: "selected",
			decision: { kind: "configuration" },
			selection: { kind: "explicit_effort", effort: "low" },
		});
	});

	it("selects an explicit effort above a provider default known to be below minimal", () => {
		expect(resolveCompactionReasoningSelection({
			policy: disabledBaselinePolicy(),
			request: { kind: "explicit_effort", effort: "medium" },
			capabilities: {
				support: { kind: "known", efforts: allEfforts },
				modelDefault: { kind: "provider_default", relativeOrder: "below_minimal" },
			},
		})).toMatchObject({
			kind: "selected",
			selection: { kind: "explicit_effort", effort: "medium" },
		});
	});

	it.each([
		["openai/gpt-5.4-mini", "low"],
		["tencent/hy4.1-flash", "high"],
	])("turns reasoning off for minimal on %s", (model, minimumEffort) => {
		const capabilities = compactionReasoningCapabilitiesForModel(model, true);

		expect(resolveCompactionReasoningSelection({
			policy: compactionReasoningPolicyForModel(model, true),
			request: { kind: "explicit_effort", effort: "minimal" },
			capabilities,
		})).toMatchObject({
			kind: "selected",
			decision: {
				kind: "below_minimum_disabled",
				requestedEffort: "minimal",
				minimumEffort,
			},
			selection: { kind: "reasoning_disabled" },
			provenance: {
				configuration: { kind: "explicit_effort", effort: "minimal" },
			},
		});
	});

	it("serves an explicit provider-default request when registry default metadata is absent", () => {
		for (const support of [{ kind: "unsupported" }, { kind: "unknown" }] as const) {
			expect(resolveCompactionReasoningSelection({
				policy: disabledBaselinePolicy(),
				request: { kind: "model_default" },
				capabilities: {
					support,
					modelDefault: { kind: "absent" },
				},
			})).toEqual({
				kind: "selected",
				decision: { kind: "configuration", request: { kind: "model_default" } },
				selection: { kind: "model_default" },
				runtimeFallback: { kind: "none" },
				provenance: {
					configuration: { kind: "model_default" },
					modelDefault: { kind: "absent" },
					safetyFloor: { kind: "reasoning_disabled" },
					learnedFloor: null,
					baselineSelection: { kind: "reasoning_disabled" },
					support: support.kind,
					policySource: "custom_provider",
				},
			});
		}
	});

	it("uses the model default when reasoning is unsupported and no default is declared", () => {
		const model = "~test/unsupported-reasoning";
		const policy = compactionReasoningPolicyForModel(model, true);
		expect(resolveCompactionReasoningSelection({
			policy,
			capabilities: compactionReasoningCapabilitiesForModel(model, true),
		})).toEqual({
			kind: "selected",
			decision: { kind: "model_default", modelDefault: { kind: "absent" } },
			selection: { kind: "model_default" },
			runtimeFallback: { kind: "none" },
			provenance: {
				configuration: null,
				modelDefault: { kind: "absent" },
				safetyFloor: { kind: "model_default" },
				learnedFloor: null,
				baselineSelection: { kind: "model_default" },
				support: "unsupported",
				policySource: "openrouter_generated",
			},
		});
	});

	it("does not compare an explicit effort with a provider default of unknown relative order", () => {
		const resolution = resolveCompactionReasoningSelection({
			policy: disabledBaselinePolicy(),
			request: { kind: "explicit_effort", effort: "high" },
			capabilities: {
				support: { kind: "known", efforts: allEfforts },
				modelDefault: { kind: "provider_default", relativeOrder: "unknown" },
			},
		});

		expect(resolution).toMatchObject({
			kind: "selected",
			decision: { kind: "configuration" },
			selection: { kind: "explicit_effort", effort: "high" },
		});
	});

	it("bounds requests below the weakest partial observation and accepts stronger efforts", () => {
		const capabilities = {
			support: { kind: "partially_known", efforts: ["high"] },
			modelDefault: { kind: "provider_default", relativeOrder: "below_minimal" },
		} as const;
		expect(resolveCompactionReasoningSelection({
			policy: disabledBaselinePolicy(),
			request: { kind: "explicit_effort", effort: "medium" },
			capabilities,
		})).toMatchObject({
			kind: "selected",
			selection: { kind: "reasoning_disabled" },
			decision: { kind: "below_minimum_disabled", requestedEffort: "medium", minimumEffort: "high" },
			provenance: { support: "partially_known" },
		});
		expect(resolveCompactionReasoningSelection({
			policy: disabledBaselinePolicy(),
			request: { kind: "explicit_effort", effort: "xhigh" },
			capabilities,
		})).toMatchObject({
			kind: "selected",
			selection: { kind: "explicit_effort", effort: "xhigh" },
		});
		expect(resolveCompactionReasoningSelection({
			policy: disabledBaselinePolicy(),
			request: { kind: "explicit_effort", effort: "minimal" },
			capabilities: {
				support: { kind: "partially_known", efforts: [] },
				modelDefault: { kind: "provider_default", relativeOrder: "below_minimal" },
			},
		})).toMatchObject({
			kind: "selected",
			selection: { kind: "explicit_effort", effort: "minimal" },
			runtimeFallback: { kind: "none" },
			provenance: { support: "partially_known" },
		});
	});

	it("returns no_supported_effort only when the model does not support reasoning", () => {
		expect(resolveCompactionReasoningSelection({
			policy: disabledBaselinePolicy(),
			request: { kind: "explicit_effort", effort: "xhigh" },
			capabilities: { support: { kind: "unsupported" }, modelDefault: { kind: "absent" } },
		})).toMatchObject({
			kind: "refused",
			refusal: {
				kind: "no_supported_effort",
				required: { kind: "explicit_effort", effort: "xhigh" },
				supportedEfforts: [],
			},
		});
		// A known set that stops below the request is not a refusal: reasoning
		// support is monotonic, so support at minimal implies support at xhigh.
		expect(resolveCompactionReasoningSelection({
			policy: disabledBaselinePolicy(),
			request: { kind: "explicit_effort", effort: "xhigh" },
			capabilities: knownCapabilities(["minimal", "low", "high"]),
		})).toMatchObject({
			kind: "selected",
			selection: { kind: "explicit_effort", effort: "xhigh" },
		});
	});

	it("normalizes unsupported explicit effort and raises disabled reasoning to the exact-model quality floor", () => {
		const model = "deepseek/deepseek-v4-flash-0731";
		expect(resolveCompactionReasoningSelection({
			policy: compactionReasoningPolicyForModel(model, true),
			request: { kind: "explicit_effort", effort: "low" },
			capabilities: compactionReasoningCapabilitiesForModel(model, true),
		})).toMatchObject({
			kind: "selected",
			decision: { kind: "configuration" },
			selection: { kind: "explicit_effort", effort: "low" },
		});
		const resolution = resolveCompactionReasoningSelection({
			policy: compactionReasoningPolicyForModel(model, true),
			request: { kind: "explicit_effort", effort: "minimal" },
			capabilities: compactionReasoningCapabilitiesForModel(model, true),
		});

		expect(resolution).toMatchObject({
			kind: "selected",
			decision: {
				kind: "supported_effort_normalization",
				requiredEffort: "minimal",
				appliedEffort: "low",
			},
			selection: { kind: "explicit_effort", effort: "low" },
			provenance: {
				configuration: { kind: "explicit_effort", effort: "minimal" },
				safetyFloor: { kind: "explicit_effort", effort: "low" },
			},
		});
		expect(resolveCompactionReasoningSelection({
			policy: compactionReasoningPolicyForModel(model, true),
			request: { kind: "reasoning_disabled" },
			capabilities: compactionReasoningCapabilitiesForModel(model, true),
		})).toMatchObject({
			kind: "selected",
			decision: { kind: "safety_floor", floor: { kind: "explicit_effort", effort: "low" } },
			selection: { kind: "explicit_effort", effort: "low" },
		});
	});

	it("attributes a disabled-reasoning quality correction to the safety floor at the resolver", () => {
		const policy: CompactionReasoningPolicy = {
			...disabledBaselinePolicy(),
			floor: { kind: "explicit_effort", effort: "xhigh" },
			selection: { kind: "explicit_effort", effort: "xhigh" },
		};
		expect(resolveCompactionReasoningSelection({
			policy,
			request: { kind: "reasoning_disabled" },
			capabilities: {
				support: { kind: "known", efforts: allEfforts },
				modelDefault: { kind: "absent" },
			},
		})).toMatchObject({
			kind: "selected",
			decision: { kind: "safety_floor", floor: { kind: "explicit_effort", effort: "xhigh" } },
			selection: { kind: "explicit_effort", effort: "xhigh" },
		});
	});

	it("joins the frozen learned minimal floor without replacing a stronger configuration", () => {
		const learnedFloor = { kind: "explicit_effort", effort: "minimal" } as const;
		expect(resolveCompactionReasoningSelection({
			policy: disabledBaselinePolicy(),
			capabilities: { support: { kind: "unknown" }, modelDefault: { kind: "explicit_effort", effort: "minimal" } },
			learnedFloor,
		})).toMatchObject({
			kind: "selected",
			decision: { kind: "learned_floor", floor: learnedFloor },
			selection: { kind: "explicit_effort", effort: "minimal" },
			provenance: { learnedFloor },
		});
		// The learned minimal floor proves the model reasons, and effort support
		// is monotonic, so the stronger configured request is served as-is.
		expect(resolveCompactionReasoningSelection({
			policy: disabledBaselinePolicy(),
			request: { kind: "explicit_effort", effort: "high" },
			capabilities: { support: { kind: "unknown" }, modelDefault: { kind: "explicit_effort", effort: "minimal" } },
			learnedFloor,
		})).toMatchObject({
			kind: "selected",
			decision: { kind: "configuration", request: { kind: "explicit_effort", effort: "high" } },
			selection: { kind: "explicit_effort", effort: "high" },
			provenance: { learnedFloor },
		});
	});

	it("preserves generic model-default requests for unknown support", () => {
		const policy = compactionReasoningPolicyForModel(openRouterFreeModel, true);
		expect(resolveCompactionReasoningSelection({
			policy,
			capabilities: compactionReasoningCapabilitiesForModel(openRouterFreeModel, true),
		})).toMatchObject({
			kind: "selected",
			selection: { kind: "model_default" },
		});
	});
});


describe("structured-output provider evidence", () => {
	const model = "deepseek/deepseek-v4.1-flash";

	it.each<JsonObject | undefined>([
		undefined,
		{ only: ["DeepSeek"] },
		{ only: ["deepseek/fp8"] },
		{ only: ["Fireworks", "DeepSeek"] },
		{ order: ["Fireworks"] },
		{ order: ["Fireworks"], allow_fallbacks: true },
		{ order: ["DeepSeek"], allow_fallbacks: false },
	])("avoids JSON schema whenever native DeepSeek can serve the request: %j", (routing) => {
		expect(openRouterModelPolicy(model, routing)).toMatchObject({
			structuredOutputs: false,
			structuredOutputCompaction: false,
		});
		expect(effectiveCompactionModeForModel(model, true, "structured_output", routing)).toBe("tool_call_cache_friendly");
	});

	it.each<JsonObject>([
		{ only: ["Fireworks"] },
		{ only: ["fireworks/fp8"] },
		{ order: ["Fireworks"], allow_fallbacks: false },
		{ ignore: ["DEEPSEEK"] },
		{ only: ["DeepSeek", "Fireworks"], ignore: ["deepseek"] },
	])("retains JSON schema when routing excludes native DeepSeek: %j", (routing) => {
		expect(openRouterModelPolicy(model, routing)).toMatchObject({
			structuredOutputs: true,
			structuredOutputCompaction: true,
		});
		expect(effectiveCompactionModeForModel(model, true, undefined, routing)).toBe("tool_call_cache_friendly");
		expect(effectiveCompactionModeForModel(model, true, "structured_output", routing)).toBe("structured_output");
	});

	it("preserves the generated model observation and other DeepSeek models", () => {
		expect(openRouterModelCapabilities(model).structuredOutputs).toBe(true);
		const other = "deepseek/deepseek-v4-flash-0731";
		expect(openRouterModelPolicy(other, { only: ["DeepSeek"] }).structuredOutputs)
			.toBe(openRouterModelCapabilities(other).structuredOutputs);
	});
});

describe("Meta-served Muse request rules", () => {
	const museModels = [
		"meta/muse-spark-1.2",
		"meta/muse-spark-1.3-contributor-20260902",
		"~META/muse-spark-1.3:nitro",
		"meta/muse-ember",
		"meta/muse-ember-1.1",
		"meta/muse-ember-1.1-20261216",
		"~meta/muse-ember:nitro",
		"meta/muse-wonder",
		"meta/muse-wonder-20270101",
		"~meta/muse-wonder:nitro",
		"meta/muse-future-9.0",
	];

	it.each(museModels)("applies all three rules and automatic tool choice to %s", (model) => {
		expect(reasoningHistoryReplayPolicyForModel(model, true)).toEqual({ kind: "encrypted_details_only" });
		expect(structuredCompactionToolsPolicyForModel(model, true, false)).toEqual({ kind: "omit_tools_and_choice" });
		expect(tokenProbeCompletionTokensForModel(model, true, false)).toBe(16);
		for (const strategy of ["at_will", "railroad", "require"] as const) {
			expect(resolveToolCallPolicyForModel(model, true, { kind: "strategy", strategy }, { only: ["google-vertex"] }).appliedStrategy)
				.not.toBe("require");
		}
	});

	it.each(["meta/muse-spark-open", "meta/muse-glimmer-1.5", "meta/muse-glimmer-1.5:tee", "meta/muse-glimmer-30b", "~meta/muse-spark-open:nitro", "meta/muse-glimmer-30b:batch"])("keeps open-weight Muse defaults for %s", (model) => {
		expect(reasoningHistoryReplayPolicyForModel(model, true)).toEqual({ kind: "replay_all" });
		expect(structuredCompactionToolsPolicyForModel(model, true, false)).toEqual({ kind: "retain_tools_and_disable" });
		expect(tokenProbeCompletionTokensForModel(model, true, false)).toBe(1);
	});

	it.each(["meta/muse-glimmer-1.5", "meta/muse-spark-open"])("allows required tools with measured non-Meta routes for %s", (model) => {
		expect(resolveToolCallPolicyForModel(model, true, { kind: "strategy", strategy: "require" })).toMatchObject({
			appliedStrategy: "require",
			capability: { adjustment: null },
		});
	});

	it("keeps the conservative fallback for an unknown Muse ID", () => {
		const model = "meta/muse-future-9.0";
		expect(reasoningHistoryReplayPolicyForModel(model, true)).toEqual({ kind: "encrypted_details_only" });
		expect(structuredCompactionToolsPolicyForModel(model, true, false)).toEqual({ kind: "omit_tools_and_choice" });
		expect(tokenProbeCompletionTokensForModel(model, true, false)).toBe(16);
		expect(resolveToolCallPolicyForModel(model, true, { kind: "strategy", strategy: "require" }).appliedStrategy).toBe("railroad");
	});

	it("keeps custom-provider reasoning replay unchanged", () => {
		expect(reasoningHistoryReplayPolicyForModel("meta/muse-ember-1.1", false)).toEqual({ kind: "replay_all" });
	});

	it("compares dated, aliased and variant model IDs by canonical identity", () => {
		expect(openRouterModelIdentity(" ~META/muse-spark-1.3-20260902:nitro ")).toBe("meta/muse-spark-1.3");
		expect(openRouterModelIdentity("meta/muse-ember-1.1")).toBe("meta/muse-ember-1.1");
	});
});
