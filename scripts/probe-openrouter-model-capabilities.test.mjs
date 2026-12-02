import { describe, expect, it, vi } from 'vitest';
import { createHash } from 'node:crypto';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { openRouterFreeModel, openRouterModelCapabilities } from '../packages/shared/src/openrouter-model-capabilities.ts';
import {
	assertCatalogRemovalIsSafe,
	assertCatalogEvidence,
	capabilitiesNeedProbe,
	capabilityProbeCatalogCoverage,
	capabilityProbeCatalogFingerprint,
	capabilityProbePassKey,
	compactionReasoningCapabilitiesFromModelMetadata,
	classifyPrefillProbePair,
	classifyPrefillProbeResponse,
	classifyRequiredToolProbeAttempts,
	classifyRequiredToolProbeResponse,
	eligibleOpenRouterProviderCatalog,
	entriesForCurrentModels,
	generatedTableText,
	legacyPrefillCapabilities,
	legacyRequiredToolCapabilities,
	main,
	openRouterEndpointAvailability,
	parseArgs,
	probeReasoningOff,
	providerPrefillControlRequest,
	providerPrefillRequest,
	providerRequiredToolCallRequest,
	providerRequiredToolControlRequest,
	projectCapabilityProbe,
	projectRequiredToolProbe,
	readCheckpoint,
	readExistingEntries,
	requiredToolProbeMatrix,
	requiredToolProbeShapes,
	remainingProbeBatch,
	resumableProviderProgress,
	validateCapabilityEntries,
} from './probe-openrouter-model-capabilities.mjs';

const baseCapabilities = {
	prefill: legacyPrefillCapabilities(true, 'legacy_boolean'),
	structuredOutputs: true,
	requiredToolCalls: legacyRequiredToolCapabilities(true, 'legacy_boolean'),
	disabledReasoning: true,
	disabledReasoningProbe: 'plain',
	cacheControl: false,
	compactionReasoning: {
		support: { kind: 'known', efforts: ['minimal', 'medium'] },
		modelDefault: { kind: 'explicit_effort', effort: 'medium' },
	},
	contextLength: 128_000,
};

describe('OpenRouter compaction reasoning metadata refresh', () => {
	it('ships a table that passes the catalog guard against the recorded snapshot', async () => {
		const snapshot = JSON.parse(await fs.readFile(new URL('./fixtures/openrouter-text-catalog.json', import.meta.url), 'utf8'));
		const entries = await readExistingEntries(new URL('../packages/shared/src/openrouter-model-capabilities.generated.ts', import.meta.url));
		const models = new Map(snapshot.models.map(({ id, mandatory }) => [id, { id, reasoning: { mandatory } }]));
		const endpoints = new Map(snapshot.models.map(({ id, providers }) => [id, providers.map((provider) => ({ provider }))]));

		expect([...entries.keys()]).toEqual([...models.keys()]);
		assertCatalogEvidence([...entries], models, endpoints);
	});

	it('keeps legacy required-tool evidence explicitly sourced during upgrade', () => {
		expect(legacyRequiredToolCapabilities(true, 'legacy_boolean')).toEqual({
			kind: 'provider_matrix',
			version: 2,
			providers: [],
			fallback: { supported: true, source: 'legacy_boolean' },
		});
	});

	it('keeps legacy prefill evidence explicitly sourced during input-only upgrade', () => {
		expect(legacyPrefillCapabilities(true, 'legacy_boolean')).toEqual({
			kind: 'provider_matrix',
			version: 2,
			providers: [],
			fallback: { supported: true, source: 'legacy_boolean' },
		});
	});

	it('keeps the generated free-route fixture equal to the runtime conservative policy', () => {
		expect(openRouterModelCapabilities(openRouterFreeModel).requiredToolCalls)
			.toEqual(legacyRequiredToolCapabilities(false, 'conservative_policy'));
		expect(openRouterModelCapabilities(openRouterFreeModel).prefill)
			.toEqual(legacyPrefillCapabilities(false, 'conservative_policy'));
	});

	it('selects unknown required-tool shapes for a bounded second pass', () => {
		const requiredToolCalls = {
			kind: 'provider_matrix',
			version: 2,
			providers: [{
				provider: 'provider/a',
				providerDefault: { status: 'supported', source: 'probe' },
				reasoningOff: { status: 'supported', source: 'probe' },
				reasoningOn: { status: 'unknown', source: 'probe', effort: 'minimal' },
			}],
			fallback: { supported: false, source: 'legacy_boolean' },
		};
		expect(capabilitiesNeedProbe({ ...baseCapabilities, requiredToolCalls }, new Set(['requiredToolCalls']), true)).toBe(true);
		requiredToolCalls.providers[0].reasoningOn = { status: 'unsupported', source: 'probe', effort: 'minimal' };
		expect(capabilitiesNeedProbe({ ...baseCapabilities, requiredToolCalls }, new Set(['requiredToolCalls']), true)).toBe(false);
		expect(capabilitiesNeedProbe(baseCapabilities, new Set(['requiredToolCalls']), true)).toBe(true);
	});

	it('keeps every possibly routable endpoint regardless of advertised tool parameters', () => {
		const catalog = eligibleOpenRouterProviderCatalog({ data: { endpoints: [
			{
				tag: 'deepseek/fp8',
				status: 0,
				supported_parameters: ['reasoning'],
				pricing: { prompt: '0.000001', completion: '0.000002', request: '0' },
			},
			{
				tag: 'decart/fp4',
				status: 0,
				supported_parameters: ['tools', 'reasoning'],
				pricing: { prompt: '0.000003', completion: '0.000004', request: '0' },
			},
			{ tag: 'deepseek/unavailable', status: -2, supported_parameters: ['tools'] },
			{ tag: 'future/provider', status: 7, supported_parameters: [] },
		] } });

		expect(catalog.map(({ provider }) => provider)).toEqual([
			'decart/fp4',
			'deepseek/fp8',
			'future/provider',
		]);
		expect(catalog).toEqual(expect.arrayContaining([
			expect.objectContaining({ provider: 'deepseek/fp8', advertisesTools: false }),
			expect.objectContaining({ provider: 'decart/fp4', advertisesTools: true }),
			expect.objectContaining({ provider: 'future/provider', hasUnknownAvailability: true }),
		]));
		expect(openRouterEndpointAvailability(-2)).toBe('unavailable');
		expect(openRouterEndpointAvailability(0)).toBe('active');
		expect(openRouterEndpointAvailability(undefined)).toBe('unknown_included');
		expect(requiredToolProbeMatrix({
			reasoning: { supported_efforts: ['high', 'low'] },
			supportedParameters: ['reasoning'],
		}, catalog).map(({ provider, key }) => `${provider}:${key}`)).toEqual([
			'decart/fp4:providerDefault',
			'decart/fp4:reasoningOff',
			'decart/fp4:reasoningOn',
			'deepseek/fp8:providerDefault',
			'deepseek/fp8:reasoningOff',
			'deepseek/fp8:reasoningOn',
			'future/provider:providerDefault',
			'future/provider:reasoningOff',
			'future/provider:reasoningOn',
		]);
		expect(projectRequiredToolProbe({
			reasoning: { supported_efforts: ['high', 'low'] },
			supportedParameters: ['reasoning'],
		}, catalog)).toMatchObject({
			providers: 3,
			providerShapes: 9,
			minimumChatRequests: 18,
			maximumChatRequests: 81,
			unknownPricedPairs: 3,
		});
	});

	it('projects every capability, retry, unknown-priced pair, and full-catalog invariant separately', () => {
		const catalog = [
			{ provider: 'known/a', promptPrice: 0.000001, completionPrice: 0.000002, requestPrice: 0 },
			{ provider: 'known/b', promptPrice: 0.000003, completionPrice: 0.000004, requestPrice: 0 },
			{ provider: 'unknown/c', promptPrice: null, completionPrice: null, requestPrice: null },
		];
		const projection = projectCapabilityProbe({
			id: 'anthropic/claude-projection-model',
			reasoning: { supported_efforts: ['high', 'low'] },
			supportedParameters: ['reasoning'],
		}, catalog, new Set([
			'prefill', 'structuredOutputs', 'requiredToolCalls', 'disabledReasoning', 'cacheControl',
			'compactionReasoning', 'contextLength',
		]));
		expect(projection).toMatchObject({
			providerCatalogEntries: 3,
			logicalProbes: 23,
			minimumActualHttpRequests: 39,
			maximumActualHttpRequests: 144,
			unknownPricedPairs: 9,
			unknownPricedModelProbes: 3,
		});
		expect(projection.knownPricedUpperSubtotalUsd).toBeGreaterThan(0);
		expect(projection.byCapability.prefill).toMatchObject({
			logicalProbes: 9,
			minimumActualHttpRequests: 18,
			maximumActualHttpRequests: 54,
		});
		expect(projection.byCapability.requiredToolCalls).toMatchObject({
			logicalProbes: 9,
			minimumActualHttpRequests: 18,
			maximumActualHttpRequests: 81,
		});
		expect(capabilityProbeCatalogCoverage([
			{ id: 'model/a' }, { id: 'model/b' }, { id: openRouterFreeModel },
		], ['model/a', 'model/b'])).toEqual({
			catalogModelCount: 3,
			projectedModelCount: 2,
			pinnedModelCount: 1,
			complete: true,
			uncoveredModelIds: [],
		});
	});

	it('classifies paired required-tool results without treating transient failures as unsupported', () => {
		expect(classifyRequiredToolProbeResponse({ ok: true, status: 200, payload: {
			choices: [{ message: { tool_calls: [{ function: { name: 'capability_probe' } }] } }],
		} })).toBe('supported');
		expect(classifyRequiredToolProbeResponse({ ok: true, status: 200, payload: { choices: [{ message: { content: 'ignored' } }] } }))
			.toBe('weak_success');
		expect(classifyRequiredToolProbeResponse({ ok: false, status: 400, payload: {} })).toBe('unsupported');
		for (const status of [0, 401, 402, 408, 409, 429, 500, 503]) {
			expect(classifyRequiredToolProbeResponse({ ok: false, status, payload: {} })).toBe('unknown');
		}
		const weak = { ok: true, status: 200, payload: { choices: [{ message: { content: 'ignored' } }] } };
		expect(classifyRequiredToolProbeAttempts(weak)).toBe('unknown');
		expect(classifyRequiredToolProbeAttempts(weak, weak)).toBe('unsupported');
		expect(classifyRequiredToolProbeAttempts(weak, { ok: false, status: 429, payload: {} })).toBe('unknown');
	});

	it.each([
		{ mandatory: true, provider: false, tool: 'called', prefill: true, expected: true },
		{ mandatory: true, provider: true, tool: 'called', prefill: false, expected: true },
		{ mandatory: true, provider: true, tool: 'ignored', prefill: false, expected: false },
		{ mandatory: true, provider: false, tool: 'rejected', prefill: true, expected: false },
		{ mandatory: false, provider: false, tool: 'rejected', prefill: true, expected: true },
		{ mandatory: undefined, provider: true, tool: null, prefill: false, expected: false },
	])('requires a tool result for mandatory reasoning and records unpinned shapes: %j', async ({ mandatory, provider, tool, prefill, expected }) => {
		const toolMessage = { tool_calls: [{ function: { name: 'capability_probe' } }] };
		const success = (message) => Response.json({ choices: [{ message }] });
		const fetchMock = vi.fn(async (_url, { body }) => {
			const request = JSON.parse(body);
			expect(request).not.toHaveProperty('provider');
			expect(request.reasoning).toEqual({ effort: 'none', exclude: false });
			if (request.tool_choice === 'required') {
				if (tool === 'rejected') return new Response('{}', { status: 400 });
				return success(tool === 'called' ? toolMessage : { content: 'ignored' });
			}
			if (request.messages.at(-1)?.role === 'assistant') return success({ content: 'continue' });
			return mandatory === false ? success({ content: 'ok' }) : new Response('{}', { status: 400 });
		});
		vi.stubGlobal('fetch', fetchMock);
		try {
			const id = provider ? 'vendor/model' : '~vendor/model-latest';
			const result = await probeReasoningOff(
				{ id, reasoning: { mandatory } }, provider ? [{ provider: 'vendor' }] : [],
				'fixture-key', { wait: async () => {} }, 1000,
			);
			expect(result.disabledReasoning).toBe(expected);
			const toolStatus = { called: 'supported', ignored: 'unknown', rejected: 'unsupported' }[tool];
			expect(result.modelReasoningOff).toEqual(!provider && tool ? {
				requiredToolCalls: toolStatus, ...(prefill && { prefill: 'supported' }),
			} : undefined);
			const requests = fetchMock.mock.calls.map(([, { body }]) => JSON.parse(body));
			const withoutProvider = ({ provider: _provider, ...body }) => body;
			const reasoning = { effort: 'none', exclude: false };
			if (tool) expect(requests.find(({ tool_choice }) => tool_choice === 'required'))
				.toEqual(withoutProvider(providerRequiredToolCallRequest(id, reasoning, 'vendor')));
			if (prefill) expect(requests.find(({ messages }) => messages.at(-1)?.role === 'assistant'))
				.toEqual(withoutProvider(providerPrefillRequest(id, reasoning, 'vendor')));
			expect(requests.map(({ tool_choice }) => tool_choice)).toEqual([
				...(mandatory === true ? [] : [undefined]), ...(tool ? ['required'] : []), ...(prefill ? ['auto'] : []),
			]);
		} finally {
			vi.unstubAllGlobals();
		}
	});

	it('projects both model-level reasoning-off shapes without pricing or provider evidence', () => {
		const selected = new Set(['disabledReasoning']);
		for (const mandatory of [false, true]) {
			const requests = mandatory ? 2 : 3;
			expect(projectCapabilityProbe({ id: '~vendor/model-latest', reasoning: { mandatory } }, [], selected))
				.toMatchObject({ providerCatalogEntries: 0, logicalProbes: requests, minimumActualHttpRequests: requests,
					maximumActualHttpRequests: requests * 3, unknownPricedModelProbes: requests });
		}
	});

	it('probes prefill with representative tools, provider pinning, and the active reasoning shape', () => {
		const offControl = providerPrefillControlRequest(
			'deepseek/deepseek-v4-flash-0731',
			{ effort: 'none', exclude: false },
			'deepseek/fp8',
		);
		expect(offControl).toMatchObject({
			tool_choice: 'auto',
			parallel_tool_calls: true,
			provider: { only: ['deepseek/fp8'], allow_fallbacks: false },
			reasoning: { effort: 'none', exclude: false },
		});
		expect(offControl.tools).toHaveLength(1);
		expect(providerPrefillRequest(
			'deepseek/deepseek-v4-flash-0731',
			{ effort: 'low', exclude: false },
			'deepseek/fp8',
		)).toMatchObject({
			reasoning: { effort: 'low', exclude: false },
			provider: { only: ['deepseek/fp8'], allow_fallbacks: false },
			messages: [
				{ role: 'system' },
				{ role: 'user' },
				{ role: 'assistant', content: 'I' },
			],
		});

		const successfulControl = { ok: true, status: 200, payload: {
			choices: [{ message: { tool_calls: [{ function: { name: 'capability_probe' } }] } }],
		} };
		const deepSeekPrefillFailure = { ok: false, status: 400, payload: {} };
		expect(classifyPrefillProbePair(successfulControl, deepSeekPrefillFailure)).toBe('unsupported');
		expect(classifyPrefillProbeResponse(deepSeekPrefillFailure)).toBe('unsupported');
		expect(classifyPrefillProbePair({ ok: false, status: 429, payload: {} }, deepSeekPrefillFailure)).toBe('unknown');
		expect(classifyPrefillProbePair({ ok: true, status: 200, payload: {} }, deepSeekPrefillFailure)).toBe('unknown');
	});

	it('pairs required-tool controls to the selected provider and short-circuits only metadata-prohibited shapes', () => {
		const control = providerRequiredToolControlRequest('model/a', undefined, 'provider/a');
		expect(control).toMatchObject({ provider: { only: ['provider/a'], allow_fallbacks: false } });
		expect(control).not.toHaveProperty('tool_choice');
		expect(providerRequiredToolCallRequest('model/a', undefined, 'provider/a')).toMatchObject({
			provider: { only: ['provider/a'], allow_fallbacks: false },
			tool_choice: 'required',
		});
		const mandatory = { reasoning: { mandatory: true, supported_efforts: ['low'] }, supportedParameters: ['reasoning'] };
		expect(requiredToolProbeShapes(mandatory, false)).toMatchObject([
			{ key: 'providerDefault', notApplicable: false },
			{ key: 'reasoningOff', notApplicable: true },
			{ key: 'reasoningOn', notApplicable: false, effort: 'low' },
		]);
		expect(requiredToolProbeShapes(mandatory, true)[1]).toMatchObject({ key: 'reasoningOff', notApplicable: false });
		expect(requiredToolProbeShapes({
			reasoning: { supported_efforts: ['high', 'low'] },
			supportedParameters: ['reasoning'],
		}, false)[2]).toMatchObject({ key: 'reasoningOn', notApplicable: false, effort: 'low' });
		expect(requiredToolProbeShapes({ reasoning: null, supportedParameters: [] }, false)[2])
			.toMatchObject({ key: 'reasoningOn', notApplicable: true });
	});

	it('rejects unknown CLI options, malformed generated input, and suspicious catalog shrinkage', async () => {
		expect(() => parseArgs(['--capabilty', 'required-tool-calls'])).toThrow('Unknown option');
		const directory = await fs.mkdtemp(path.join(os.tmpdir(), 'bickr-capabilities-'));
		const malformed = path.join(directory, 'generated.ts');
		await fs.writeFile(malformed, 'export const wrong = [];\n');
		await expect(readExistingEntries(malformed)).rejects.toThrow('malformed');
		const malformedShape = path.join(directory, 'malformed-shape.ts');
		await fs.writeFile(malformedShape, 'export const generatedOpenRouterModelCapabilityEntries = [["model",{"requiredToolCalls":{"version":1}}]];\n');
		await expect(readExistingEntries(malformedShape)).rejects.toThrow('malformed');
		const fingerprints = { catalogFingerprint: 'catalog', modelIdsFingerprint: 'ids' };
		const schemaTwoCheckpoint = path.join(directory, 'checkpoint-v2.json');
		await fs.writeFile(schemaTwoCheckpoint, JSON.stringify({ schemaVersion: 2, catalogFingerprint: 'catalog' }));
		await expect(readCheckpoint(schemaTwoCheckpoint, fingerprints)).rejects.toThrow('current schema/catalog');
		const schemaThreeCheckpoint = path.join(directory, 'checkpoint-v3.json');
		await fs.writeFile(schemaThreeCheckpoint, JSON.stringify({ schemaVersion: 3, catalogFingerprint: 'catalog' }));
		await expect(readCheckpoint(schemaThreeCheckpoint, fingerprints)).rejects.toThrow('current schema/catalog');
		const schemaFourCheckpoint = path.join(directory, 'checkpoint-v4.json');
		await fs.writeFile(schemaFourCheckpoint, JSON.stringify({ schemaVersion: 4, catalogFingerprint: 'catalog' }));
		await expect(readCheckpoint(schemaFourCheckpoint, fingerprints)).rejects.toThrow('current schema/catalog');
		const legacyBoolean = path.join(directory, 'legacy-boolean.ts');
		await fs.writeFile(legacyBoolean, `export const generatedOpenRouterModelCapabilityEntries = [\n${JSON.stringify([
			'model', { ...baseCapabilities, prefill: true, requiredToolCalls: true },
		])}\n];\n`);
		const upgradedLegacy = (await readExistingEntries(legacyBoolean)).get('model');
		expect(upgradedLegacy.requiredToolCalls).toEqual(
			legacyRequiredToolCapabilities(true, 'legacy_boolean'),
		);
		expect(upgradedLegacy.prefill).toEqual(legacyPrefillCapabilities(true, 'legacy_boolean'));
		expect(() => validateCapabilityEntries([['model', {
			...baseCapabilities,
			requiredToolCalls: {
				kind: 'provider_matrix',
				version: 1,
				providers: [],
				fallback: { supported: true, source: 'legacy_boolean' },
			},
		}]], 'test')).toThrow('required-tool schema version');
		expect(() => validateCapabilityEntries([['model', { ...baseCapabilities, requiredToolCalls: true }]], 'generated output'))
			.toThrow('requiredToolCalls');
		expect(() => validateCapabilityEntries([['model', { ...baseCapabilities, prefill: true }]], 'generated output'))
			.toThrow('prefill');
		const generated = generatedTableText([['model', {
			...baseCapabilities,
			requiredToolCalls: legacyRequiredToolCapabilities(true, 'legacy_boolean'),
		}]]);
		expect(generated).not.toMatch(/prefill: boolean|requiredToolCalls: boolean|version: 1/);
		const existing = new Map(Array.from({ length: 20 }, (_, index) => [`old/${index}`, baseCapabilities]));
		expect(() => assertCatalogRemovalIsSafe(existing, [], false)).toThrow('suspicious catalog shrinkage');
		expect(() => assertCatalogRemovalIsSafe(existing, [], true)).not.toThrow();
		await fs.rm(directory, { recursive: true, force: true });
	});

	it('validates and emits model-level evidence apart from the provider fallbacks', () => {
		const modelReasoningOff = { requiredToolCalls: 'supported', prefill: 'unknown' };
		const rows = [['~vendor/model-latest', { ...baseCapabilities, modelReasoningOff }]];
		expect(generatedTableText(rows)).toContain('"modelReasoningOff":{"prefill":"unknown","requiredToolCalls":"supported"}');
		for (const invalid of [{ prefill: 'supported' }, { requiredToolCalls: 'not_applicable' },
			{ requiredToolCalls: 'supported', prefill: true }, { requiredToolCalls: 'unsupported', provider: 'vendor' }]) {
			expect(() => validateCapabilityEntries([['model', { ...baseCapabilities, modelReasoningOff: invalid }]]))
				.toThrow('modelReasoningOff');
		}
	});

	it('resumes bounded model and provider-shape passes without spending twice', () => {
		const filter = new Set(['requiredToolCalls']);
		const key = capabilityProbePassKey('full', false, filter);
		expect(key).toBe(capabilityProbePassKey('full', false, new Set(['requiredToolCalls'])));
		expect(key).not.toBe(capabilityProbePassKey('new', true, filter));
		expect(remainingProbeBatch(['a', 'b', 'c', 'd'], new Set(['a', 'c']), 1)).toEqual(['b']);
		expect(remainingProbeBatch(['a', 'b', 'c'], new Set(['a']), Number.POSITIVE_INFINITY)).toEqual(['b', 'c']);
		const observation = { status: 'supported', source: 'probe' };
		const saved = { providers: ['decart/fp4', 'deepseek/fp8'], observations: new Map([['decart/fp4\nproviderDefault', observation]]) };
		const shapes = requiredToolProbeShapes({}, false);
		expect(resumableProviderProgress(saved.providers, saved, shapes)).toEqual(saved);
		expect(resumableProviderProgress(['decart/fp4'], saved, shapes)).toEqual({
			providers: ['decart/fp4'],
			observations: new Map(),
		});
	});

	it('distinguishes known, unknown, and unsupported effort observations', () => {
		expect(compactionReasoningCapabilitiesFromModelMetadata({
			reasoning: { supported_efforts: ['medium', 'minimal', 'medium'], default_effort: 'medium' },
			supportedParameters: ['reasoning'],
		})).toEqual({
			support: { kind: 'known', efforts: ['medium', 'minimal'] },
			modelDefault: { kind: 'explicit_effort', effort: 'medium' },
		});
		expect(compactionReasoningCapabilitiesFromModelMetadata({
			reasoning: { mandatory: false },
			supportedParameters: ['reasoning'],
		})).toEqual({
			support: { kind: 'unknown' },
			modelDefault: { kind: 'provider_default', relativeOrder: 'unknown' },
		});
		expect(compactionReasoningCapabilitiesFromModelMetadata({
			reasoning: null,
			supportedParameters: [],
		})).toEqual({
			support: { kind: 'unsupported' },
			modelDefault: { kind: 'absent' },
		});
		expect(compactionReasoningCapabilitiesFromModelMetadata({})).toEqual({
			support: { kind: 'unknown' },
			modelDefault: { kind: 'absent' },
		});
	});

	it('treats a null supported-efforts set as all gateway-supported phase efforts', () => {
		expect(compactionReasoningCapabilitiesFromModelMetadata({
			reasoning: { supported_efforts: null, default_effort: 'max' },
			supportedParameters: ['reasoning'],
		})).toEqual({
			support: { kind: 'known', efforts: ['high', 'low', 'medium', 'minimal', 'xhigh'] },
			modelDefault: { kind: 'provider_default', relativeOrder: 'above_xhigh' },
		});
	});

	it('keeps unmodelled effort observations distinct from explicit unsupported metadata', () => {
		expect(compactionReasoningCapabilitiesFromModelMetadata({
			reasoning: { supported_efforts: ['max'], default_effort: 'max' },
			supportedParameters: ['reasoning'],
		})).toEqual({
			support: { kind: 'partially_known', efforts: [] },
			modelDefault: { kind: 'provider_default', relativeOrder: 'above_xhigh' },
		});
		expect(compactionReasoningCapabilitiesFromModelMetadata({
			reasoning: { supported_efforts: ['max', 'high'], default_effort: 'max' },
			supportedParameters: ['reasoning'],
		})).toEqual({
			support: { kind: 'partially_known', efforts: ['high'] },
			modelDefault: { kind: 'provider_default', relativeOrder: 'above_xhigh' },
		});
		expect(compactionReasoningCapabilitiesFromModelMetadata({
			reasoning: { supported_efforts: [] },
			supportedParameters: ['reasoning'],
		})).toEqual({
			support: { kind: 'unsupported' },
			modelDefault: { kind: 'provider_default', relativeOrder: 'unknown' },
		});
		expect(compactionReasoningCapabilitiesFromModelMetadata({
			reasoning: { supported_efforts: [null] },
			supportedParameters: ['reasoning'],
		})).toEqual({
			support: { kind: 'unknown' },
			modelDefault: { kind: 'provider_default', relativeOrder: 'unknown' },
		});
	});

	it('preserves provider-default ordering evidence without guessing', () => {
		expect(compactionReasoningCapabilitiesFromModelMetadata({
			reasoning: { default_enabled: true, default_effort: 'none' },
			supportedParameters: ['reasoning'],
		})).toMatchObject({
			modelDefault: { kind: 'provider_default', relativeOrder: 'below_minimal' },
		});
		expect(compactionReasoningCapabilitiesFromModelMetadata({
			reasoning: { default_enabled: false },
			supportedParameters: ['reasoning'],
		})).toMatchObject({
			modelDefault: { kind: 'provider_default', relativeOrder: 'below_minimal' },
		});
		expect(compactionReasoningCapabilitiesFromModelMetadata({
			reasoning: { default_enabled: false, default_effort: 'medium' },
			supportedParameters: ['reasoning'],
		})).toMatchObject({
			modelDefault: { kind: 'provider_default', relativeOrder: 'below_minimal' },
		});
		expect(compactionReasoningCapabilitiesFromModelMetadata({
			reasoning: { default_enabled: false, default_effort: 'max' },
			supportedParameters: ['reasoning'],
		})).toMatchObject({
			modelDefault: { kind: 'provider_default', relativeOrder: 'below_minimal' },
		});
	});

	it('distinguishes an absent or malformed support observation from an explicit empty list', () => {
		expect(compactionReasoningCapabilitiesFromModelMetadata({ reasoning: null })).toEqual({
			support: { kind: 'unknown' },
			modelDefault: { kind: 'absent' },
		});
		expect(compactionReasoningCapabilitiesFromModelMetadata({
			reasoning: null,
			supportedParameters: 'reasoning',
		})).toEqual({
			support: { kind: 'unknown' },
			modelDefault: { kind: 'absent' },
		});
		expect(compactionReasoningCapabilitiesFromModelMetadata({
			reasoning: null,
			supportedParameters: [],
		})).toEqual({
			support: { kind: 'unsupported' },
			modelDefault: { kind: 'absent' },
		});
	});

	it('removes models no longer returned by the listing workflow', () => {
		const entries = new Map([
			['current/model', baseCapabilities],
			['removed/model', baseCapabilities],
		]);

		expect(entriesForCurrentModels(entries, new Set(['current/model']))).toEqual([
			['current/model', baseCapabilities],
		]);
	});

	it('renders generated output deterministically regardless of input order', () => {
		const entries = [
			['z/model', baseCapabilities],
			['a/model', { ...baseCapabilities, contextLength: 64_000 }],
			['z_/model', { contextLength: 1, ...baseCapabilities }],
		];

		expect(generatedTableText([...entries])).toBe(generatedTableText([...entries].reverse()));
		expect(generatedTableText([...entries])).toContain('["a/model"');
		expect(generatedTableText([...entries]).indexOf('["z/model"'))
			.toBeLessThan(generatedTableText([...entries]).indexOf('["z_/model"'));
		expect(generatedTableText([['model', {
			structuredOutputs: true,
			requiredToolCalls: legacyRequiredToolCapabilities(true, 'legacy_boolean'),
			prefill: legacyPrefillCapabilities(true, 'legacy_boolean'),
			disabledReasoning: true,
			contextLength: 1,
			compactionReasoning: baseCapabilities.compactionReasoning,
			cacheControl: false,
		}]]))
			.toContain('{"cacheControl":false,"compactionReasoning":');
	});
});

describe('reasoning-off registry refresh', () => {
	const provider = 'vendor/fast';
	const supported = { status: 'supported', source: 'probe' };
	const inapplicable = { status: 'not_applicable', source: 'probe' };
	const providerRows = (off) => [{
		provider,
		providerDefault: supported,
		reasoningOff: off,
		reasoningOn: { ...supported, effort: 'low' },
	}];
	const toolCall = { tool_calls: [{ function: { name: 'capability_probe' } }] };
	const usable = { content: 'Continue.' };
	const completion = (message) => Response.json({ choices: [{ message }] });
	const modelMetadata = ({ id, mandatory }) => ({
		id,
		architecture: { output_modalities: ['text'] },
		context_length: 128_000,
		reasoning: { mandatory, supported_efforts: ['low'] },
		supportedParameters: ['reasoning'],
	});

	async function fixture(models, initial, respond, test) {
		const directory = await fs.mkdtemp(path.join(os.tmpdir(), 'bickr-reasoning-off-'));
		const input = path.join(directory, 'initial.ts');
		const requests = [];
		const endpointRequests = [];
		vi.stubEnv('OPENROUTER_API_KEY', 'fixture-key');
		vi.spyOn(console, 'log').mockImplementation(() => {});
		vi.stubGlobal('fetch', async (url, options) => {
			if (url.endsWith('/chat/completions')) {
				const request = JSON.parse(options.body);
				requests.push(request);
				return respond(request);
			}
			if (url.endsWith('/models')) return Response.json({ data: models.map((model) => ({
				...modelMetadata(model), supported_parameters: ['reasoning'],
			})) });
			const id = new URL(url).pathname.split('/').slice(4, -1).map(decodeURIComponent).join('/');
			const model = models.find((model) => model.id === id);
			if (!model) throw new Error(`Unexpected catalog request for ${id}`);
			endpointRequests.push(id);
			if (model.endpointStatus) return new Response('{}', { status: model.endpointStatus });
			const tags = model.empty ? [] : model.providers ?? [provider];
			return Response.json({ data: { endpoints: tags.map((tag) => ({ tag, status: 0 })) } });
		});
		try {
			await fs.writeFile(input, generatedTableText(initial));
			const run = async (name, args, seed = input) => {
				const output = path.join(directory, `${name}.ts`);
				await main([
					'--delay-ms', '0', '--checkpoint', path.join(directory, `${name}.json`),
					'--input', seed, '--output', output, ...args,
				]);
				return { output, rows: await readExistingEntries(output) };
			};
			await test({ run, requests, endpointRequests, directory });
		} finally {
			vi.unstubAllEnvs();
			vi.unstubAllGlobals();
			vi.restoreAllMocks();
			await fs.rm(directory, { recursive: true, force: true });
		}
	}

	it('backfills all rows selected from mandatory reasoning and the endpoint catalog', async () => {
		const models = [
			{ id: 'vendor/optional' },
			{ id: 'vendor/mandatory', mandatory: true },
			{ id: 'vendor/bulk:batch', mandatory: true },
			{ id: 'vendor/zero-endpoints', empty: true },
			{ id: 'openrouter/free', mandatory: true, empty: true },
		];
		const initial = models.map(({ id }) => [id, {
			...baseCapabilities,
			prefill: { ...baseCapabilities.prefill, providers: providerRows(supported) },
			requiredToolCalls: { ...baseCapabilities.requiredToolCalls, providers: providerRows(supported) },
			...(id === 'vendor/mandatory' && { modelReasoningOff: { requiredToolCalls: 'unsupported' } }),
			...(id.endsWith(':batch') && { modelReasoningOff: { requiredToolCalls: 'unknown' } }),
		}]);
		// The saved matrices are populated even for zero-endpoints. Backfill must
		// use the catalog rather than infer endpoint coverage from those matrices.
		await fixture(models, initial, (request) =>
			request.tool_choice === 'required' ? completion(toolCall) : completion(usable),
		async ({ run, requests, endpointRequests }) => {
			const { rows } = await run('backfill', ['--mode', 'new', '--backfill-reasoning-off']);
			expect(endpointRequests).toEqual(models.map(({ id }) => id).filter((id) => id !== 'openrouter/free').sort());
			expect(requests.map(({ model, tool_choice }) => [model, tool_choice])).toEqual([
				['vendor/mandatory', 'required'], ['vendor/zero-endpoints', 'required'], ['vendor/zero-endpoints', 'auto'],
			]);
			expect(rows.get('vendor/mandatory').disabledReasoning).toBe(true);
			expect(rows.get('vendor/mandatory').disabledReasoningProbe).toBe('required_tool_call');
			expect(rows.get('vendor/mandatory')).not.toHaveProperty('modelReasoningOff');
			expect(rows.get('vendor/zero-endpoints').modelReasoningOff)
				.toEqual({ requiredToolCalls: 'supported', prefill: 'supported' });
			const batchRows = [{
				provider,
				providerDefault: { status: 'unknown', source: 'probe' },
				reasoningOff: inapplicable,
				reasoningOn: { status: 'unknown', source: 'probe', effort: 'low' },
			}];
			expect(rows.get('vendor/bulk:batch')).toMatchObject({
				disabledReasoning: false,
				prefill: { providers: batchRows },
				requiredToolCalls: { providers: batchRows },
			});
			expect(rows.get('vendor/bulk:batch')).not.toHaveProperty('modelReasoningOff');
			expect(rows.get('vendor/bulk:batch')).not.toHaveProperty('disabledReasoningProbe');
			expect(rows.get('vendor/zero-endpoints').prefill.providers).toEqual([]);
			expect(rows.get('vendor/zero-endpoints').requiredToolCalls.providers).toEqual([]);
			expect(rows.get('vendor/optional')).toEqual(new Map(initial).get('vendor/optional'));
			expect(rows.get('openrouter/free')).toMatchObject({
				disabledReasoning: false, prefill: { providers: [], fallback: { supported: false, source: 'conservative_policy' } },
			});
			expect(rows.get('vendor/mandatory').compactionReasoning).toEqual(baseCapabilities.compactionReasoning);

			const catalogs = new Map(models.map(({ id, empty }) => [id, empty ? [] : [{ provider }]]));
			expect(() => assertCatalogEvidence(
				[['vendor/mandatory', {
					...rows.get('vendor/mandatory'), modelReasoningOff: { requiredToolCalls: 'unknown' },
				}]],
				new Map(models.map(({ id, mandatory }) => [id, { id, reasoning: { mandatory } }])),
				catalogs,
			)).toThrow('model observations require an empty endpoint list');
		});
	});

	it.each([
		['disabled-reasoning', ['required', 'auto'], { requiredToolCalls: 'supported', prefill: 'supported' }],
		['required-tool-calls', ['required'], { requiredToolCalls: 'supported', prefill: 'unknown' }],
		['prefill', ['auto'], { requiredToolCalls: 'unknown', prefill: 'supported' }],
	])('retries inconclusive combined calls after a successful plain probe with --capability %s', async (capability, retryShapes, expected) => {
		const id = 'vendor/router';
		let ready = false;
		await fixture([{ id, empty: true }], [[id, baseCapabilities]], (request) => {
			if (request.tool_choice === undefined) return completion(usable);
			if (!ready) return Response.json({ choices: [] });
			return completion(request.tool_choice === 'required' ? toolCall : usable);
		}, async ({ run, requests }) => {
			const first = await run('initial', ['--mode', 'full', '--capability', 'disabled-reasoning']);
			expect(first.rows.get(id)).toMatchObject({
				disabledReasoning: true, modelReasoningOff: { requiredToolCalls: 'unknown', prefill: 'unknown' },
			});
			expect(requests.splice(0).map(({ tool_choice }) => tool_choice)).toEqual([undefined, 'required', 'auto']);
			ready = true;
			const { rows } = await run('retry', ['--mode', 'new', '--only-affected', '--capability', capability], first.output);
			expect(rows.get(id)).toMatchObject({ disabledReasoning: true, modelReasoningOff: expected });
			expect(requests.map(({ tool_choice }) => tool_choice)).toEqual(retryShapes);
			expect(requests.every(({ provider }) => provider === undefined)).toBe(true);
		});
	});

	it.each([false, true])('matches fresh, selective and resumed refreshes when reasoning-off acceptance becomes %s', async (accepted) => {
		const id = 'vendor/mandatory';
		const oldOff = accepted ? inapplicable : supported;
		const rows = providerRows(oldOff);
		const initial = [[id, {
			...baseCapabilities,
			disabledReasoning: !accepted,
			prefill: { ...baseCapabilities.prefill, providers: rows },
			requiredToolCalls: { ...baseCapabilities.requiredToolCalls, providers: rows },
		}]];
		await fixture([{ id, mandatory: true }], initial, (request) => {
			if (!accepted && request.reasoning?.effort === 'none') return new Response('{}', { status: 400 });
			return completion(request.tool_choice === 'required' ? toolCall : usable);
		}, async ({ run, requests, directory }) => {
			const capabilities = ['disabled-reasoning', 'prefill', 'required-tool-calls'];
			const full = ['--mode', 'full', ...capabilities.flatMap((capability) => ['--capability', capability])];
			const filter = new Set(['disabledReasoning', 'prefill', 'requiredToolCalls']);
			const passKey = capabilityProbePassKey('full', false, filter);
			const shapeProgress = [[`${passKey}\n${id}`, {
				providers: [provider],
				observations: Object.entries(rows[0]).filter(([key]) => key !== 'provider')
					.map(([key, value]) => [`${provider}\n${key}`, value]),
			}]];
			const incompleteCheckpoint = JSON.stringify({
				schemaVersion: 6,
				...capabilityProbeCatalogFingerprint([modelMetadata({ id, mandatory: true })]),
				entries: [],
				completedPasses: [],
				processedModels: [],
				prefillProgress: shapeProgress,
				requiredToolProgress: shapeProgress,
			});
			for (const name of ['resumed', 'selective']) {
				await fs.writeFile(path.join(directory, `${name}.json`), incompleteCheckpoint);
			}
			const fresh = await run('fresh', full);
			requests.length = 0;
			const selective = await run('selective', ['--mode', 'full', '--capability', 'disabled-reasoning']);
			expect(selective.rows).toEqual(fresh.rows);
			expect(requests.splice(0).filter(({ provider }) => provider)).toHaveLength(accepted ? 4 : 0);
			const saved = JSON.parse(await fs.readFile(path.join(directory, 'selective.json'), 'utf8'));
			for (const progress of [saved.prefillProgress, saved.requiredToolProgress]) {
				expect(progress[0][1].observations.map(([key]) => key)).toEqual([
					`${provider}\nproviderDefault`, `${provider}\nreasoningOn`,
				]);
			}
			const resumed = await run('resumed', full);
			expect(resumed.rows).toEqual(fresh.rows);
			expect(requests.filter(({ provider }) => provider)).toHaveLength(accepted ? 4 : 0);
			expect(resumed.rows.get(id).prefill.providers[0].reasoningOff).toEqual(accepted ? supported : inapplicable);
			expect(resumed.rows.get(id).requiredToolCalls.providers[0].reasoningOff).toEqual(accepted ? supported : inapplicable);
		});
	});

	it.each(['backfill', 'full'])('clears retired provider rows when %s sees an empty endpoint list', async (pass) => {
		const id = 'vendor/router';
		const models = [{ id, empty: true }, { id: 'openrouter/free', empty: true }];
		const initial = [
			[id, {
				...baseCapabilities,
				prefill: { ...baseCapabilities.prefill, providers: providerRows(supported) },
				requiredToolCalls: { ...baseCapabilities.requiredToolCalls, providers: providerRows(supported) },
			}],
		];
		await fixture(models, initial, (request) =>
			request.tool_choice === undefined ? completion(usable) : new Response('{}', { status: 400 }),
		async ({ run, requests }) => {
			const args = pass === 'backfill' ? ['--backfill-reasoning-off']
				: ['--mode', 'full', '--capability', 'disabled-reasoning'];
			const { rows } = await run(pass, args);
			expect(rows.get(id)).toMatchObject({
				disabledReasoning: true,
				prefill: { providers: [] },
				requiredToolCalls: { providers: [] },
				modelReasoningOff: { requiredToolCalls: 'unsupported', prefill: 'unsupported' },
			});
			expect(requests.filter(({ tool_choice }) => tool_choice !== undefined)).toHaveLength(2);
			expect(requests.every((request) => !request.provider)).toBe(true);
		});
	});

	it('fully refreshes newly available providers independently of saved model observations', async () => {
		const id = 'vendor/router';
		await fixture([{ id }], [[id, baseCapabilities]], (request) =>
			request.provider ? new Response('{}', { status: 400 }) : completion(usable),
		async ({ run, requests, directory }) => {
			const saved = path.join(directory, 'model-observations.ts');
			await fs.writeFile(saved, generatedTableText([[id, {
				...baseCapabilities,
				modelReasoningOff: { prefill: 'supported', requiredToolCalls: 'supported' },
			}]]));
			const full = [
				'--mode', 'full', '--capability', 'disabled-reasoning', '--capability', 'prefill',
				'--capability', 'required-tool-calls',
			];
			const withoutOld = await run('without-old', full);
			const expectedRequests = requests.splice(0);
			const withOld = await run('with-old', full, saved);
			expect(requests).toEqual(expectedRequests);
			expect(withOld.rows).toEqual(withoutOld.rows);
			const row = withOld.rows.get(id);
			expect(row).not.toHaveProperty('modelReasoningOff');
			for (const matrix of [row.prefill, row.requiredToolCalls]) {
				expect(matrix.providers).toMatchObject([{ provider, reasoningOff: { status: 'unknown' } }]);
			}
		});
	});

	const staleOffRow = {
		...baseCapabilities,
		disabledReasoningProbe: 'required_tool_call',
		prefill: { ...baseCapabilities.prefill, providers: providerRows(inapplicable) },
		requiredToolCalls: { ...baseCapabilities.requiredToolCalls, providers: providerRows(inapplicable) },
		modelReasoningOff: { requiredToolCalls: 'supported' },
	};
	const acceptedShape = (request) => completion(request.tool_choice === 'required' ? toolCall : usable);

	it('repairs stale applicability in a saved table even when the old model observation was successful', async () => {
		const id = 'vendor/mandatory';
		await fixture([{ id, mandatory: true }, { id: 'openrouter/free', empty: true }], [[id, staleOffRow]], acceptedShape,
			async ({ run, requests }) => {
				const { rows } = await run('backfill', ['--backfill-reasoning-off']);
				expect(requests).toHaveLength(4);
				expect(requests.every((request) => request.provider?.only[0] === provider)).toBe(true);
				expect(rows.get(id)).toMatchObject({
					disabledReasoning: true,
					prefill: { providers: providerRows(supported) },
					requiredToolCalls: { providers: providerRows(supported) },
				});
				expect(rows.get(id)).not.toHaveProperty('modelReasoningOff');
			});
	});

	it.each(['full', 'new'])('ignores completion records from the old %s pass', async (mode) => {
		const id = 'vendor/mandatory';
		const onlyAffected = mode === 'new';
		const oldKey = createHash('sha256').update(JSON.stringify({
			capabilities: ['disabledReasoning'], mode, models: [], onlyAffected,
		})).digest('hex');
		const currentKey = capabilityProbePassKey(mode, onlyAffected, new Set(['disabledReasoning']));
		expect(currentKey).not.toBe(oldKey);
		await fixture([{ id, mandatory: true }], [[id, baseCapabilities]], acceptedShape,
			async ({ run, requests, directory }) => {
				const checkpoint = path.join(directory, 'resume.json');
				await fs.writeFile(checkpoint, JSON.stringify({
					schemaVersion: 5,
					catalogFingerprint: createHash('sha256').update(id).digest('hex'),
					entries: [[id, staleOffRow]],
					completedPasses: [[oldKey, [id]]],
					processedModels: [id],
					prefillProgress: [],
					requiredToolProgress: [],
				}));
				const args = ['--mode', mode, '--capability', 'disabled-reasoning'];
				if (onlyAffected) args.push('--only-affected');
				const { rows } = await run('resume', args);
				expect(requests.filter((request) => request.provider)).toHaveLength(4);
				expect(rows.get(id).prefill.providers).toEqual(providerRows(supported));
				expect(rows.get(id).requiredToolCalls.providers).toEqual(providerRows(supported));
				expect(JSON.parse(await fs.readFile(checkpoint, 'utf8')).completedPasses).toContainEqual([currentKey, [id]]);
			});
	});

	it('rejects a refresh whose output still contains evidence that contradicts the catalog', async () => {
		const models = [
			{ id: 'vendor/selected' },
			{ id: 'vendor/retired-provider', empty: true },
			{ id: 'vendor/mandatory', mandatory: true },
		];
		const initial = models.map(({ id }) => [id, {
			...staleOffRow,
			...(id !== 'vendor/mandatory' && { disabledReasoningProbe: 'plain' }),
			...(id === 'vendor/retired-provider' && { modelReasoningOff: undefined }),
		}]);
		await fixture(models, initial, acceptedShape, async ({ run, directory }) => {
			await expect(run('selective', [
				'--mode', 'full', '--model', 'vendor/selected', '--capability', 'context-length',
			])).rejects.toThrow(/vendor\/mandatory: .*applicability.*\n.*vendor\/retired-provider: .*endpoint list.*requires both model observations/);
			await expect(fs.stat(path.join(directory, 'selective.ts'))).rejects.toMatchObject({ code: 'ENOENT' });
		});
	});

	it.each([false, true])('keeps newly listed models outside an only-affected pass (dry run %s)', async (dryRun) => {
		const models = [{ id: 'openrouter/free', empty: true }, { id: 'vendor/new-model' }];
		await fixture(models, [['openrouter/free', baseCapabilities]], acceptedShape,
			async ({ run, requests, endpointRequests, directory }) => {
				const artifactPath = path.join(directory, 'artifact.json');
				const args = ['--mode', 'new', '--only-affected', '--artifact', artifactPath];
				if (dryRun) args.push('--dry-run');
				const { rows } = await run('only-affected', args);
				const artifact = JSON.parse(await fs.readFile(artifactPath, 'utf8'));
				expect(requests).toEqual([]);
				expect(endpointRequests).toEqual([]);
				expect(artifact.capabilityProbeProjection.models).toBe(0);
				expect([...rows.keys()]).toEqual(dryRun ? [] : ['openrouter/free']);
			});
	});

	it.each(['backfill', 'only-affected'])('rechecks legacy acceptance without a recorded method in %s mode', async (pass) => {
		const id = 'openai/gpt-5.1-codex-mini';
		const azure = providerRows(supported).map((row) => ({ ...row, provider: 'azure' }));
		const initial = [[id, {
			...baseCapabilities,
			disabledReasoningProbe: undefined,
			prefill: { ...baseCapabilities.prefill, providers: azure },
			requiredToolCalls: { ...baseCapabilities.requiredToolCalls, providers: azure },
		}]];
		const catalog = [{ id, mandatory: true, providers: ['azure'] }, { id: 'openrouter/free', empty: true }];
		await fixture(catalog, initial, () => new Response('{}', { status: 400 }), async ({ run, requests }) => {
			const args = pass === 'backfill' ? ['--backfill-reasoning-off']
				: ['--only-affected', '--capability', 'disabled-reasoning'];
			const { rows } = await run(pass, args);
			expect(requests).toEqual([expect.objectContaining({ model: id, tool_choice: 'required' })]);
			expect(requests[0]).not.toHaveProperty('provider');
			expect(rows.get(id)).toMatchObject({
				disabledReasoning: false,
				disabledReasoningProbe: 'required_tool_call',
				prefill: { providers: [{ reasoningOff: inapplicable }] },
				requiredToolCalls: { providers: [{ reasoningOff: inapplicable }] },
			});
		});
	});

	it.each(['backfill', 'resume'])('invalidates plain acceptance after reasoning becomes mandatory during %s', async (pass) => {
		const model = { id: 'vendor/transition', mandatory: false };
		const initial = [[model.id, {
			...baseCapabilities,
			prefill: { ...baseCapabilities.prefill, providers: providerRows(supported) },
			requiredToolCalls: { ...baseCapabilities.requiredToolCalls, providers: providerRows(supported) },
		}]];
		await fixture([model, { id: 'openrouter/free', empty: true }], initial, (request) =>
			request.tool_choice === 'required' ? new Response('{}', { status: 400 }) : completion(usable),
		async ({ run, requests, directory }) => {
			const full = ['--mode', 'full', '--capability', 'disabled-reasoning'];
			const first = await run('original', full);
			expect(requests.splice(0)).toEqual([expect.objectContaining({ model: model.id })]);
			expect(first.rows.get(model.id)).toMatchObject({ disabledReasoning: true, disabledReasoningProbe: 'plain' });
			const checkpoint = path.join(directory, 'original.json');
			const before = JSON.parse(await fs.readFile(checkpoint, 'utf8'));
			model.mandatory = true;
			const next = pass === 'backfill'
				? await run('backfill', ['--backfill-reasoning-off'], first.output)
				: await run('original', full);
			expect(requests).toEqual([expect.objectContaining({ model: model.id, tool_choice: 'required' })]);
			expect(requests[0]).not.toHaveProperty('provider');
			expect(next.rows.get(model.id)).toMatchObject({
				disabledReasoning: false,
				disabledReasoningProbe: 'required_tool_call',
				prefill: { providers: providerRows(inapplicable) },
				requiredToolCalls: { providers: providerRows(inapplicable) },
			});
			if (pass === 'resume') {
				const after = JSON.parse(await fs.readFile(checkpoint, 'utf8'));
				expect(after.modelIdsFingerprint).toBe(before.modelIdsFingerprint);
				expect(after.catalogFingerprint).not.toBe(before.catalogFingerprint);
				expect(after.processedProbeCount).toBe(2);
			}
		});
	});

	it('includes the effort metadata that selects provider shapes in the checkpoint fingerprint', () => {
		const model = modelMetadata({ id: 'vendor/effort', mandatory: false });
		const low = capabilityProbeCatalogFingerprint([model]);
		const high = capabilityProbeCatalogFingerprint([{
			...model, reasoning: { ...model.reasoning, supported_efforts: ['high'] },
		}]);
		expect(high.modelIdsFingerprint).toBe(low.modelIdsFingerprint);
		expect(high.catalogFingerprint).not.toBe(low.catalogFingerprint);
	});

	it.each([
		['new then backfill', ['--mode', 'new'], ['--backfill-reasoning-off']],
		['backfill then new', ['--backfill-reasoning-off'], ['--mode', 'new']],
		['only-affected metadata then backfill', ['--only-affected', '--capability', 'context-length'], ['--backfill-reasoning-off']],
		['targeted full metadata then backfill', ['--mode', 'full', '--model', 'vendor/router', '--capability', 'context-length'], ['--backfill-reasoning-off']],
	])('measures new providers in %s order without replacing saved cells', async (_, first, second) => {
		const model = { id: 'vendor/router', providers: [provider, 'vendor/new'] };
		const initial = [[model.id, {
			...baseCapabilities,
			prefill: { ...baseCapabilities.prefill, providers: providerRows(supported) },
			requiredToolCalls: { ...baseCapabilities.requiredToolCalls, providers: providerRows(supported) },
		}]];
		await fixture([model, { id: 'openrouter/free', empty: true }], initial, acceptedShape, async ({ run, requests }) => {
			const measuredPass = await run('first', first);
			const measurements = requests.splice(0);
			expect(measurements).toHaveLength(12);
			expect(measurements.every((request) => request.provider?.only[0] === 'vendor/new')).toBe(true);
			const measured = { ...providerRows(supported)[0], provider: 'vendor/new' };
			expect(measuredPass.rows.get(model.id).prefill.providers).toEqual([...providerRows(supported), measured]);
			expect(measuredPass.rows.get(model.id).requiredToolCalls.providers).toEqual([...providerRows(supported), measured]);
			const followup = await run('second', second, measuredPass.output);
			expect(requests).toEqual([]);
			expect(await fs.readFile(followup.output)).toEqual(await fs.readFile(measuredPass.output));
		});
	});

	it.each([
		['required-tool-calls', 'full', false, true],
		['required-tool-calls', 'full', false, false],
		['required-tool-calls', 'new', true, true],
		['required-tool-calls', 'full', true, false],
		['prefill', 'full', false, true],
		['prefill', 'full', false, false],
		['prefill', 'new', true, true],
		['prefill', 'full', true, false],
	])('refreshes mandatory acceptance before %s (%s, affected-only %s, now accepted %s)',
		async (capability, mode, onlyAffected, accepted) => {
			const id = 'vendor/mandatory';
			const savedOff = accepted ? inapplicable : supported;
			const seed = {
				...baseCapabilities,
				disabledReasoning: !accepted,
				disabledReasoningProbe: 'required_tool_call',
				prefill: { ...baseCapabilities.prefill, providers: providerRows(savedOff) },
				requiredToolCalls: { ...baseCapabilities.requiredToolCalls, providers: providerRows(savedOff) },
			};
			const retriesUnknownCell = onlyAffected && !accepted;
			if (retriesUnknownCell) {
				const selected = capability === 'prefill' ? seed.prefill : seed.requiredToolCalls;
				selected.providers[0].reasoningOff = { status: 'unknown', source: 'probe' };
			}
			await fixture([{ id, mandatory: true }], [[id, seed]], (request) =>
				!accepted && request.reasoning?.effort === 'none'
					? new Response('{}', { status: 400 })
					: acceptedShape(request),
			async ({ run, requests }) => {
				const args = ['--mode', mode, '--capability', capability];
				if (onlyAffected) args.push('--only-affected');
				const { rows } = await run('refresh', args);
				expect(requests[0]).toMatchObject({ reasoning: { effort: 'none' }, tool_choice: 'required' });
				expect(requests[0]).not.toHaveProperty('provider');
				expect(requests.filter((request) => !request.provider)).toHaveLength(1);
				expect(requests.filter((request) => request.provider && request.reasoning?.effort === 'none'))
					.toHaveLength(accepted ? 4 : 0);
				expect(requests).toHaveLength(1 + (!onlyAffected || retriesUnknownCell ? 4 : 0) + (accepted ? 4 : 0));
				expect(rows.get(id)).toMatchObject({
					disabledReasoning: accepted,
					disabledReasoningProbe: 'required_tool_call',
					prefill: { providers: providerRows(accepted ? supported : inapplicable) },
					requiredToolCalls: { providers: providerRows(accepted ? supported : inapplicable) },
				});
			});
		});

	it('ignores an older completed tool pass that did not refresh acceptance', async () => {
		const id = 'vendor/mandatory';
		const stale = { ...staleOffRow, disabledReasoning: false, modelReasoningOff: undefined };
		const oldKey = createHash('sha256').update(JSON.stringify({
			capabilities: ['requiredToolCalls'], evidenceVersion: 3, mode: 'full', models: [], onlyAffected: false,
		})).digest('hex');
		await fixture([{ id, mandatory: true }], [[id, stale]], acceptedShape, async ({ run, requests, directory }) => {
			await fs.writeFile(path.join(directory, 'resume.json'), JSON.stringify({
				schemaVersion: 6,
				...capabilityProbeCatalogFingerprint([modelMetadata({ id, mandatory: true })]),
				entries: [],
				completedPasses: [[oldKey, [id]]],
				processedModels: [id],
				prefillProgress: [],
				requiredToolProgress: [],
			}));
			const { rows } = await run('resume', ['--mode', 'full', '--capability', 'required-tool-calls']);
			expect(requests[0]).toMatchObject({ reasoning: { effort: 'none' }, tool_choice: 'required' });
			expect(requests[0]).not.toHaveProperty('provider');
			expect(rows.get(id).disabledReasoning).toBe(true);
		});
	});

	it.each([false, true])('defers later new models until their own batch (dry run %s)', async (dryRun) => {
		const catalog = [{ id: 'openrouter/free', empty: true }, { id: 'vendor/a' }, { id: 'vendor/b', endpointStatus: 404 }];
		await fixture(catalog, [['openrouter/free', baseCapabilities]], acceptedShape,
			async ({ run, requests, endpointRequests }) => {
				const args = ['--mode', 'new', '--batch-size', '1'];
				if (dryRun) args.push('--dry-run');
				const { rows } = await run('batch', args);
				expect(endpointRequests).toEqual(['vendor/a']);
				expect(requests).toHaveLength(dryRun ? 0 : 14);
				expect(requests.every((request) => request.model === 'vendor/a')).toBe(true);
				expect([...rows.keys()]).toEqual(dryRun ? [] : ['openrouter/free', 'vendor/a']);
				if (!dryRun) {
					await expect(run('batch', args)).rejects.toThrow('endpoints for vendor/b returned HTTP 404');
					expect(endpointRequests).toEqual(['vendor/a', 'vendor/a', 'vendor/b']);
				}
			});
	});
});
