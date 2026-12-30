import { expect, it } from "vitest";
import { compactionFallbackLimits, type CompactionFallback } from "./compaction-fallback";
import {
	applyInferenceOverridePatch, inferenceFieldAnnotations, ownerInferenceConfigurationOverrides,
	parseInferenceConfigurationOverridePatch, parseInferenceConfigurationOverrides, parseStoredInferenceConfigurationOverrides,
	resolveInferenceConfiguration, type InferenceConfigurationNode,
} from "./inference-configuration";

const target = { kind: "configuration", configurationId: "cfg_summary" } as const;
const openRouter = "https://openrouter.ai/api/v1";

it("uses model context defaults and enforces the destination window, output and margin", () => {
	const limits = (fields: Partial<Extract<CompactionFallback, { kind: "configuration" }>>, model = "minimax/minimax-m2.5", baseUrl = openRouter) =>
		compactionFallbackLimits({ ...target, ...fields }, model, baseUrl);
	expect(limits({})).toEqual({ contextWindowTokens: 65_536, maxOutputTokens: 16_000 });
	expect(limits({ contextWindowTokens: 65_537 })).toBeUndefined();
	expect(limits({}, "meta/muse-ember-1.1")).toEqual({ contextWindowTokens: 128_000, maxOutputTokens: 16_000 });
	expect(limits({}, "unknown/model")).toBeUndefined();
	expect(limits({}, "minimax/minimax-m2.5", "https://provider.example/v1")).toBeUndefined();
	expect(limits({ contextWindowTokens: 16_000 }, "unknown/model")).toEqual({ contextWindowTokens: 16_000, maxOutputTokens: 4_000 });
	expect(limits({ contextWindowTokens: 2_000, maxOutputTokens: 1_001 })).toBeUndefined();
	expect(limits({ contextWindowTokens: 1_024, maxOutputTokens: 512 })).toBeUndefined();
	expect(limits({ contextWindowTokens: 1_025, maxOutputTokens: 512 })).toEqual({ contextWindowTokens: 1_025, maxOutputTokens: 512 });
});

it.each([
	{ kind: "off", configurationId: "cfg_summary" },
	{ kind: "configuration" },
	{ ...target, extra: true },
	{ ...target, contextWindowTokens: 1_000_001 },
	{ ...target, contextWindowTokens: 1.5 },
	{ ...target, maxOutputTokens: 0 },
	{ ...target, maxOutputTokens: null },
])("rejects noncanonical fallback values %j on write and read", value => {
	const overrides = { compactionFallback: { kind: "value", value } };
	expect(() => parseInferenceConfigurationOverrides(overrides)).toThrow();
	expect(() => parseStoredInferenceConfigurationOverrides(overrides)).toThrow();
});

it("inherits the nearest whole fallback and restores inheritance without leaking credentials into overrides", () => {
	const root = {
		id: "account", kind: "account_default", ownerUserId: "owner", parentId: null, revision: 1,
		createdAt: "2026-12-01", updatedAt: "2026-12-01", credential: { mode: "none", secretVersion: 0 }, overrides: {},
	} satisfies InferenceConfigurationNode;
	const parent = {
		...root, id: "parent", kind: "custom", parentId: root.id, name: "Parent", nameKey: "parent",
		overrides: parseInferenceConfigurationOverrides({
			compactionFallback: { kind: "value", value: { ...target, contextWindowTokens: 8_000, maxOutputTokens: 2_000 } },
		}),
	} satisfies InferenceConfigurationNode;
	const child = {
		...parent, id: "child", parentId: parent.id, name: "Child", nameKey: "child",
		overrides: parseInferenceConfigurationOverrides({ compactionFallback: { kind: "value", value: target } }),
	} satisfies InferenceConfigurationNode;
	expect(resolveInferenceConfiguration([root]).effective.compactionFallback).toEqual({ kind: "off" });
	expect(resolveInferenceConfiguration([child, parent, root]).effective.compactionFallback).toEqual(target);
	const off = applyInferenceOverridePatch(child.overrides, parseInferenceConfigurationOverridePatch({ compactionFallback: { kind: "value", value: { kind: "off" } } }));
	expect(resolveInferenceConfiguration([{ ...child, overrides: off }, parent, root]).effective.compactionFallback).toEqual({ kind: "off" });
	const inherited = applyInferenceOverridePatch(off, parseInferenceConfigurationOverridePatch({ compactionFallback: { kind: "inherit" } }));
	const resolution = resolveInferenceConfiguration([{ ...child, overrides: inherited }, parent, root]);
	expect(inferenceFieldAnnotations(inherited, resolution).compactionFallback).toMatchObject({
		override: { kind: "inherit" },
		effective: { ...target, contextWindowTokens: 8_000, maxOutputTokens: 2_000 },
		provenance: { source: { configurationId: parent.id } },
	});
	expect(ownerInferenceConfigurationOverrides(parent.overrides)).toEqual(parent.overrides);
});
