import { describe, expect, it, vi } from 'vitest';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { openRouterFreeModel, openRouterModelCapabilities } from '../packages/shared/src/openrouter-model-capabilities.ts';
import {
	assertCatalogRemovalIsSafe,
	assertCatalogEvidence,
	capabilityProbeCatalogCoverage,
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
	planModelProbes,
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
			minimumChatRequests: 9,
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
			minimumActualHttpRequests: 21,
			maximumActualHttpRequests: 144,
			unknownPricedPairs: 9,
			unknownPricedModelProbes: 3,
		});
		expect(projection.knownPricedUpperSubtotalUsd).toBeGreaterThan(0);
		expect(projection.byCapability.prefill).toMatchObject({
			logicalProbes: 9,
			minimumActualHttpRequests: 9,
			maximumActualHttpRequests: 54,
		});
		expect(projection.byCapability.requiredToolCalls).toMatchObject({
			logicalProbes: 9,
			minimumActualHttpRequests: 9,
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

	it('projects model-level reasoning-off shapes without provider evidence', () => {
		const selected = new Set(['disabledReasoning']);
		for (const mandatory of [false, true]) {
			const requests = mandatory ? 3 : 4;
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
		const schemaTwoCheckpoint = path.join(directory, 'checkpoint-v2.json');
		await fs.writeFile(schemaTwoCheckpoint, JSON.stringify({ schemaVersion: 2, catalogFingerprint: 'catalog' }));
		await expect(readCheckpoint(schemaTwoCheckpoint, 'fixture-pass', null)).rejects.toThrow('Use --reset-checkpoint');
		const schemaThreeCheckpoint = path.join(directory, 'checkpoint-v3.json');
		await fs.writeFile(schemaThreeCheckpoint, JSON.stringify({ schemaVersion: 3, catalogFingerprint: 'catalog' }));
		await expect(readCheckpoint(schemaThreeCheckpoint, 'fixture-pass', null)).rejects.toThrow('Use --reset-checkpoint');
		const schemaFourCheckpoint = path.join(directory, 'checkpoint-v4.json');
		await fs.writeFile(schemaFourCheckpoint, JSON.stringify({ schemaVersion: 4, catalogFingerprint: 'catalog' }));
		await expect(readCheckpoint(schemaFourCheckpoint, 'fixture-pass', null)).rejects.toThrow('Use --reset-checkpoint');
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

describe('incremental probe evidence', () => {
	const providerA = 'vendor/a';
	const providerB = 'vendor/b';
	const free = { id: openRouterFreeModel, providers: [] };
	const modelId = 'vendor/provider-add-repro';
	const acceptedTool = { tool_calls: [{ function: { name: 'capability_probe' } }] };
	const completion = (message) => Response.json({ choices: [{ message }] });
	const rejection = () => Response.json({}, { status: 400 });
	const successful = (request) => completion(request.tool_choice === 'required' ? acceptedTool : { content: '{"ok":true}' });
	const pin = (request) => request.provider?.only[0];
	const off = (request) => request.reasoning?.effort === 'none';
	const capabilities = ['prefill', 'requiredToolCalls'];
	const supportedSlots = ['providerDefault', 'reasoningOff', 'reasoningOn'];

	async function fixture(models, respond, test, legacyRows = []) {
		const directory = await fs.mkdtemp(path.join(os.tmpdir(), 'bickr-probe-evidence-'));
		const input = path.join(directory, 'input.ts');
		const requests = [];
		const endpointRequests = [];
		vi.stubEnv('OPENROUTER_API_KEY', 'fixture-key');
		vi.spyOn(console, 'log').mockImplementation(() => {});
		const fetch = vi.fn(async (url, options) => {
			if (url.endsWith('/chat/completions')) {
				const request = JSON.parse(options.body);
				requests.push(request);
				const model = models.find(({ id }) => id === request.model);
				if (!model || request.model.endsWith(':batch')) throw new Error('Unexpected completion request');
				return respond(request, model);
			}
			if (url.endsWith('/models')) return Response.json({
				data: models.map((model) => ({
					id: model.id,
					architecture: { output_modalities: model.outputModalities ?? ['text'] },
					context_length: model.contextLength ?? 128_000,
					reasoning: model.reasoning ?? { mandatory: model.mandatory, supported_efforts: [model.effort ?? 'low'] },
					supported_parameters: model.supportedParameters ?? ['reasoning'],
					expiration_date: model.expirationDate ?? null,
				})),
			});
			const id = new URL(url).pathname.split('/').slice(4, -1).map(decodeURIComponent).join('/');
			const model = models.find((model) => model.id === id);
			if (!model) throw new Error(`Unexpected endpoint request for ${id}`);
			endpointRequests.push(id);
			if (model.endpointStatus) return Response.json({}, { status: model.endpointStatus });
			const endpoints = model.endpoints ?? (model.providers ?? [providerA]).map((tag) => ({
				tag, status: 0, supported_parameters: model.endpointParameters?.[tag],
			}));
			return Response.json({ data: { endpoints } });
		});
		vi.stubGlobal('fetch', fetch);
		try {
			await fs.writeFile(input, generatedTableText(legacyRows));
			const run = async (name, args = [], seed = input, options) => {
				const output = path.join(directory, name + '.ts');
				await main([
					'--delay-ms', '0', '--checkpoint', path.join(directory, name + '.json'),
					'--input', seed, '--output', output, ...args,
				], options);
				return { output, rows: await readExistingEntries(output) };
			};
			await test({ run, requests, endpointRequests, directory, input, fetch });
		} finally {
			vi.unstubAllEnvs();
			vi.unstubAllGlobals();
			vi.restoreAllMocks();
			await fs.rm(directory, { recursive: true, force: true });
		}
	}

	it.each([
		[[], '--keep-unverified-rows requires --model MODEL.'],
		[['--model'], '--keep-unverified-rows requires --model MODEL.'],
		[['--model', modelId, '--capability', 'all'], '--keep-unverified-rows cannot be combined with --capability.'],
		[['--model', modelId, '--only-affected'], '--keep-unverified-rows cannot be combined with --only-affected.'],
		[['--model', modelId, '--backfill-reasoning-off'], '--keep-unverified-rows cannot be combined with --backfill-reasoning-off.'],
	])('rejects incompatible arguments %j', async (args, message) => {
		await fixture([], successful, async ({ run, fetch }) => {
			await expect(run('invalid', ['--keep-unverified-rows', ...args])).rejects.toThrow(message);
			expect(fetch).not.toHaveBeenCalled();
		});
	});

	it('keeps audio models with tools and skips audio or video models without them', async () => {
		const audio = { id: 'openai/audio-with-tools', outputModalities: ['text', 'audio'], supportedParameters: ['reasoning', 'tools'] };
		const withoutTools = [
			{ id: 'google/audio-without-tools', outputModalities: ['text', 'audio'] },
			{ id: 'google/video-without-tools', outputModalities: ['text', 'video'] },
		];
		await fixture([audio, ...withoutTools, free], successful, async ({ run, requests, endpointRequests }) => {
			const { rows } = await run('full', ['--mode', 'full']);
			expect([...rows.keys()]).toEqual([audio.id, free.id].sort());
			expect(endpointRequests).toEqual([audio.id]);
			expect(requests.length).toBeGreaterThan(0);
			expect(requests.every(({ model }) => model === audio.id)).toBe(true);
		});
	});

	it('skips tee and expired models without excluding future or missing metadata', async () => {
		const ordinary = { id: 'vendor/model' };
		const tee = { id: 'vendor/model:tee' };
		const past = { id: 'vendor/past', expirationDate: '2026-12-27' };
		const today = { id: 'vendor/today', expirationDate: '2026-12-28' };
		const future = { id: 'vendor/future', expirationDate: '2026-12-29' };
		const noDate = { id: 'vendor/no-date' };
		const malformed = { id: 'vendor/malformed', expirationDate: 'not-a-date' };
		const missingId = { expirationDate: '2026-12-27' };
		vi.useFakeTimers().setSystemTime(new Date('2026-12-28T12:00:00.000Z'));
		try {
			await fixture([ordinary, tee, past, today, future, noDate, malformed, missingId, free], successful, async ({ run, requests, endpointRequests }) => {
				const { rows } = await run('full', ['--mode', 'full']);
				expect([...rows.keys()]).toEqual([ordinary.id, future.id, noDate.id, malformed.id, free.id].sort());
				expect(endpointRequests).toEqual([ordinary.id, future.id, noDate.id, malformed.id].sort());
				expect(requests.length).toBeGreaterThan(0);
				expect(requests.every(({ model }) => [ordinary.id, future.id, noDate.id, malformed.id].includes(model))).toBe(true);
			});
		} finally {
			vi.useRealTimers();
		}
	});

	it('gives each named model the same requests, row and evidence as a full remeasurement', async () => {
		const first = { id: 'anthropic/claude-refresh-fixture' };
		const second = { id: '~vendor/new-default', providers: [], mandatory: true };
		const models = [first, free];
		let acceptsStructuredOutputs = true;
		await fixture(models, (request) => !acceptsStructuredOutputs && request.response_format
			? rejection() : successful(request), async ({ run, requests }) => {
			const seed = await run('seed', ['--mode', 'full']);
			expect(seed.rows.get(first.id).structuredOutputs).toBe(true);
			acceptsStructuredOutputs = false;
			models.push(second);
			requests.length = 0;

			const full = await run('full', ['--mode', 'full'], seed.output);
			const fullRequests = requests.splice(0);
			expect(fullRequests.some((request) => request.model === first.id && request.response_format)).toBe(true);
			expect(full.rows.get(first.id).structuredOutputs).toBe(false);
			const named = await run('named', ['--keep-unverified-rows', '--model', second.id, '--model', first.id], seed.output);
			expect(requests).toEqual(fullRequests);
			expect(named.rows).toEqual(full.rows);

			const evidenceLines = async (output) => (await fs.readFile(output, 'utf8')).split('\n')
				.filter((line) => line.startsWith('// OpenRouter probe evidence ['));
			const expectedEvidence = await evidenceLines(full.output);
			expect(expectedEvidence).toHaveLength(2);
			expect(await evidenceLines(named.output)).toEqual(expectedEvidence);
		});
	});

	it('rejects an absent target before measuring any of the named models', async () => {
		await fixture([{ id: modelId }, free], successful, async ({ run, requests, endpointRequests, directory }) => {
			await expect(run('absent', ['--keep-unverified-rows', '--model', modelId, '--model', 'vendor/missing']))
				.rejects.toThrow('--keep-unverified-rows cannot measure models missing from the catalog: vendor/missing.');
			expect(requests).toEqual([]);
			expect(endpointRequests).toEqual([]);
			await expect(fs.stat(path.join(directory, 'absent.ts'))).rejects.toMatchObject({ code: 'ENOENT' });
		});
	});

	it('resumes its own checkpoint and rejects it in an ordinary partial run', async () => {
		await fixture([{ id: modelId }, free], successful, async ({ run, requests, fetch }) => {
			const seed = await run('seed', ['--mode', 'full']);
			requests.length = 0;
			const args = ['--keep-unverified-rows', '--model', modelId];
			const first = await run('named', args, seed.output);
			expect(requests.length).toBeGreaterThan(0);
			const completed = await fs.readFile(first.output);
			requests.length = 0;

			const resumed = await run('named', args, first.output);
			expect(requests).toEqual([]);
			expect(await fs.readFile(resumed.output)).toEqual(completed);

			fetch.mockClear();
			await expect(run('named', ['--model', modelId], resumed.output)).rejects.toThrow('Use --reset-checkpoint.');
			expect(fetch).not.toHaveBeenCalled();
		});
	});

	it('carries exact JSON and warns about each unverified row that disagrees with the catalog', async () => {
		const first = { id: 'vendor/new-a' };
		const second = { id: 'vendor/new-b' };
		const carried = { id: 'vendor/old', contextLength: 64_000 };
		const removed = { id: 'vendor/retired' };
		const alias = { id: '~vendor/default', providers: [] };
		const aliasRow = {
			...baseCapabilities,
			compactionReasoning: { support: { kind: 'known', efforts: ['low'] },
				modelDefault: { kind: 'provider_default', relativeOrder: 'unknown' } },
			modelReasoningOff: { requiredToolCalls: 'supported', prefill: 'supported' },
		};
		await fixture([first, second, carried, alias, free], successful, async ({ run, requests, directory, input, fetch }) => {
			const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
			const original = await fs.readFile(input, 'utf8');
			const exactRow = original.split('\n').find((line) => line.startsWith(`\t["${carried.id}"`));
			const formattedRow = exactRow.replace('",{"cacheControl":false,', '", {\n    "cacheControl" : false, ');
			expect(formattedRow).not.toBe(exactRow);
			await fs.writeFile(input, original.replace(exactRow, formattedRow));
			const args = ['--keep-unverified-rows', '--model', first.id];
			const planArtifact = path.join(directory, 'plan-artifact.json');
			const dryRun = await run('plan', [...args, '--dry-run', '--artifact', planArtifact]);
			const plan = JSON.parse(await fs.readFile(planArtifact, 'utf8'));
			expect(plan).toMatchObject({ dryRun: true, requests: 0, capabilityProbeProjection: { models: 1 } });
			expect(requests).toEqual([]);
			await expect(fs.stat(dryRun.output)).rejects.toMatchObject({ code: 'ENOENT' });
			await expect(fs.stat(path.join(directory, 'plan.json'))).rejects.toMatchObject({ code: 'ENOENT' });

			warn.mockClear();
			const artifact = path.join(directory, 'artifact.json');
			const guard = vi.fn(assertCatalogEvidence);
			const measured = await run('measure-a', [...args, '--artifact', artifact],
				input, { assertCatalogEvidence: guard });
			expect(guard).toHaveBeenCalledTimes(1);
			expect(new Map(guard.mock.calls[0][0])).toEqual(new Map([
				[first.id, measured.rows.get(first.id)], [free.id, measured.rows.get(free.id)],
			]));
			expect(requests.length).toBeGreaterThan(0);
			expect(new Set(requests.map(({ model }) => model))).toEqual(new Set([first.id]));
			expect(measured.rows.has(removed.id)).toBe(false);
			expect(measured.rows.get(free.id).disabledReasoning).toBe(false);
			const firstText = await fs.readFile(measured.output, 'utf8');
			expect(firstText).toContain(formattedRow);
			const firstEvidence = firstText.split('\n').filter((line) => line.startsWith('// OpenRouter probe evidence ['));
			expect(firstEvidence.map((line) => JSON.parse(line.slice('// OpenRouter probe evidence '.length))[0])).toEqual([first.id]);
			const { unverifiedRowWarnings } = JSON.parse(await fs.readFile(artifact, 'utf8'));
			expect(unverifiedRowWarnings).toEqual([{
				model: carried.id,
				problems: [
					'requiredToolCalls provider rows differ from the endpoint list',
					'prefill provider rows differ from the endpoint list',
					'contextLength differs from the catalog',
					'compactionReasoning differs from the catalog',
				],
			}]);
			expect(warn.mock.calls).toEqual([[`Carried unverified row ${carried.id}: ${unverifiedRowWarnings[0].problems.join('; ')}`]]);
			expect(plan.unverifiedRowWarnings).toEqual(unverifiedRowWarnings);

			requests.length = 0;
			fetch.mockClear();
			await expect(run('normal', ['--model', second.id], measured.output)).rejects.toThrow(
				/The input registry lacks current request evidence: .*Run --mode full --reset-checkpoint/,
			);
			expect(fetch).not.toHaveBeenCalled();
			guard.mockClear();
			const next = await run('measure-b', ['--keep-unverified-rows', '--model', second.id],
				measured.output, { assertCatalogEvidence: guard });
			expect(guard).toHaveBeenCalledTimes(1);
			expect(new Map(guard.mock.calls[0][0])).toEqual(new Map([
				[first.id, next.rows.get(first.id)], [second.id, next.rows.get(second.id)], [free.id, next.rows.get(free.id)],
			]));
			expect(new Set(requests.map(({ model }) => model))).toEqual(new Set([second.id]));
			const nextText = await fs.readFile(next.output, 'utf8');
			expect(nextText).toContain(formattedRow);
			expect(nextText).toContain(firstEvidence[0]);
			expect(nextText).toContain(`// OpenRouter probe evidence ["${second.id}"`);
			expect(nextText).not.toContain(`// OpenRouter probe evidence ["${carried.id}"`);

			first.providers = [providerB];
			requests.length = 0;
			await expect(run('stale-a', ['--keep-unverified-rows', '--model', second.id], next.output))
				.rejects.toThrow(`Rows need current request evidence: ${first.id}`);
			expect(new Set(requests.map(({ model }) => model))).toEqual(new Set([second.id]));
		}, [[carried.id, baseCapabilities], [alias.id, aliasRow], [removed.id, baseCapabilities]]);
	});

	it.each([
		['normal then backfill', ['--mode', 'new'], ['--backfill-reasoning-off']],
		['backfill then normal', ['--backfill-reasoning-off'], ['--mode', 'new']],
		['affected-only metadata then backfill', ['--only-affected', '--capability', 'context-length'], ['--backfill-reasoning-off']],
		['targeted full metadata then backfill', ['--mode', 'full', '--model', modelId, '--capability', 'context-length'], ['--backfill-reasoning-off']],
	])('measures newly added provider cells in %s order', async (_, first, second) => {
		const model = { id: modelId, providers: [providerA] };
		await fixture([model, free], successful, async ({ run, requests }) => {
			const seed = await run('seed', ['--mode', 'full']);
			model.providers.push(providerB);
			requests.length = 0;
			const after = await run('first', first, seed.output);
			const added = requests.splice(0);
			expect(added.filter((request) => pin(request) === providerB)).toHaveLength(12);
			expect(added.filter((request) => pin(request) === providerA)).toHaveLength(0);
			// The two unpinned observations depend on the provider roster.
			expect(added.filter((request) => !pin(request))).toHaveLength(2);
			for (const capability of capabilities) {
				const row = after.rows.get(modelId)[capability].providers.find(({ provider }) => provider === providerB);
				expect(supportedSlots.map((key) => row[key].status)).toEqual(['supported', 'supported', 'supported']);
			}
			const followup = await run('second', second, after.output);
			expect(requests).toEqual([]);
			expect(await fs.readFile(followup.output)).toEqual(await fs.readFile(after.output));
		});
	});

	it.each([
		['replace', true, ['--mode', 'new', '--capability', 'required-tool-calls']],
		['replace', false, ['--backfill-reasoning-off']],
		['add', true, ['--mode', 'full', '--capability', 'context-length']],
		['add', false, ['--mode', 'new']],
	])('remeasures after provider %s with acceptance now %s', async (transition, accepted, args) => {
		const model = { id: modelId, mandatory: true, providers: [providerA] };
		await fixture([model, free], (request) => !acceptedForCurrentRoster() && off(request) ? rejection() : successful(request),
			async ({ run, requests }) => {
				const seed = await run('seed', ['--mode', 'full']);
				expect(seed.rows.get(modelId).disabledReasoning).toBe(!accepted);
				model.providers = transition === 'replace' ? [providerB] : [providerA, providerB];
				requests.length = 0;
				const next = await run('incremental', args, seed.output);
				expect(requests[0]).toMatchObject({ reasoning: { effort: 'none' }, tool_choice: 'required' });
				expect(requests[0]).not.toHaveProperty('provider');
				expect(requests.filter((request) => pin(request) && off(request))).toHaveLength(
					accepted ? model.providers.length * 4 : 0,
				);
				expect(next.rows.get(modelId).disabledReasoning).toBe(accepted);
				for (const capability of capabilities) {
					for (const row of next.rows.get(modelId)[capability].providers) {
						expect(row.reasoningOff.status).toBe(accepted ? 'supported' : 'not_applicable');
					}
				}
				const fresh = await run('fresh', ['--mode', 'full'], seed.output);
				expect(await fs.readFile(next.output)).toEqual(await fs.readFile(fresh.output));
			});
		function acceptedForCurrentRoster() {
			return model.providers.includes(providerB) ? accepted : !accepted;
		}
	});

	it.each([
		['required-tool-calls', true, false],
		['required-tool-calls', false, false],
		['required-tool-calls', true, true],
		['prefill', true, false],
		['prefill', false, false],
		['prefill', true, true],
	])('refreshes mandatory acceptance before %s (accepts %s, affected-only %s)', async (capability, accepted, onlyAffected) => {
		const model = { id: modelId, mandatory: true };
		let accept = !accepted;
		await fixture([model, free], (request) => !accept && off(request) ? rejection() : successful(request),
			async ({ run, requests }) => {
				const seed = await run('seed', ['--mode', 'full']);
				accept = accepted;
				requests.length = 0;
				const args = ['--capability', capability, ...(onlyAffected ? ['--only-affected'] : ['--mode', 'full'])];
				const { rows } = await run('refresh', args, seed.output);
				expect(requests[0]).toMatchObject({ reasoning: { effort: 'none' }, tool_choice: 'required' });
				expect(requests[0]).not.toHaveProperty('provider');
				expect(requests.filter((request) => !pin(request))).toHaveLength(1);
				expect(requests.filter((request) => pin(request) && off(request))).toHaveLength(accepted ? 4 : 0);
				expect(rows.get(modelId).disabledReasoning).toBe(accepted);
			});
	});

	it('measures high effort under affected-only even when the saved low cell is conclusive', async () => {
		const model = { id: modelId, providers: [providerA], effort: 'low' };
		await fixture([model, free], (request) => pin(request) === providerA && request.reasoning?.effort === 'high' &&
			(request.tool_choice === 'required' || request.messages.at(-1).role === 'assistant') ? rejection() : successful(request),
		async ({ run, requests }) => {
			const seed = await run('seed', ['--mode', 'full']);
			model.effort = 'high';
			model.providers.push(providerB);
			requests.length = 0;
			const args = ['--mode', 'full', '--only-affected', '--capability', 'required-tool-calls'];
			const incremental = await run('affected', args, seed.output);
			for (const capability of capabilities) {
				const matrix = incremental.rows.get(modelId)[capability].providers;
				expect(matrix[0].reasoningOn).toMatchObject({ effort: 'high', status: 'unsupported' });
				expect(matrix[1].reasoningOn).toMatchObject({ effort: 'high', status: 'supported' });
			}
			expect(requests.some((request) => request.reasoning?.effort === 'low')).toBe(false);
			const fresh = await run('fresh', ['--mode', 'full'], seed.output);
			expect(await fs.readFile(incremental.output)).toEqual(await fs.readFile(fresh.output));
		});
	});

	it('publishes request evidence for the acceptance flag and each measured provider cell', async () => {
		const model = { id: modelId, providers: [providerA, providerB], mandatory: true, effort: 'high' };
		await fixture([model, free], successful, async ({ run }) => {
			const { output } = await run('full', ['--mode', 'full']);
			const label = '// OpenRouter probe evidence ';
			const lines = (await fs.readFile(output, 'utf8')).split('\n');
			const record = lines.find((line) => line.startsWith(label + '["' + modelId + '"'));
			const [, observations] = JSON.parse(record.slice(label.length));
			const acceptance = observations.find(({ request }) => request.shape === 'modelRequiredToolCalls');
			expect(acceptance).toMatchObject({
				status: 'supported',
				request: {
					writerVersion: 2, model: modelId,
					catalogModel: { reasoning: { mandatory: true, supported_efforts: ['high'] }, supportedParameters: ['reasoning'] },
					route: { kind: 'unpinned', providers: [providerA, providerB].map((provider) => ({
						provider, endpointDeclarations: [{ status: 0 }],
					})) },
					reasoning: { mode: 'off', effort: 'none' },
				},
			});
			for (const shape of ['providerPrefill', 'providerRequiredToolCalls']) {
				const pinned = observations.filter(({ request }) => request.shape === shape);
				expect(pinned).toHaveLength(6);
				expect(pinned).toContainEqual({
					status: 'supported',
					request: {
						...acceptance.request, shape,
						route: { kind: 'provider', provider: providerA, endpointDeclarations: [{ status: 0 }] },
						reasoning: { mode: 'on', effort: 'high' },
					},
				});
			}
		});
	});

	it('records every catalog field read by request planning', () => {
		const observeReads = (record, reads) => new Proxy(record, {
			get(target, key) {
				reads.add(key);
				return Reflect.get(target, key);
			},
			has(target, key) {
				reads.add(key);
				return Reflect.has(target, key);
			},
			getOwnPropertyDescriptor(target, key) {
				reads.add(key);
				return Reflect.getOwnPropertyDescriptor(target, key);
			},
		});
		const modelReads = new Set();
		const providerReads = new Set();
		const model = observeReads({
			id: 'anthropic/test-model', reasoning: { mandatory: true, supported_efforts: ['max', 'none', 'low'] },
			supportedParameters: ['reasoning', 'tools', 'tool_choice', 'response_format', 'structured_outputs'], contextLength: 4096,
		}, modelReads);
		const provider = observeReads({
			provider: providerA, endpointDeclarations: [{ status: 0, supportedParameters: ['reasoning', 'tools'] }],
			promptPrice: 0.001,
		}, providerReads);
		const selection = { mode: 'full', onlyAffected: false,
			capabilities: new Set(['disabledReasoning', 'prefill', 'requiredToolCalls', 'structuredOutputs', 'cacheControl']) };
		for (const providers of [[provider], []]) {
			const plan = planModelProbes(model, providers, [], [], selection);
			const jobs = [...plan.modelJobs, ...plan.ifAccepted.map(({ job }) => job)].filter(Boolean);
			expect(jobs.length).toBeGreaterThan(0);
			for (const { request } of jobs) {
				expect(new Set(['id', ...Object.keys(request.catalogModel)])).toEqual(modelReads);
				if (providers.length === 0) continue;
				const route = request.route.kind === 'unpinned' ? request.route.providers[0] : request.route;
				const { kind: _kind, ...fields } = route;
				expect(new Set(Object.keys(fields))).toEqual(providerReads);
			}
		}
	});

	it.each([false, true])('remeasures captured Haiku when none becomes available %s', async (available) => {
		const { model: captured, endpoints } = JSON.parse(await fs.readFile(
			new URL('./fixtures/openrouter-haiku-probe-catalog.json', import.meta.url), 'utf8',
		));
		const efforts = (supportsNone) => captured.reasoning.supported_efforts.filter((effort) => supportsNone || effort !== 'none');
		const model = {
			id: captured.id, contextLength: captured.context_length, supportedParameters: captured.supported_parameters,
			reasoning: { ...captured.reasoning, supported_efforts: efforts(!available) }, endpoints,
		};
		await fixture([model, free], (request) =>
			off(request) && !model.reasoning.supported_efforts.includes('none') ? rejection() : successful(request),
		async ({ run, requests }) => {
			const seed = await run('seed', ['--mode', 'full']);
			expect(seed.rows.get(model.id).disabledReasoning).toBe(!available);
			model.reasoning.supported_efforts = efforts(available);
			const modes = [
				['ordinary', ['--mode', 'new']],
				['backfill', ['--backfill-reasoning-off']],
				['affected', ['--only-affected', '--capability', 'required-tool-calls']],
			];
			const fresh = await run('fresh', ['--mode', 'full'], seed.output);
			for (const [name, args] of [...modes, ['seed', ['--mode', 'full']]]) {
				requests.length = 0;
				const after = name === 'seed' ? await run(name, args) : await run(name, args, seed.output);
				expect(requests).toHaveLength(available ? 63 : 53);
				const row = after.rows.get(model.id);
				expect(row.disabledReasoning).toBe(available);
				for (const { reasoningOff } of row.requiredToolCalls.providers) {
					expect(reasoningOff.status).toBe(available ? 'supported' : 'unknown');
				}
				expect(await fs.readFile(after.output)).toEqual(await fs.readFile(fresh.output));
			}
		});
	});

	it.each([false, true])('remeasures after the advertised tool and schema parameters become available %s', async (available) => {
		const parameters = (supported) => ['reasoning', 'tools', ...(supported
			? ['tool_choice', 'response_format', 'structured_outputs'] : [])];
		const model = {
			id: 'vendor/param-precondition', providers: [providerA], contextLength: 32_768,
			reasoning: { supported: true, supported_efforts: ['low'] },
			supportedParameters: parameters(!available), endpointParameters: { [providerA]: parameters(!available) },
		};
		await fixture([model, free], (request) => (
			request.tool_choice === 'required' && !model.endpointParameters[providerA].includes('tool_choice') ||
			request.response_format && !model.supportedParameters.includes('response_format')
		) ? rejection() : successful(request), async ({ run, requests }) => {
			const seed = await run('seed', ['--mode', 'full']);
			model.supportedParameters = parameters(available);
			model.endpointParameters[providerA] = parameters(available);
			requests.length = 0;
			const incremental = await run('incremental', ['--mode', 'new'], seed.output);
			expect(requests).toHaveLength(14);
			const row = incremental.rows.get(model.id);
			expect(row.structuredOutputs).toBe(available);
			expect(supportedSlots.map((slot) => row.requiredToolCalls.providers[0][slot].status))
				.toEqual(Array(3).fill(available ? 'supported' : 'unsupported'));
			const fresh = await run('fresh', ['--mode', 'full'], seed.output);
			expect(await fs.readFile(incremental.output)).toEqual(await fs.readFile(fresh.output));
			model.supportedParameters.reverse();
			model.endpointParameters[providerA].reverse();
			model.reasoning.supported_efforts.reverse();
			requests.length = 0;
			const reordered = await run('reordered', ['--mode', 'new'], incremental.output);
			expect(requests).toEqual([]);
			expect(await fs.readFile(reordered.output)).toEqual(await fs.readFile(incremental.output));
		});
	});

	it('rejects the round 4 checkpoint and requires a full pass to recover a legacy projection', async () => {
		const legacy = JSON.parse(await fs.readFile(new URL('./fixtures/openrouter-legacy-unmeasured-checkpoint.json', import.meta.url), 'utf8'));
		const model = { id: modelId, providers: [providerA, providerB] };
		await fixture([model, free], successful, async ({ run, requests, directory }) => {
			await fs.writeFile(path.join(directory, 'legacy.json'), JSON.stringify(legacy));
			await expect(run('legacy', ['--backfill-reasoning-off'])).rejects.toThrow('Use --reset-checkpoint');
			await expect(fs.stat(path.join(directory, 'legacy.ts'))).rejects.toMatchObject({ code: 'ENOENT' });
			await expect(run('legacy', ['--reset-checkpoint'])).rejects.toThrow('input registry lacks current request evidence');
			expect(requests).toHaveLength(0);
			const recovered = await run('legacy', ['--mode', 'full', '--reset-checkpoint']);
			expect(requests.filter((request) => pin(request) === providerB)).toHaveLength(12);
			expect(recovered.rows.get(modelId).prefill.providers[1].reasoningOff.status).toBe('supported');
		}, legacy.entries);
	});

	it('remeasures a typed observation with a different writer version', async () => {
		const model = { id: modelId };
		await fixture([model, free], successful, async ({ run, requests, directory }) => {
			const seed = await run('seed', ['--mode', 'full']);
			const current = await fs.readFile(seed.output, 'utf8');
			const old = path.join(directory, 'different-writer.ts');
			await fs.writeFile(old, current.replaceAll('"writerVersion":2', '"writerVersion":1'));
			requests.length = 0;
			const after = await run('new', ['--mode', 'new'], old);
			expect(requests).toHaveLength(14);
			expect(await fs.readFile(after.output, 'utf8')).toBe(current);
		});
	});

	it('keeps only exact checkpoint observations across a change to effort, mandatory flag, and routing', async () => {
		const model = { id: modelId, providers: [providerA], effort: 'low', mandatory: false };
		await fixture([model, free], (request) => model.mandatory && off(request) ? rejection() : successful(request),
			async ({ run, requests }) => {
				await run('resume', ['--mode', 'full']);
				model.mandatory = true;
				model.effort = 'high';
				model.providers = [providerB];
				requests.length = 0;
				const resumed = await run('resume', ['--mode', 'full']);
				expect(requests[0]).toMatchObject({ reasoning: { effort: 'none' }, tool_choice: 'required' });
				expect(requests[0]).not.toHaveProperty('provider');
				expect(requests.filter(pin).every((request) => pin(request) === providerB && !off(request))).toBe(true);
				expect(requests.some((request) => request.reasoning?.effort === 'high')).toBe(true);
				const fresh = await run('fresh', ['--mode', 'full']);
				expect(await fs.readFile(resumed.output)).toEqual(await fs.readFile(fresh.output));
			});
	});

	it('uses exact partial progress and only retries unfinished requests', async () => {
		const model = { id: modelId, providers: [providerA], mandatory: true };
		await fixture([model, free], successful, async ({ run, requests, directory }) => {
			const fresh = await run('full', ['--mode', 'full']);
			const checkpoint = path.join(directory, 'full.json');
			const scratch = JSON.parse(await fs.readFile(checkpoint, 'utf8'));
			const observations = scratch.observations.find(([id]) => id === modelId)[1];
			observations.pop();
			await fs.writeFile(checkpoint, JSON.stringify(scratch));
			const expected = await fs.readFile(fresh.output);
			requests.length = 0;
			const resumed = await run('full', ['--mode', 'full']);
			expect(requests.length).toBeGreaterThan(0);
			expect(requests.length).toBeLessThanOrEqual(2);
			expect(await fs.readFile(resumed.output)).toEqual(expected);
		});
	});

	it.each([true, false])('projects only certain requests in the lower bound (accepts %s)', async (accepted) => {
		const model = { id: modelId, mandatory: true };
		let probeAcceptance = true;
		await fixture([model, free], (request) => !probeAcceptance && !pin(request) && off(request) ? rejection() : successful(request),
			async ({ run, requests, directory }) => {
				const seed = await run('seed', ['--mode', 'full']);
				probeAcceptance = accepted;
				requests.length = 0;
				const args = ['--mode', 'full', '--capability', 'required-tool-calls'];
				const artifact = path.join(directory, 'plan.json');
				await run('plan', [...args, '--dry-run', '--artifact', artifact], seed.output);
				expect(requests).toHaveLength(0);
				const projection = JSON.parse(await fs.readFile(artifact, 'utf8')).capabilityProbeProjection;
				expect(projection.minimumActualHttpRequests).toBe(3); // Unpinned acceptance and two controls.
				expect(projection.maximumActualHttpRequests).toBe(30);
				await run('actual', args, seed.output);
				expect(requests).toHaveLength(accepted ? 7 : 5);
			});
	});

	it.each([true, false])('retries only the inconclusive alias shape selected by the filter (%s)', async (tool) => {
		const model = { id: '~vendor/model', providers: [], mandatory: tool };
		let success = false;
		const selected = tool ? 'required-tool-calls' : 'prefill';
		await fixture([model, free], (request) =>
			!success && (tool ? request.tool_choice === 'required' : request.messages.at(-1).role === 'assistant')
				? completion(tool ? { content: 'ignored' } : {}) : successful(request),
		async ({ run, requests }) => {
			const initial = await run('initial', ['--mode', 'full']);
			expect(initial.rows.get(model.id).modelReasoningOff[tool ? 'requiredToolCalls' : 'prefill']).toBe('unknown');
			requests.length = 0;
			success = true;
			const retry = await run('retry', ['--only-affected', '--capability', selected], initial.output);
			expect(requests).toHaveLength(1);
			expect(requests[0]).not.toHaveProperty('provider');
			expect(retry.rows.get(model.id).modelReasoningOff).toEqual({ requiredToolCalls: 'supported', prefill: 'supported' });
			expect(retry.rows.get(model.id).disabledReasoning).toBe(true);
		});
	});

	it('uses plain acceptance for an optional alias even when its required-tool request fails', async () => {
		const model = { id: '~vendor/optional', providers: [] };
		await fixture([model, free], (request) => request.tool_choice === 'required' ? rejection() : successful(request),
			async ({ run }) => {
				const { rows } = await run('optional', ['--mode', 'full']);
				expect(rows.get(model.id)).toMatchObject({
					disabledReasoning: true,
					disabledReasoningProbe: 'plain',
					modelReasoningOff: { requiredToolCalls: 'unsupported', prefill: 'supported' },
				});
			});
	});

	it('keeps new models outside affected-only and defers later endpoint reads to their batch', async () => {
		const a = { id: 'vendor/a' };
		const b = { id: 'vendor/b' };
		const models = [a, free];
		await fixture(models, successful, async ({ run, requests, endpointRequests }) => {
			const seed = await run('seed', ['--mode', 'full']);
			const c = { id: 'vendor/c', endpointStatus: 404 };
			models.push(b, c);
			endpointRequests.length = 0;
			requests.length = 0;
			const retry = await run('retry', ['--only-affected'], seed.output);
			expect([...retry.rows.keys()]).toEqual([openRouterFreeModel, a.id].sort());
			expect(endpointRequests).toEqual([a.id]);
			expect(requests).toEqual([]);
			endpointRequests.length = 0;
			const batch = await run('batch', ['--batch-size', '1'], seed.output);
			expect([...batch.rows.keys()]).toEqual([openRouterFreeModel, a.id, b.id].sort());
			expect(endpointRequests).toEqual([a.id, b.id]);
			await expect(run('batch', ['--batch-size', '1'], seed.output)).rejects.toThrow('endpoints for vendor/c returned HTTP 404');
		});
	});

	it('blocks publication of an excluded stale retained row and resumes retained batches', async () => {
		const a = { id: 'vendor/a' };
		const b = { id: 'vendor/b' };
		await fixture([a, b, free], successful, async ({ run, requests, directory }) => {
			const seed = await run('seed', ['--mode', 'full']);
			a.effort = b.effort = 'high';
			requests.length = 0;
			await expect(run('selective', ['--model', a.id, '--capability', 'context-length'], seed.output))
				.rejects.toThrow('Rows need current request evidence: vendor/b');
			await expect(fs.stat(path.join(directory, 'selective.ts'))).rejects.toMatchObject({ code: 'ENOENT' });
			await expect(run('batch', ['--batch-size', '1'], seed.output)).rejects.toThrow('vendor/b');
			requests.length = 0;
			const finished = await run('batch', ['--batch-size', '1'], seed.output);
			expect(requests.every((request) => request.model === b.id)).toBe(true);
			expect(finished.rows.get(a.id).prefill.providers[0].reasoningOn.effort).toBe('high');
			expect(finished.rows.get(b.id).prefill.providers[0].reasoningOn.effort).toBe('high');
		});
	});

	it('keeps batch and pinned fallback rows out of synchronous probes', async () => {
		const batch = { id: 'vendor/model:batch', mandatory: true };
		await fixture([batch, free], successful, async ({ run, requests }) => {
			const { rows } = await run('policy');
			expect(requests).toEqual([]);
			expect(rows.get(batch.id)).toMatchObject({
				disabledReasoning: false,
				requiredToolCalls: { providers: [{ providerDefault: { status: 'unknown' },
					reasoningOff: { status: 'not_applicable' }, reasoningOn: { status: 'unknown' } }] },
			});
			expect(rows.get(batch.id)).not.toHaveProperty('disabledReasoningProbe');
			expect(rows.get(free.id).prefill.fallback).toEqual({ supported: false, source: 'conservative_policy' });
		});
	});

	it.each([{ providers: [providerA] }, { providers: [] }])('resumes three one-row new batches past zero-work endpoints %j', async ({ providers }) => {
		const batch = { id: 'vendor/a:batch', providers };
		const z = { id: 'vendor/z' };
		await fixture([free, batch, z], successful, async ({ run, requests, endpointRequests, directory }) => {
			const args = ['--mode', 'new', '--batch-size', '1'];
			const first = await run('resume', args);
			expect([...first.rows.keys()]).toEqual([free.id, batch.id]);
			expect(endpointRequests).toEqual([batch.id]);
			expect(requests).toEqual([]);
			const progress = JSON.parse(await fs.readFile(path.join(directory, 'resume.json'), 'utf8'));
			expect(progress.observations).toContainEqual([batch.id, []]);
			const second = await run('resume', args);
			expect([...second.rows.keys()]).toEqual([free.id, batch.id, z.id]);
			expect(requests.length).toBeGreaterThan(0);
			expect(requests.every((request) => request.model === z.id)).toBe(true);
			requests.length = 0;
			const third = await run('resume', args);
			expect([...third.rows]).toEqual([...second.rows]);
			expect(requests).toEqual([]);
		});
	});

	it.each([false, true])('makes progress past a zero-work row during in-place full refresh (stale retained row %s)', async (stale) => {
		const batch = { id: 'vendor/a:batch' };
		const z = { id: 'vendor/z' };
		const models = [free, z];
		await fixture(models, successful, async ({ run, requests, directory }) => {
			const seed = await run('seed', ['--mode', 'full']);
			const inPlace = path.join(directory, 'in-place.ts');
			await fs.copyFile(seed.output, inPlace);
			models.push(batch);
			if (stale) z.effort = 'high';
			requests.length = 0;
			const args = ['--mode', 'full', '--batch-size', '1'];
			const first = run('in-place', args, inPlace);
			if (stale) await expect(first).rejects.toThrow('Rows need current request evidence: vendor/z');
			else expect([...((await first).rows).keys()]).toEqual([free.id, batch.id, z.id]);
			expect(requests).toEqual([]);
			const second = await run('in-place', args, inPlace);
			expect([...second.rows.keys()]).toEqual([free.id, batch.id, z.id]);
			expect(requests.length).toBeGreaterThan(0);
			expect(requests.every((request) => request.model === z.id)).toBe(true);
			requests.length = 0;
			await run('in-place', args, inPlace);
			expect(requests).toEqual([]);
		});
	});

	it('counts only the priced batch as projected in a bounded dry run', async () => {
		const a = { id: 'vendor/a' };
		const z = { id: 'vendor/z' };
		await fixture([free, a, z], successful, async ({ run, requests, directory }) => {
			const seed = await run('seed', ['--mode', 'full']);
			requests.length = 0;
			const artifact = path.join(directory, 'estimate.json');
			await run('plan', ['--mode', 'full', '--batch-size', '1', '--dry-run', '--artifact', artifact], seed.output);
			expect(requests).toEqual([]);
			expect(JSON.parse(await fs.readFile(artifact, 'utf8'))).toMatchObject({
				stagedModelCount: 1,
				catalogCoverage: { projectedModelCount: 1, pinnedModelCount: 1, complete: false, uncoveredModelIds: [z.id] },
				capabilityProbeProjection: { models: 1 },
			});
		});
	});

	it('publishes valid retained rows when a bounded full refresh defers them', async () => {
		const a = { id: 'vendor/a' };
		const z = { id: 'vendor/z' };
		await fixture([free, a, z], successful, async ({ run, requests }) => {
			const seed = await run('seed', ['--mode', 'full']);
			requests.length = 0;
			const args = ['--mode', 'full', '--batch-size', '1'];
			const first = await run('bounded', args, seed.output);
			expect(requests.length).toBeGreaterThan(0);
			expect(requests.every((request) => request.model === a.id)).toBe(true);
			expect([...first.rows]).toEqual([...seed.rows]);
			requests.length = 0;
			const second = await run('bounded', args, seed.output);
			expect(requests.length).toBeGreaterThan(0);
			expect(requests.every((request) => request.model === z.id)).toBe(true);
			expect([...second.rows]).toEqual([...seed.rows]);
		});
	});

	it('matches a fresh full pass across seeded catalog transitions and selector orders', async () => {
		const advertised = ['reasoning', 'tools', 'tool_choice', 'response_format', 'structured_outputs'];
		const model = {
			id: modelId, providers: [providerA], reasoning: { mandatory: false, supported_efforts: ['low', 'max', 'none'] },
			supportedParameters: [...advertised], endpointParameters: { [providerA]: [...advertised], [providerB]: [...advertised] },
		};
		const nextInt = (limit) => {
			random = (Math.imul(random, 1664525) + 1013904223) >>> 0;
			return (random >>> 16) % limit;
		};
		let random = 374;
		const rosters = [[], [providerA], [providerB], [providerA, providerB]];
		const commands = [
			['--mode', 'new'],
			['--backfill-reasoning-off'],
			['--only-affected', '--capability', 'required-tool-calls'],
			['--mode', 'full', '--capability', 'prefill'],
			['--model', modelId, '--capability', 'context-length'],
		];
		await fixture([model, free], (request) => {
			if (off(request) && (!model.reasoning.supported_efforts.includes('none') ||
				(model.reasoning.mandatory && model.providers.includes(providerB)))) return rejection();
			const endpointSets = pin(request) ? [model.endpointParameters[pin(request)]]
				: model.providers.map((provider) => model.endpointParameters[provider]);
			if ((request.tool_choice === 'required' || request.response_format) &&
				[model.supportedParameters, ...endpointSets].some((set) => advertised.some((parameter) => !set.includes(parameter)))) {
				return rejection();
			}
			if (request.response_format && !model.reasoning.supported_efforts.includes('max')) return rejection();
			if (pin(request) === providerA && request.reasoning?.effort === 'high' &&
				(request.tool_choice === 'required' || request.messages.at(-1).role === 'assistant')) return rejection();
			return successful(request);
		}, async ({ run }) => {
			let incremental = await run('seed', ['--mode', 'full']);
			let transition = 0;
			const compareTransition = async () => {
				const seed = incremental.output;
				const fresh = await run(`fresh-${transition}`, ['--mode', 'full'], seed);
				const expected = await fs.readFile(fresh.output);
				for (let step = 0; step < 2; step += 1) {
					incremental = await run(`incremental-${transition}-${step}`, commands[nextInt(commands.length)], incremental.output);
					expect(await fs.readFile(incremental.output)).toEqual(expected);
				}
				transition += 1;
			};
			// Isolate each declaration change, in both directions, so another
			// changed field cannot hide an omitted prerequisite.
			model.reasoning.supported_efforts = ['low'];
			await compareTransition();
			model.reasoning.supported_efforts = ['low', 'max', 'none'];
			await compareTransition();
			model.reasoning.supported_efforts = ['low', 'none'];
			await compareTransition();
			model.reasoning.supported_efforts = ['low', 'max', 'none'];
			await compareTransition();
			for (const parameters of [model.supportedParameters, model.endpointParameters[providerA]]) {
				for (const parameter of advertised) {
					parameters.splice(parameters.indexOf(parameter), 1);
					await compareTransition();
					parameters.push(parameter);
					await compareTransition();
				}
			}
			for (let sample = 0; sample < 24; sample += 1) {
				model.providers = rosters[nextInt(rosters.length)];
				model.reasoning.supported_efforts = [nextInt(2) ? 'high' : 'low', ...(nextInt(2) ? ['max', 'none'] : [])];
				model.reasoning.mandatory = nextInt(2) === 1;
				model.contextLength = 128_000 + nextInt(4);
				await compareTransition();
			}
		});
	}, 30_000);
});
