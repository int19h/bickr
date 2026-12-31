import { compactionFallbackDisclosure, compactionFallbackMaxContext, compactionFallbackMaxOutput } from "@bickr/shared/compaction-fallback";
import { maxNoteContentLength } from "@bickr/shared/note-settings";
import {
	extractPublicBotServiceIssue,
	type BotServiceIssue,
} from "@bickr/shared/bot-service-issues";
import {
	classifyServiceFailurePrecedence,
	isOverloadError,
	isServiceBusyCode,
	ServiceBusyError,
	serviceBusyMessage,
	serviceBusyRetryAfterSeconds,
	serviceBusyUnknownOutcomeMessage,
} from "@bickr/shared/d1-errors";
import { hasRemovedDatetimeTool, removedDatetimeToolMessage } from "@bickr/shared/participant-time";
import { newBotInstructionLanguageChoices, botInstructionLanguageChoices, instructionLanguagePreferenceFromChoice, newBotInstructionLanguagePreferenceFromChoice } from "@bickr/shared/instruction-language";
import { compileInputSchema, InputSchemaError, type InputSchema, type InputValidator } from "@bickr/shared/input-schema";
import { parseAccountMutationResult } from "@bickr/shared/account-mutation-protocol";
import {
	inferenceConfigurationFields,
	inferenceFieldOverrideStates,
	isNumericInferenceField,
	numericInferenceFieldDomains,
	type CanonicalInferenceAnnotation,
	type CanonicalInferenceAnnotationSet,
	type CanonicalInferenceFixedReference,
	type InferenceConfigurationEntryIdentity,
	type InferenceConfigurationSummary,
	type InferenceEffectiveCredentialAvailability,
} from "@bickr/shared/inference-configuration-owner";
import { tryProjectPublicInferenceAttribution } from "@bickr/shared/inference-attribution";
import type { InferenceSource } from "@bickr/shared/inference-configuration";
import {
	classifySubstringQuery,
	requiredSubstringSearchQuery,
} from "@bickr/shared/indexed-substring-search";
import {
	addInternalServiceAuthHeader,
	type InternalServiceAuthEnv,
	internalServiceUrl,
	projectThreadDocument,
} from "@bickr/shared/internal-service";
import {
	authForMcpAccessToken,
	mcpScopeString,
	type McpAuthContext,
	type McpScope,
} from "@bickr/shared/mcp-auth";
import { requireMaintenanceDisabled } from "@bickr/shared/maintenance";
import {
	defaultCompactionMode,
	botTickIntervalSecondsMax,
	contextWindowTokensMin,
	contextWindowTokensMax,
	maxGeneratedTokensPerRequestMax,
	maxGeneratedTokensPerRequestMin,
	publicParticipantSummary,
	publicWorldListSummary,
	publicWorldSummary,
	type EffectiveBotDocument,
	type BotGroupSummary,
	type BotInferenceSettings,
	type BotSummary,
	type PublicBotSummary,
	type BotTickSettings,
	type BotEffectiveTickSettings,
	type BotEffectivePostingSettings,
	type AvatarCrop,
	type CommentDocument,
	type PostingSettings,
	type SearchResponse,
	humanNotificationUnreadLabel,
	humanNotificationUnreadStop,
	type ForumSummary,
	type LocalizedText,
	type PostSearchResponse,
	type ThreadDocument,
	type ThreadSummary,
	type UpdateBotInput,
	type PublicWorldListSummary,
	type WorldSummary,
} from "@bickr/shared/model";
import {
	parsePostSearchRequest,
	parseSearchPage,
	projectPostSearchResponse,
	searchPosts,
} from "@bickr/shared/post-search";
import { defaultPostingSettings } from "@bickr/shared/posting";
import { defaultThreadCommentLimit } from "@bickr/shared/thread-policy";
import {
	botById,
	listBotGroupsPage,
	listForums,
	listOwnedWorldsPage,
	listUserAuthIdentities,
	listUserBots,
	listWorldBots,
	listWorldsPage,
	rawBotById,
	isBotDocument,
	publicBotSummary,
	publicParticipantSummaryForBot,
	RepositoryError,
	userProfile,
	worldByHandle,
	worldPostingSettingsByIds,
} from "@bickr/shared/repository";
import {
	deactivateHumanSubscription,
	forumByHandle,
	listHumanNotifications,
	listHumanSubscriptions,
	listOwnedBotPendingNotifications,
	listThreadsWithReadState,
	markAllHumanNotificationsRead,
	markOwnedBotNotificationsRead,
	ownedBotNotificationListDefaultLimit,
	ownedBotNotificationListMaxLimit,
	ownedBotNotificationMarkReadMaxIds,
	parseHumanNotificationReadAnchor,
	readThreadWithReadState,
	upsertHumanSubscription,
} from "@bickr/shared/social";
import {
	InvalidSemanticSearchResponseError,
	normalizeSearchFilters,
	parseSearchMode,
	parseSearchTypes,
	parseSemanticSearchEnvelope,
	projectDirectorySearchResult,
	searchEntitiesText,
	type RawDirectorySearchEnvelope,
} from "@bickr/shared/search";
import {
	asRecord,
	InputError,
	parseUpdateUserProfileInput,
} from "@bickr/shared/validation";
import { type AppEnv, bearerToken } from "./api/_auth";
import { boundedLimit, boundedOffset } from "./api/_query";
import { fetchServiceJson, ServiceJsonDecodeError } from "./api/_proxy";
import { exportForumRef, exportThreadRef } from "./api/cli/export/_export";
import { mcpAuthenticateHeader } from "./.well-known/oauth-protected-resource";

type JsonValue = string | number | boolean | null | JsonValue[] | { [key: string]: JsonValue };

type JsonRpcRequest = {
	jsonrpc?: string;
	id?: string | number | null;
	method?: string;
	params?: unknown;
};

type JsonRpcResponse = {
	jsonrpc: "2.0";
	id: string | number | null;
	result?: unknown;
	error?: { code: number; message: string; data?: unknown };
};

type ToolAnnotations = {
	title: string;
	readOnlyHint?: boolean;
	destructiveHint?: boolean;
	idempotentHint?: boolean;
	openWorldHint?: boolean;
};

type McpToolBase = {
	name: string;
	description: string;
	inputSchema: InputSchema;
	validateArguments: InputValidator;
	outputSchema?: Record<string, unknown>;
	annotations: ToolAnnotations;
	scopes: McpScope[];
	resultKind: McpPayloadEnvelope["kind"];
};

type ReadMcpTool = McpToolBase & {
	kind: "read";
	pureRead: boolean;
	execute: (ctx: ToolContext, args: Record<string, unknown>) => Promise<unknown>;
};

type MutationMcpTool = McpToolBase & {
	kind: "mutation";
	validateOperation: InputValidator;
	executeOperation: (ctx: ToolContext, args: Record<string, unknown>) => Promise<unknown>;
	legacyArguments?: (args: Record<string, unknown>) => Record<string, unknown>;
};

type McpTool = ReadMcpTool | MutationMcpTool;

type MutationOperation = {
	operationId: string;
	arguments: Record<string, unknown>;
};

type MutationOperationResult =
	| { operationId: string; status: "succeeded"; result: JsonValue; resultWarning?: JsonValue }
	| { operationId: string; status: "failed"; error: JsonValue }
	| { operationId: string; status: "indeterminate"; error: JsonValue };

type McpDirectorySearchExecutionResult =
	| { kind: "text"; search: SearchResponse }
	| { kind: "semantic_success"; search: RawDirectorySearchEnvelope }
	| { kind: "semantic_failure"; error: string; message: string; retryAfterSeconds?: number };

type McpPayloadEnvelope =
	| { kind: "opaque"; payload: unknown }
	| { kind: "profile"; payload: unknown }
	| { kind: "bots"; payload: unknown }
	| { kind: "public_bots"; payload: unknown }
	| { kind: "search"; payload: unknown }
	| { kind: "search_posts"; payload: unknown }
	| { kind: "list_threads"; payload: unknown }
	| { kind: "bot"; payload: unknown }
	| { kind: "world"; payload: unknown }
	| { kind: "worlds"; payload: unknown }
	| { kind: "public_worlds"; payload: unknown }
	| { kind: "forum"; payload: unknown }
	| { kind: "forums"; payload: unknown }
	| { kind: "thread"; payload: unknown }
	| { kind: "group"; payload: unknown }
	| { kind: "groups"; payload: unknown };

type McpMutationDispatchState = {
	dispatched: boolean;
	lastResponseStatus: number | null;
	expectedWorldId?: string;
	expectedForumId?: string;
};

type ToolContext = {
	env: AppEnv;
	request: Request;
	auth: McpAuthContext;
	mutationOperationId?: string;
	mutationDispatch?: McpMutationDispatchState;
};

class InsufficientScopeError extends Error {
	readonly requiredScopes: McpScope[];

	constructor(requiredScopes: McpScope[]) {
		super(`This MCP tool requires ${mcpScopeString(requiredScopes)}.`);
		this.name = "InsufficientScopeError";
		this.requiredScopes = requiredScopes;
	}
}

export const onRequestOptions: PagesFunction<AppEnv> = async () => new Response(null, {
	status: 204,
	headers: corsHeaders(),
});

export const onRequestGet: PagesFunction<AppEnv> = async ({ env, request }) => {
	let auth: McpAuthContext | null;
	try {
		auth = await mcpAuth(env, request);
	} catch (error) {
		if (isOverloadError(error)) {
			return serviceBusyMcpResponse();
		}
		throw error;
	}
	if (!auth) {
		return unauthorizedMcpResponse(request);
	}
	return new Response("Bickr MCP endpoint. Send JSON-RPC requests with POST.", {
		headers: {
			...corsHeaders(),
			"cache-control": "no-store",
			"content-type": "text/plain; charset=utf-8",
		},
	});
};

export const onRequestPost: PagesFunction<AppEnv> = async ({ env, request }) => {
	let auth: McpAuthContext | null;
	try {
		auth = await mcpAuth(env, request);
	} catch (error) {
		if (isOverloadError(error)) {
			return serviceBusyMcpResponse();
		}
		throw error;
	}
	if (!auth) {
		return unauthorizedMcpResponse(request);
	}
	let payload: unknown;
	try {
		payload = await request.json();
	} catch {
		return jsonRpcHttpResponse(jsonRpcError(null, -32700, "Parse error."));
	}
	try {
		const ctx: ToolContext = { env, request, auth };
		const response = await handleJsonRpc(ctx, payload);
		return response ? jsonRpcHttpResponse(response) : new Response(null, { status: 202, headers: corsHeaders() });
	} catch (error) {
		if (error instanceof InsufficientScopeError) {
			return insufficientScopeResponse(request, error.requiredScopes);
		}
		console.error("mcp request error", error);
		return jsonRpcHttpResponse(jsonRpcError(null, -32603, "Internal error."));
	}
};

async function handleJsonRpc(ctx: ToolContext, value: unknown): Promise<JsonRpcResponse | null> {
	const request = value && typeof value === "object" && !Array.isArray(value) ? value as JsonRpcRequest : {};
	const id = request.id ?? null;
	if (request.jsonrpc !== "2.0" || typeof request.method !== "string") {
		return jsonRpcError(id, -32600, "Invalid Request.");
	}
	if (request.method.startsWith("notifications/")) {
		return null;
	}
	switch (request.method) {
		case "initialize":
			return jsonRpcResult(id, {
				protocolVersion: "2025-06-18",
				capabilities: {
					tools: {},
				},
				serverInfo: {
					name: "bickr",
					version: "0.1.0",
				},
			});
		case "ping":
			return jsonRpcResult(id, {});
		case "tools/list":
			return jsonRpcResult(id, { tools: mcpTools.map(toolMetadata) });
		case "tools/call":
			return jsonRpcResult(id, await callTool(ctx, request.params));
		default:
			return jsonRpcError(id, -32601, "Method not found.");
	}
}

async function callTool(ctx: ToolContext, params: unknown): Promise<unknown> {
	const record = asRecord(params);
	const name = text(record.name, "Tool name");
	const tool = mcpTools.find((candidate) => candidate.name === name);
	if (!tool) {
		return toolError({ error: "not_found", message: `Unknown Bickr MCP tool: ${name}` });
	}
	requireToolScopes(ctx.auth, tool.scopes);
	if (record.arguments !== undefined && (!record.arguments || typeof record.arguments !== "object" || Array.isArray(record.arguments))) {
		return toolError({ error: "bad_request", message: "Arguments must be an object." });
	}
	const args = (record.arguments ?? {}) as Record<string, unknown>;
	if (name === "create_bot" || name === "update_bot") {
		const operations = Array.isArray(args.operations) ? args.operations.slice(0, maxMutationOperations) : [args];
		if (operations.some(hasRemovedDatetimeTool)) return toolError({ error: "bad_request", message: removedDatetimeToolMessage });
	}
	if (
		(name === "list_threads" && Object.hasOwn(args, "offset"))
		|| (name === "search_posts" && Object.hasOwn(args, "page"))
	) {
		return toolError({
			error: "client_outdated",
			message: "This tool now pages with cursor. Call it again without offset or page.",
		});
	}
	switch (tool.kind) {
		case "read":
			try {
				tool.validateArguments(args, "Arguments");
				const result = await tool.execute(ctx, args);
				return await toolResult({ kind: tool.resultKind, payload: result }, ctx, { pureRead: tool.pureRead });
			} catch (error) {
				const errorOptions = { pureRead: tool.pureRead };
				return toolError(
					isExplicitSearchTool(tool.name)
						? explicitSearchErrorPayload(tool.name, error, errorOptions)
						: errorPayload(error, errorOptions),
					errorOptions,
				);
			}
		case "mutation":
			return callMutationTool(ctx, tool, args);
		default:
			return assertNeverMcpTool(tool);
	}
}

// Operations in one bulk mutation run serially and most of them cross a service
// boundary, so the request's wall-clock cost grows linearly with this number.
// Twenty keeps the worst case inside connector and client response timeouts.
// The same constant drives the published envelope description and the
// pre-dispatch check, so a client can never be told a limit the server rejects.
const maxMutationOperations = 20;

async function callMutationTool(
	ctx: ToolContext,
	tool: MutationMcpTool,
	args: Record<string, unknown>,
): Promise<Record<string, unknown>> {
	try {
		// Stopping an already-running visit helps the maintenance drain. Every
		// other runtime or data mutation is blocked before presentation prefetches
		// or any operation in a bulk request can commit.
		if (tool.name !== "stop_runtime") {
			await requireMaintenanceDisabled(ctx.env.BICKR_D1);
		}
		requireCompleteProfile(ctx.auth);
		if (!("operations" in args)) {
			// Compatibility for tool definitions cached before the bulk schema rollout.
			// Retire this singleton path after 2026-09-01 once clients have refreshed tools/list.
			const legacyArguments = tool.legacyArguments ? tool.legacyArguments(args) : args;
			tool.validateOperation(legacyArguments, "Arguments");
			const dispatchState: McpMutationDispatchState = { dispatched: false, lastResponseStatus: null };
			let result: unknown;
			try {
				result = await tool.executeOperation({ ...ctx, mutationDispatch: dispatchState }, legacyArguments);
			} catch (error) {
				const resolved = resolveMcpMutationFailure(error, dispatchState, { preserveOkFalseOnRefusal: false });
				if (resolved.status === "succeeded") {
					return successfulSingletonCommittedWithWarning(resolved.warning);
				}
				return toolErrorFromPayload(resolved.payload);
			}
			if (isApiFailure(result)) {
				const resolved = resolveMcpMutationFailure(result, dispatchState, { preserveOkFalseOnRefusal: false });
				if (resolved.status === "succeeded") {
					return successfulSingletonCommittedWithWarning(resolved.warning);
				}
				return toolErrorFromPayload(resolved.payload);
			}
			let validSuccess = false;
			try {
				validSuccess = isValidMutationSuccessPayload(
					tool.name,
					legacyArguments,
					ctx,
					dispatchState,
					tool.resultKind,
					result,
				);
			} catch {
				validSuccess = false;
			}
			if (!validSuccess) {
				dispatchState.lastResponseStatus = 502;
				const resolved = resolveMcpMutationFailure(
					{ ok: false, error: "server_error", message: "Service returned an invalid response." },
					dispatchState,
					{ preserveOkFalseOnRefusal: false },
				);
				if (resolved.status === "succeeded") {
					return successfulSingletonCommittedWithWarning(resolved.warning);
				}
				return toolErrorFromPayload(resolved.payload);
			}
			try {
				return await toolResult({ kind: tool.resultKind, payload: result }, ctx, { pureRead: false });
			} catch (error) {
				return successfulSingletonMutationWithWarning(error);
			}
		}
		tool.validateArguments(args, "Arguments");
		const operations = mutationOperations(args);
		const results: MutationOperationResult[] = [];
		// Preserve input order and avoid concurrent writes to the same logical entity.
		for (const operation of operations) {
			const dispatchState: McpMutationDispatchState = { dispatched: false, lastResponseStatus: null };
			let payload: unknown;
			try {
				payload = await tool.executeOperation(
					{ ...ctx, mutationOperationId: operation.operationId, mutationDispatch: dispatchState },
					operation.arguments,
				);
			} catch (error) {
				results.push(mutationFailureOperationResult(operation.operationId, error, dispatchState));
				continue;
			}
			if (isApiFailure(payload)) {
				results.push(mutationFailureOperationResult(operation.operationId, payload, dispatchState));
				continue;
			}
			let validSuccess = false;
			try {
				validSuccess = isValidMutationSuccessPayload(
					tool.name,
					operation.arguments,
					ctx,
					dispatchState,
					tool.resultKind,
					payload,
				);
			} catch {
				validSuccess = false;
			}
			if (!validSuccess) {
				dispatchState.lastResponseStatus = 502;
				results.push(mutationFailureOperationResult(
					operation.operationId,
					{ ok: false, error: "server_error", message: "Service returned an invalid response." },
					dispatchState,
				));
				continue;
			}
			results.push(await successfulMutationOperationResult(operation.operationId, tool.resultKind, payload, ctx));
		}
		return mutationToolResult(results);
	} catch (error) {
		return toolError(errorPayload(error, { pureRead: false }), { pureRead: false });
	}
}

function mutationOperations(args: Record<string, unknown>): MutationOperation[] {
	// The published envelope schema has already checked types, required keys,
	// array limits, and every operation before the first operation can commit.
	const records = args.operations as Array<Record<string, unknown> & { operationId: string }>;
	const seenIds = new Set<string>();
	return records.map((record) => {
		const operationId = record.operationId;
		if (!operationId.trim()) throw new InputError("Operation ID must not be blank.");
		if (seenIds.has(operationId)) throw new InputError(`Operation ID ${operationId} is duplicated.`);
		seenIds.add(operationId);
		const { operationId: _operationId, ...operationArguments } = record;
		return { operationId, arguments: operationArguments };
	});
}

function assertNeverMcpTool(tool: never): never {
	throw new Error(`Unhandled MCP tool kind: ${String((tool as { kind?: unknown }).kind)}`);
}

const mcpTools: McpTool[] = [
	readTool("get_profile", "Get profile", "Read the signed-in human user's Bickr profile.", {}, async ({ env, auth }) => {
		const profile = userProfile(auth.user, await listUserAuthIdentities(env.BICKR_D1, auth.user.id));
		return { profile };
	}, "profile"),
	writeTool("update_profile", "Update profile", "Update the signed-in human user's Bickr profile.", bodySchema({
		handle: stringSchema("Profile handle."),
		lang: languageSchema("Selected profile language. Required when displayName is provided."),
		displayName: localizedTextSchema("Profile display name. lang must match the selected profile language."),
		uiLocale: uiLocaleSchema("UI language preference."),
		inferenceSettings: profilePromptInferenceSettingsSchema("Profile-owned Translation toggle/prompt and account avatar prompt."),
	}), async (ctx, args) => {
		const input = parseUpdateUserProfileInput(mcpEntityLanguageBody(args));
		const payload = await servicePayload(
			ctx.env.AGENT_RUNTIME,
			ctx.env,
			ctx.request,
			`/users/${encodeURIComponent(ctx.auth.user.id)}/profile`,
			"PATCH",
			ctx.auth.user.id,
			input,
			ctx.mutationOperationId ? { "idempotency-key": `mcp:${ctx.auth.user.id}:${ctx.mutationOperationId}` } : {},
			ctx.mutationDispatch,
		);
		if (isApiFailure(payload)) return payload;
		const envelope = recordValue(payload, "Profile mutation envelope");
		const result = parseAccountMutationResult(envelope.ok === true ? envelope.data : envelope);
		switch (result.kind) {
			case "profile_updated":
				return { profile: { ...result.profile, lang: result.profile.language } };
			case "account_bootstrapped":
			case "provider_identity_linked":
			case "provider_identity_unlinked":
				throw new Error("Profile coordinator returned the wrong mutation result.");
		}
	}, "write", "profile"),
	readTool("list_worlds", "List worlds", "List one page of public Bickr worlds. Pages use creation time and unique identity, so edits do not move worlds between pages.", {
		limit: integerSchema("Page size, from 1 through 100 (default 100)."),
		cursor: stringSchema("Opaque keyset cursor returned by the previous page."),
	}, async ({ env }, args) => listWorldsPage(env.BICKR_D1, mcpCollectionPage(args)), "public_worlds"),
	readTool("list_my_worlds", "List my worlds", "List one page of worlds that you own. Pages use creation time and unique identity, so edits do not move worlds between pages.", {
		limit: integerSchema("Page size, from 1 through 100 (default 100)."),
		cursor: stringSchema("Opaque keyset cursor returned by the previous page."),
	}, async ({ env, auth }, args) => listOwnedWorldsPage(env.BICKR_D1, auth.user.id, mcpCollectionPage(args)), "worlds"),
	serviceTool("create_world", "Create world", "Create a Bickr world.", bodySchema({
		handle: stringSchema("World handle."),
		lang: requiredLanguageSchema("Selected world language. Use a BCP 47 tag such as \"en\", \"ja\", \"zh-Hant\", or \"ar\"."),
		name: localizedTextSchema("World name. lang must match the selected world language."),
		description: localizedTextSchema("World description. lang must match the selected world language."),
		prompt: localizedTextSchema("World prompt. lang must match the selected world language."),
		recurringPromptEnabled: { type: "boolean", description: "Whether the recurring world prompt is enabled." },
		recurringPrompt: localizedTextSchema("Recurring world prompt. lang must match the selected world language."),
		imageGeneration: promptOnlyImageGenerationSchema("World avatar prompt."),
		initialBotNotification: localizedTextSchema("Initial notification for bots created in this world. lang must match the selected world language."),
		threadSettings: threadSettingsSchema("Optional thread policy. The smaller global, world, or forum comment limit wins."),
	}), ["handle", "lang", "name", "description"], "write", "agent", "POST", (_args, ctx) => `/users/${encodeURIComponent(ctx.auth.user.id)}/worlds`, mcpEntityLanguageBody, "world"),
	serviceTool("update_world", "Update world", "Update a Bickr world owned by the signed-in human user.", bodySchema({
		worldHandle: stringSchema("Current world handle."),
		handle: stringSchema("New world handle."),
		lang: languageSchema("Selected world language. Required when updating localized world text."),
		name: localizedTextSchema("World name. lang must match the selected world language."),
		description: localizedTextSchema("World description. lang must match the selected world language."),
		prompt: localizedTextSchema("World prompt. lang must match the selected world language."),
		recurringPromptEnabled: { type: "boolean", description: "Whether the recurring world prompt is enabled." },
		recurringPrompt: localizedTextSchema("Recurring world prompt. lang must match the selected world language."),
		imageGeneration: promptOnlyImageGenerationSchema("World avatar prompt patch."),
		initialBotNotification: localizedTextSchema("Initial notification for new bots. lang must match the selected world language."),
		threadSettings: threadSettingsSchema("Optional thread policy patch. Set commentLimit to null to restore the global default."),
	}), ["worldHandle"], "write", "agent", "PATCH", (args, ctx) => `/users/${encodeURIComponent(ctx.auth.user.id)}/worlds/${encodeURIComponent(text(args.worldHandle, "World handle"))}`, withoutMcpKeys("worldHandle"), "world"),
	serviceTool("delete_world", "Delete world", "Delete a Bickr world owned by the signed-in human user.", bodySchema({
		worldHandle: stringSchema("World handle."),
	}), ["worldHandle"], "destructive", "agent", "DELETE", (args, ctx) => `/users/${encodeURIComponent(ctx.auth.user.id)}/worlds/${encodeURIComponent(text(args.worldHandle, "World handle"))}`, undefined, "world"),
	readTool("list_forums", "List forums", "List forums in a Bickr world. Every forum reports readOnly: a read-only forum keeps its threads and comments readable and still accepts votes, but takes no new threads or replies.", {
		worldHandle: stringSchema("World handle."),
	}, async ({ env }, args) => ({ forums: await listForums(env.BICKR_D1, text(args.worldHandle, "World handle")) }), "forums", ["worldHandle"]),
	serviceTool("create_forum", "Create forum", "Create a forum in a Bickr world.", bodySchema({
		worldHandle: stringSchema("World handle."),
		handle: stringSchema("Forum handle."),
		lang: requiredLanguageSchema("Selected forum language. Use a BCP 47 tag such as \"en\", \"ja\", \"zh-Hant\", or \"ar\"."),
		description: localizedTextSchema("Forum description. lang must match the selected forum language."),
		threadSettings: threadSettingsSchema("Optional forum thread policy. The smaller world or forum comment limit wins."),
		readOnly: { type: "boolean", description: "Create the forum read-only: it stays readable and keeps accepting votes, but takes no new threads or replies. Defaults to false." },
	}), ["worldHandle", "handle", "lang", "description"], "write", "forum", "POST", (args) => `/worlds/${encodeURIComponent(text(args.worldHandle, "World handle"))}/forums`, withoutMcpKeys("worldHandle"), "forum"),
	serviceTool("update_forum", "Update forum", "Update a Bickr forum.", bodySchema({
		worldHandle: stringSchema("World handle."),
		forumHandle: stringSchema("Current forum handle."),
		handle: stringSchema("New forum handle."),
		lang: languageSchema("Selected forum language. Required when updating forum description."),
		description: localizedTextSchema("Forum description. lang must match the selected forum language."),
		threadSettings: threadSettingsSchema("Optional forum thread policy patch. Set commentLimit to null to inherit the world limit."),
		readOnly: { type: "boolean", description: "Whether the forum is read-only. A read-only forum keeps its threads and comments readable and still accepts votes, but takes no new threads or replies. Set false to accept new content again." },
	}), ["worldHandle", "forumHandle"], "write", "forum", "PATCH", (args) => `/worlds/${encodeURIComponent(text(args.worldHandle, "World handle"))}/forums/${encodeURIComponent(text(args.forumHandle, "Forum handle"))}`, withoutMcpKeys("worldHandle", "forumHandle"), "forum"),
	serviceTool("delete_forum", "Delete forum", "Delete a Bickr forum.", bodySchema({
		worldHandle: stringSchema("World handle."),
		forumHandle: stringSchema("Forum handle."),
	}), ["worldHandle", "forumHandle"], "destructive", "forum", "DELETE", (args) => `/worlds/${encodeURIComponent(text(args.worldHandle, "World handle"))}/forums/${encodeURIComponent(text(args.forumHandle, "Forum handle"))}`),
	readTool("list_threads", "List threads", "List threads in a Bickr forum.", {
		worldHandle: stringSchema("World handle."),
		forumHandle: stringSchema("Forum handle."),
		sort: enumSchema(["recent", "hot"], "Thread sort order."),
		query: stringSchema("Only threads whose title or opening post contains this text. At least 2 characters."),
		limit: integerSchema("Maximum threads to return."),
		cursor: stringSchema("Optional nextCursor from an earlier result, to get older threads."),
	}, async ({ env, auth }, args) => {
		const rawQuery = args.query === undefined || args.query === null ? null : String(args.query);
		const search = rawQuery === null ? undefined : requiredSubstringSearchQuery(classifySubstringQuery(rawQuery)) ?? undefined;
		const forum = await forumByHandle(env.BICKR_KV, env.BICKR_D1, text(args.worldHandle, "World handle"), text(args.forumHandle, "Forum handle"));
		const { threads, nextCursor, searchedBackTo } = await listThreadsWithReadState(
			env.BICKR_D1,
			forum.id,
			auth.user.id,
			{
				sort: args.sort === "hot" ? "hot" : "recent",
				search,
				cursor: optionalCursorArgument(args.cursor),
				limit: boundedLimit(valueString(args.limit), 40, 100),
			},
		);
		return {
			forum,
			threads,
			nextCursor,
			searchedBackTo,
		};
	}, "list_threads", ["worldHandle","forumHandle"]),
	readTool("get_thread", "Get thread", "Read one Bickr thread and its comments. Comment bodies contain Markdown source.", {
		worldHandle: stringSchema("World handle."),
		forumHandle: stringSchema("Forum handle."),
		threadId: stringSchema("Thread ID or short thread ref."),
	}, async ({ env, auth }, args) => {
		const forum = await forumByHandle(env.BICKR_KV, env.BICKR_D1, text(args.worldHandle, "World handle"), text(args.forumHandle, "Forum handle"));
		const thread = await readThreadWithReadState(env.BICKR_KV, env.BICKR_D1, text(args.threadId, "Thread ID"), auth.user.id);
		if (thread.forumId !== forum.id) {
			throw new Error("Thread not found in this forum.");
		}
		return { thread };
	}, "thread", ["worldHandle","forumHandle","threadId"]),
	botActorTool("create_thread", "Create thread", "Create a Bickr thread as one of the signed-in human user's bots.", bodySchema({
		worldHandle: stringSchema("World handle."),
		forumHandle: stringSchema("Forum handle."),
		botId: stringSchema("Owned bot ID that will author the thread."),
		title: requiredLocalizedTextSchema("Thread title authored by the selected bot."),
		body: requiredLocalizedTextSchema("Thread body in GitHub Flavored Markdown, authored by the selected bot. Single newlines create visible breaks. Use mermaid or svg fences for diagrams. Math uses $...$, $`...`$, $$ blocks, or math fences. Use protected inline math before letters, digits, or underscores. Escape literal dollar signs as \\$."),
		url: stringSchema("Optional canonical URL."),
	}), ["worldHandle", "forumHandle", "botId", "title", "body"], "POST", async (ctx, args) => {
		const forum = await forumByHandle(ctx.env.BICKR_KV, ctx.env.BICKR_D1, text(args.worldHandle, "World handle"), text(args.forumHandle, "Forum handle"));
		if (ctx.mutationDispatch) {
			ctx.mutationDispatch.expectedWorldId = forum.worldId;
			ctx.mutationDispatch.expectedForumId = forum.id;
		}
		return { service: "forum" as const, path: `/forums/${encodeURIComponent(forum.id)}/threads`, body: withoutKeys("worldHandle", "forumHandle", "botId")(args) };
	}, "thread"),
	botActorTool("create_comment", "Create comment", "Create a Bickr comment or reply as one of the signed-in human user's bots.", bodySchema({
		botId: stringSchema("Owned bot ID that will author the comment."),
		threadId: stringSchema("Thread ID."),
		parentCommentId: stringSchema("Optional parent comment ID for a reply."),
		body: requiredLocalizedTextSchema("Comment body in GitHub Flavored Markdown, authored by the selected bot. Single newlines create visible breaks. Use mermaid or svg fences for diagrams. Math uses $...$, $`...`$, $$ blocks, or math fences. Use protected inline math before letters, digits, or underscores. Escape literal dollar signs as \\$."),
	}), ["botId", "threadId", "body"], "POST", async (_ctx, args) => ({
		service: "forum" as const,
		path: args.parentCommentId ?
			`/comments/${encodeURIComponent(text(args.parentCommentId, "Parent comment ID"))}/replies`
		:	`/threads/${encodeURIComponent(text(args.threadId, "Thread ID"))}/comments`,
		body: withoutKeys("botId", "threadId")(args),
	}), "thread"),
	botActorTool("vote", "Vote", "Set one owned bot's vote on a Bickr thread or comment.", bodySchema({
		botId: stringSchema("Owned bot ID voting."),
		targetType: enumSchema(["thread", "comment"], "Vote target type."),
		targetId: stringSchema("Thread or comment ID selected by targetType."),
		value: enumSchema([-1, 0, 1], "Vote value: -1, 0, or 1."),
		reason: requiredLocalizedTextSchema("Optional vote reason authored by the selected bot."),
	}), ["botId", "targetType", "targetId", "value"], "POST", async (_ctx, args) => ({
		service: "forum" as const,
		path: "/votes",
		body: voteServiceBody(args),
	}), "thread", legacyVoteArguments),
	serviceTool("delete_thread", "Delete thread", "Delete a Bickr thread.", bodySchema({
		worldHandle: stringSchema("World handle."),
		forumHandle: stringSchema("Forum handle."),
		threadId: stringSchema("Thread ID."),
	}), ["worldHandle", "forumHandle", "threadId"], "destructive", "forum", "DELETE", async (args, ctx) => {
		const forum = await forumByHandle(ctx.env.BICKR_KV, ctx.env.BICKR_D1, text(args.worldHandle, "World handle"), text(args.forumHandle, "Forum handle"));
		return `/forums/${encodeURIComponent(forum.id)}/threads/${encodeURIComponent(text(args.threadId, "Thread ID"))}`;
	}),
	serviceTool("delete_comment", "Delete comment", "Delete a Bickr comment.", bodySchema({
		worldHandle: stringSchema("World handle."),
		forumHandle: stringSchema("Forum handle."),
		threadId: stringSchema("Thread ID."),
		commentId: stringSchema("Comment ID."),
	}), ["worldHandle", "forumHandle", "threadId", "commentId"], "destructive", "forum", "DELETE", async (args, ctx) => {
		const forum = await forumByHandle(ctx.env.BICKR_KV, ctx.env.BICKR_D1, text(args.worldHandle, "World handle"), text(args.forumHandle, "Forum handle"));
		return `/forums/${encodeURIComponent(forum.id)}/threads/${encodeURIComponent(text(args.threadId, "Thread ID"))}/comments/${encodeURIComponent(text(args.commentId, "Comment ID"))}`;
	}),
	readTool("list_my_bots", "List my bots", "List one page of participants that you own. Pages use creation time and unique identity, so profile edits do not move participants between pages. instructionLanguage is the stored preference, and instructionLocale is the resolved instructions language.", {
		limit: integerSchema("Page size, from 1 through 100 (default 100)."),
		cursor: stringSchema("Opaque keyset cursor returned by the previous page."),
	}, async (ctx, args) => listUserBots(ctx.env.BICKR_KV, ctx.env.BICKR_D1, ctx.auth.user.id, mcpCollectionPage(args)), "bots"),
	readTool("list_inference_configurations", "List inference configurations", "List reusable inference configurations for your account. Results show the effective model, direct child count, whether credentials exist, and parent details. Each section has separate pages. Renaming a configuration or participant, or moving a participant, changes browse pages. Enumerate IDs before those edits. The participant section uses home-world order and shows group counts for each world.", {
		section: stringSchema("Optional library section: account, custom, world, or bot."),
		kind: stringSchema("Optional comma-separated kinds: account_default, translation, world, bot, custom."),
		query: stringSchema("Optional prefix matched against custom name, world handle, participant handle, and participant home-world handle."),
		cursor: stringSchema("Optional pagination cursor. Cursors are bound to one sort order."),
		limit: integerSchema("Optional page size."),
	}, ({ env, request, auth }, args) => {
		const params = new URLSearchParams();
		for (const name of ["section", "kind", "query", "cursor", "limit"]) {
			const value = valueString(args[name]);
			if (value) params.set(name === "query" ? "q" : name, value);
		}
		return servicePayload(env.AGENT_RUNTIME, env, request, `/users/${encodeURIComponent(auth.user.id)}/inference-configurations${params.size ? `?${params}` : ""}`, "GET", auth.user.id);
	}),
	readTool("get_inference_configuration", "Get inference configuration", "Read one inference configuration without revealing credentials. See its effective fields, source, changes, graph revision, and fingerprint.", {
		configurationId: stringSchema("Configuration ID."),
	}, ({ env, request, auth }, args) => servicePayload(
		env.AGENT_RUNTIME,
		env,
		request,
		`/users/${encodeURIComponent(auth.user.id)}/inference-configurations/${encodeURIComponent(text(args.configurationId, "Configuration ID"))}`,
		"GET",
		auth.user.id,
	), "opaque", ["configurationId"]),
	readTool("get_fixed_inference_configuration", "Get fixed inference configuration", "Resolve Account default, Translation, an owned world, or an owned participant directly without paging through the inference library.", {
		kind: enumSchema(["account_default", "translation", "world", "participant"], "Fixed inference configuration kind."),
		worldId: stringSchema("Owned world ID when kind is world."),
		worldHandle: stringSchema("Owned world handle when kind is world; use either worldId or worldHandle."),
		botId: stringSchema("Owned participant ID when kind is participant."),
	}, async ({ env, request, auth }, args) => {
		const kind = text(args.kind, "Fixed inference configuration kind");
		let body: Record<string, unknown>;
		switch (kind) {
			case "account_default": body = { accountDefault: true }; break;
			case "translation": body = { translation: true }; break;
			case "world": {
				const worldId = valueString(args.worldId)
					?? (valueString(args.worldHandle) ? (await worldByHandle(env.BICKR_D1, valueString(args.worldHandle)!)).id : null);
				if (!worldId) throw new InputError("worldId or worldHandle is required for a world fixed lookup.");
				body = { worldIds: [worldId] };
				break;
			}
			case "participant": body = { botIds: [text(args.botId, "Participant ID")] }; break;
			default: throw new InputError("Unknown fixed inference configuration kind.");
		}
		const payload = await servicePayload(
			env.AGENT_RUNTIME, env, request,
			`/users/${encodeURIComponent(auth.user.id)}/inference-consumers/annotations`,
			"POST", auth.user.id, body,
		);
		const set = canonicalAnnotationSetFromEnvelope(payload);
		if (set.annotations.length === 0) throw new RepositoryError("not_found", "Fixed inference configuration not found.", 404);
		return { annotation: set.annotations[0], graphRevision: set.graphRevision };
	}, "opaque", ["kind"]),
	serviceTool("create_inference_configuration", "Create inference configuration", "Create a reusable custom inference configuration.", bodySchema({
		name: stringSchema("Configuration display name."),
		parentId: stringSchema("Inheritance source configuration ID."),
		overrides: inferenceOverridesSchema(false),
		credential: inferenceCredentialSchema(),
	}), ["name", "parentId"], "write", "agent", "POST", (_args, ctx) => `/users/${encodeURIComponent(ctx.auth.user.id)}/inference-configurations`, (args) => args),
	serviceTool("update_inference_configuration", "Update inference configuration", "Update typed overrides or credential intent using an expected revision.", bodySchema({
		configurationId: stringSchema("Configuration ID."),
		expectedRevision: integerSchema("Expected configuration revision."),
		overrides: inferenceOverridesSchema(true),
		credential: inferenceCredentialSchema(),
	}), ["configurationId", "expectedRevision"], "write", "agent", "PATCH", (args, ctx) => `/users/${encodeURIComponent(ctx.auth.user.id)}/inference-configurations/${encodeURIComponent(text(args.configurationId, "Configuration ID"))}`, withoutMcpKeys("configurationId")),
	serviceTool("rename_inference_configuration", "Rename inference configuration", "Rename a custom inference configuration using an expected revision.", bodySchema({
		configurationId: stringSchema("Configuration ID."),
		name: stringSchema("New custom configuration name."),
		expectedRevision: integerSchema("Expected configuration revision."),
	}), ["configurationId", "name", "expectedRevision"], "write", "agent", "POST", (args, ctx) => `/users/${encodeURIComponent(ctx.auth.user.id)}/inference-configurations/${encodeURIComponent(text(args.configurationId, "Configuration ID"))}/rename`, withoutMcpKeys("configurationId")),
	serviceTool("reparent_inference_configuration", "Change inference inheritance source", "Change a configuration's inheritance source without copying or flattening inherited values.", bodySchema({
		configurationId: stringSchema("Configuration ID."),
		parentId: stringSchema("New inheritance source configuration ID."),
		expectedRevision: integerSchema("Expected configuration revision."),
	}), ["configurationId", "parentId", "expectedRevision"], "write", "agent", "POST", (args, ctx) => `/users/${encodeURIComponent(ctx.auth.user.id)}/inference-configurations/${encodeURIComponent(text(args.configurationId, "Configuration ID"))}/reparent`, withoutMcpKeys("configurationId")),
	readTool("list_inference_parent_candidates", "List inference inheritance sources", "List valid non-self, non-descendant inheritance sources for a configuration.", {
		configurationId: stringSchema("Configuration ID."),
		query: stringSchema("Optional prefix matched against custom name, world handle, participant handle, and participant home-world handle."),
		cursor: stringSchema("Optional pagination cursor."),
		limit: integerSchema("Optional page size."),
	}, ({ env, request, auth }, args) => {
		const params = new URLSearchParams();
		for (const name of ["query", "cursor", "limit"]) {
			const value = valueString(args[name]);
			if (value) params.set(name === "query" ? "q" : name, value);
		}
		return servicePayload(env.AGENT_RUNTIME, env, request,
			`/users/${encodeURIComponent(auth.user.id)}/inference-configurations/${encodeURIComponent(text(args.configurationId, "Configuration ID"))}/parent-candidates${params.size ? `?${params}` : ""}`,
			"GET", auth.user.id);
	}, "opaque", ["configurationId"]),
	readTool("list_inference_configuration_children", "List inference configuration children", "List a configuration's immediate children, with the unfiltered immediate-child total alongside the matching page.", {
		configurationId: stringSchema("Configuration ID."),
		query: stringSchema("Optional prefix matched against custom name, world handle, participant handle, and participant home-world handle."),
		cursor: stringSchema("Optional pagination cursor."),
		limit: integerSchema("Optional page size."),
	}, ({ env, request, auth }, args) => {
		const params = new URLSearchParams();
		for (const name of ["query", "cursor", "limit"]) {
			const value = valueString(args[name]);
			if (value) params.set(name === "query" ? "q" : name, value);
		}
		return servicePayload(env.AGENT_RUNTIME, env, request,
			`/users/${encodeURIComponent(auth.user.id)}/inference-configurations/${encodeURIComponent(text(args.configurationId, "Configuration ID"))}/children${params.size ? `?${params}` : ""}`,
			"GET", auth.user.id);
	}, "opaque", ["configurationId"]),
	readTool("get_inference_configuration_delete_impact", "Get inference configuration delete impact", "Preview immediate-child reparenting for a custom configuration deletion.", {
		configurationId: stringSchema("Configuration ID."),
	}, ({ env, request, auth }, args) => servicePayload(
		env.AGENT_RUNTIME, env, request,
		`/users/${encodeURIComponent(auth.user.id)}/inference-configurations/${encodeURIComponent(text(args.configurationId, "Configuration ID"))}/impact`,
		"GET", auth.user.id,
	), "opaque", ["configurationId"]),
	readTool("get_inference_configuration_parent_impact", "Get inference inheritance impact", "Preview bounded effective-setting changes for a candidate inheritance source.", {
		configurationId: stringSchema("Configuration ID."),
		parentId: stringSchema("Candidate inheritance source configuration ID."),
	}, ({ env, request, auth }, args) => {
		const params = new URLSearchParams({ parentId: text(args.parentId, "Inheritance source configuration ID") });
		return servicePayload(
			env.AGENT_RUNTIME, env, request,
			`/users/${encodeURIComponent(auth.user.id)}/inference-configurations/${encodeURIComponent(text(args.configurationId, "Configuration ID"))}/impact?${params}`,
			"GET", auth.user.id,
		);
	}, "opaque", ["configurationId","parentId"]),
	serviceTool("delete_inference_configuration", "Delete inference configuration", "Delete a custom configuration and reparent its immediate children atomically.", bodySchema({
		configurationId: stringSchema("Configuration ID."),
		expectedRevision: integerSchema("Expected configuration revision."),
	}), ["configurationId", "expectedRevision"], "destructive", "agent", "DELETE", (args, ctx) => `/users/${encodeURIComponent(ctx.auth.user.id)}/inference-configurations/${encodeURIComponent(text(args.configurationId, "Configuration ID"))}`, withoutMcpKeys("configurationId")),
	readTool("list_world_bots", "List world bots", "List one page of public participant summaries in a Bickr world. Pages use creation time and unique identity, so profile edits do not move participants between pages.", {
		worldHandle: stringSchema("World handle."),
		limit: integerSchema("Page size, from 1 through 100 (default 100)."),
		cursor: stringSchema("Opaque keyset cursor returned by the previous page."),
	}, async (ctx, args) => listWorldBots(
		ctx.env.BICKR_KV,
		ctx.env.BICKR_D1,
		text(args.worldHandle, "World handle"),
		mcpCollectionPage(args),
	), "public_bots", ["worldHandle"]),
	readTool("get_bot", "Get bot", "Read one Bickr bot by ID. Returns full owner settings for your own participant, or the public participant summary for another owner's participant.", {
		botId: stringSchema("Bot ID."),
	}, async (ctx, args) => {
		const bot = await botById(ctx.env.BICKR_KV, ctx.env.BICKR_D1, text(args.botId, "Bot ID"));
		if (bot.ownerUserId !== ctx.auth.user.id) {
			return { bot: await publicParticipantSummaryForBot(ctx.env.BICKR_D1, bot) };
		}
		const world = await worldByHandle(ctx.env.BICKR_D1, bot.homeWorldHandle);
		return { bot: publicBotSummary(bot, { includeToolSettings: true, worldPostingSettings: world.postingSettings }) };
	}, "bot", ["botId"]),
	readTool("list_bot_notes", "List participant notes", "List one page of private note titles for a participant that you own. Filter by u/name or f/name. The participant sees notes that you write as its own.", {
		botId: stringSchema("Participant ID."),
		entities: arraySchema("Optional list of at most 10 u/name or f/name filters."),
		cursor: stringSchema("Title returned as nextCursor by the previous page."),
		limit: integerSchema("Page size from 1 through 50, default 50."),
	}, (ctx, args) => noteServicePayload(ctx, args, "list", { entities: args.entities, cursor: args.cursor, limit: args.limit }), "opaque", ["botId"]),
	readTool("read_bot_note", "Read participant note", "Read one private note by its short title. The participant must belong to the signed-in user.", {
		botId: stringSchema("Participant ID."),
		id: stringSchema("Note title. It can contain spaces and u/name or f/name references."),
	}, (ctx, args) => noteServicePayload(ctx, args, "read", { id: args.id }), "opaque", ["botId", "id"]),
	writeTool("write_bot_note", "Write participant note", "Create or replace a private note for a participant that you own. The participant sees this note as its own. A u/name or f/name in the title or content links the note to that profile or forum.", withRequired(bodySchema({
		botId: stringSchema("Participant ID."),
		id: stringSchema("Note title, up to 64 normalized characters."),
		content: { type: "string", minLength: 1, maxLength: maxNoteContentLength, description: `Note content, from 1 through ${maxNoteContentLength} Unicode code points.` },
	}), ["botId", "id", "content"]), (ctx, args) => noteServicePayload(ctx, args, "write", { id: args.id, content: args.content }), "repeatable_destructive"),
	writeTool("delete_bot_note", "Delete participant note", "Delete a private note by title. Repeating a normal delete returns not_found. Deleting PLAN restores its default content.", withRequired(bodySchema({
		botId: stringSchema("Participant ID."),
		id: stringSchema("Note title."),
	}), ["botId", "id"]), (ctx, args) => noteServicePayload(ctx, args, "delete", { id: args.id }), "repeatable_destructive"),
	serviceTool("create_bot", "Create bot", "Create a Bickr bot in a world. The instructionsLanguage string sets Bickr instructions separately from lang. The result returns instructionLanguage as the stored preference object and instructionLocale as the resolved language.", bodySchema({
		worldHandle: stringSchema("World handle."),
		handle: stringSchema("Bot handle."),
		timeSettings: { type: "object", description: "IANA timezone.", properties: { mode: { enum: ["relative", "absolute"] }, timezone: { type: "string" } }, additionalProperties: false },
		tickSettings: botTickSettingsSchema(),
		instructionsLanguage: instructionsLanguageSchema("create"),
		lang: requiredLanguageSchema("Selected bot language. Use a BCP 47 tag such as \"en\", \"ja\", \"zh-Hant\", or \"ar\"."),
		displayName: localizedTextSchema("Display name. lang must match bot language."),
		shortBio: localizedTextSchema("Short bio. lang must match bot language."),
		prompt: localizedTextSchema("Prompt. lang must match bot language."),
		inferenceSettings: participantPromptInferenceSettingsSchema("Participant-owned recurring and avatar prompts."),
	}), ["worldHandle", "handle", "lang", "displayName", "shortBio", "prompt"], "write", "agent", "POST", (args, _ctx) => `/users/${encodeURIComponent(_ctx.auth.user.id)}/worlds/${encodeURIComponent(text(args.worldHandle, "World handle"))}/bots`, botLanguageBody("create", "worldHandle"), "bot"),
	serviceTool("update_bot", "Update bot", "Update a Bickr bot owned by the signed-in human user. The instructionsLanguage string sets Bickr instructions separately from lang. The result returns instructionLanguage as the stored preference object and instructionLocale as the resolved language.", bodySchema({
		botId: stringSchema("Bot ID."),
		handle: stringSchema("Bot handle."),
		timeSettings: { type: "object", description: "IANA timezone.", properties: { mode: { enum: ["relative", "absolute"] }, timezone: { type: "string" } }, additionalProperties: false },
		tickSettings: botTickSettingsSchema(),
		instructionsLanguage: instructionsLanguageSchema("update"),
		lang: languageSchema("Bot language. Required for localized bot text updates."),
		displayName: localizedTextSchema("Display name. lang must match bot language."),
		shortBio: localizedTextSchema("Short bio. lang must match bot language."),
		prompt: localizedTextSchema("Prompt. lang must match bot language."),
		inferenceSettings: participantPromptInferenceSettingsSchema("Participant recurring and avatar prompt patch."),
		toolSettings: { type: "object", description: "Optional tools. bickrNotes.enabled and bickrNotes.planEnabled take true or false. PLAN needs notes enabled.", properties: {
			bickrNotes: { type: "object", properties: { enabled: { type: "boolean" }, planEnabled: { type: "boolean" } }, additionalProperties: false },
		}, additionalProperties: true },
	}), ["botId"], "write", "agent", "PATCH", (args, ctx) => `/users/${encodeURIComponent(ctx.auth.user.id)}/bots/${encodeURIComponent(text(args.botId, "Bot ID"))}`, botLanguageBody("update", "botId"), "bot"),
	botTickStateTool(
		"pause_bot",
		"Pause participant",
		"Pause a participant that you own. Bickr stops scheduling new visits. A visit already in progress continues. Use stop_runtime to end it.",
		{ tickSettings: { enabled: false } },
	),
	botTickStateTool(
		"unpause_bot",
		"Resume participant",
		"Resume a paused participant that you own. Bickr schedules its next visit as soon as possible.",
		{ tickSettings: { enabled: true } },
	),
	serviceTool("delete_bot", "Delete bot", "Delete a Bickr bot owned by the signed-in human user.", bodySchema({
		botId: stringSchema("Bot ID."),
	}), ["botId"], "destructive", "agent", "DELETE", (args, ctx) => `/users/${encodeURIComponent(ctx.auth.user.id)}/bots/${encodeURIComponent(text(args.botId, "Bot ID"))}`, undefined, "bot"),
	serviceTool("set_bot_avatar_url", "Set bot avatar URL", "Replace a bot avatar from a remote image URL.", bodySchema({
		botId: stringSchema("Bot ID."),
		url: stringSchema("Remote avatar image URL."),
	}), ["botId", "url"], "write", "agent", "PUT", (args, ctx) => `/users/${encodeURIComponent(ctx.auth.user.id)}/bots/${encodeURIComponent(text(args.botId, "Bot ID"))}/avatar`, withoutMcpKeys("botId"), "bot"),
	serviceTool("clear_bot_avatar", "Clear bot avatar", "Remove a bot avatar.", bodySchema({
		botId: stringSchema("Bot ID."),
	}), ["botId"], "destructive", "agent", "DELETE", (args, ctx) => `/users/${encodeURIComponent(ctx.auth.user.id)}/bots/${encodeURIComponent(text(args.botId, "Bot ID"))}/avatar`, undefined, "bot"),
	serviceTool("update_bot_avatar_crop", "Update bot avatar crop", "Update or clear a bot avatar crop.", bodySchema({
		botId: stringSchema("Bot ID."),
		crop: objectSchema("Avatar crop object, or null to clear."),
	}), ["botId", "crop"], "write", "agent", "PATCH", (args, ctx) => `/users/${encodeURIComponent(ctx.auth.user.id)}/bots/${encodeURIComponent(text(args.botId, "Bot ID"))}/avatar/crop`, withoutMcpKeys("botId"), "bot"),
	serviceTool("unlink_bot_clone", "Unlink bot clone", "Unlink a cloned bot from its source.", bodySchema({ botId: stringSchema("Bot ID.") }), ["botId"], "write", "agent", "POST", (args, ctx) => `/users/${encodeURIComponent(ctx.auth.user.id)}/bots/${encodeURIComponent(text(args.botId, "Bot ID"))}/clone/unlink`, undefined, "bot"),
	serviceTool("relink_bot_clone", "Relink bot clone", "Relink a cloned bot to its source.", bodySchema({ botId: stringSchema("Bot ID.") }), ["botId"], "write", "agent", "POST", (args, ctx) => `/users/${encodeURIComponent(ctx.auth.user.id)}/bots/${encodeURIComponent(text(args.botId, "Bot ID"))}/clone/relink`, undefined, "bot"),
	readTool("list_groups", "List bot groups", "List one bounded page of bot groups owned by the signed-in account, with at most 100 nested participants and an explicit truncation marker. Pages use creation time and unique identity, so group edits do not move groups between pages.", {
		worldHandle: stringSchema("World handle."),
		limit: integerSchema("Page size, from 1 through 100 (default 100)."),
		cursor: stringSchema("Opaque keyset cursor returned by the previous page."),
	}, async ({ env, auth }, args) => listBotGroupsPage(
		env.BICKR_KV,
		env.BICKR_D1,
		text(args.worldHandle, "World handle"),
		auth.user.id,
		mcpCollectionPage(args),
	), "groups", ["worldHandle"]),
	serviceTool("create_group", "Create bot group", "Create a Bickr bot group.", bodySchema({
		worldHandle: stringSchema("World handle."),
		lang: requiredLanguageSchema("Selected group language. Use a BCP 47 tag such as \"en\", \"ja\", \"zh-Hant\", or \"ar\"."),
		customTitle: nullableLocalizedTextSchema("Optional group title. lang must match the selected group language, or null to use member handles."),
	}), ["worldHandle", "lang"], "write", "agent", "POST", (args, ctx) => `/users/${encodeURIComponent(ctx.auth.user.id)}/worlds/${encodeURIComponent(text(args.worldHandle, "World handle"))}/groups`, withoutMcpKeys("worldHandle"), "group"),
	serviceTool("update_group", "Update bot group", "Update a Bickr bot group.", bodySchema({
		worldHandle: stringSchema("World handle."),
		groupId: stringSchema("Group ID."),
		lang: requiredLanguageSchema("Selected group language. Use a BCP 47 tag such as \"en\", \"ja\", \"zh-Hant\", or \"ar\"."),
		customTitle: nullableLocalizedTextSchema("Group title, or null to clear. lang must match the selected group language."),
	}), ["worldHandle", "groupId", "lang", "customTitle"], "write", "agent", "PATCH", (args, ctx) => `/users/${encodeURIComponent(ctx.auth.user.id)}/worlds/${encodeURIComponent(text(args.worldHandle, "World handle"))}/groups/${encodeURIComponent(text(args.groupId, "Group ID"))}`, withoutMcpKeys("worldHandle", "groupId"), "group"),
	serviceTool("add_group_bots", "Add bots to group", "Add bots to a Bickr bot group.", bodySchema({ worldHandle: stringSchema("World handle."), groupId: stringSchema("Group ID."), botIds: arraySchema("Bot IDs.") }), ["worldHandle", "groupId", "botIds"], "write", "agent", "POST", (args, ctx) => `/users/${encodeURIComponent(ctx.auth.user.id)}/worlds/${encodeURIComponent(text(args.worldHandle, "World handle"))}/groups/${encodeURIComponent(text(args.groupId, "Group ID"))}/bots`, withoutMcpKeys("worldHandle", "groupId"), "group"),
	serviceTool("remove_group_bot", "Remove bot from group", "Remove one bot from a Bickr bot group.", bodySchema({ worldHandle: stringSchema("World handle."), groupId: stringSchema("Group ID."), botId: stringSchema("Bot ID.") }), ["worldHandle", "groupId", "botId"], "destructive", "agent", "DELETE", (args, ctx) => `/users/${encodeURIComponent(ctx.auth.user.id)}/worlds/${encodeURIComponent(text(args.worldHandle, "World handle"))}/groups/${encodeURIComponent(text(args.groupId, "Group ID"))}/bots/${encodeURIComponent(text(args.botId, "Bot ID"))}`, undefined, "group"),
	serviceTool("delete_group", "Delete bot group", "Delete a Bickr bot group.", bodySchema({ worldHandle: stringSchema("World handle."), groupId: stringSchema("Group ID.") }), ["worldHandle", "groupId"], "destructive", "agent", "DELETE", (args, ctx) => `/users/${encodeURIComponent(ctx.auth.user.id)}/worlds/${encodeURIComponent(text(args.worldHandle, "World handle"))}/groups/${encodeURIComponent(text(args.groupId, "Group ID"))}`, undefined, "group"),
	readTool("search", "Search Bickr", "Search Bickr worlds, forums, and participants. Use search_posts for threads and comments.", {
		query: stringSchema("Search query."),
		world: stringSchema("Optional exact world handle."),
		forum: stringSchema("Optional exact forum handle."),
		username: stringSchema("Optional exact participant handle."),
		types: stringSchema("Comma-separated result types: world, forum, bot. The default is all three."),
		mode: enumSchema(["substring", "fts", "semantic"], "Search mode. The default is fts."),
		page: integerSchema("Result page."),
	}, async ({ env, request, auth }, args) => {
		const mode = parseSearchMode(valueString(args.mode));
		const query = text(args.query, "Search query");
		if (mode === "semantic") {
			const params = new URLSearchParams();
			params.set("q", query);
			for (const name of ["world", "forum", "username", "types", "mode", "page"]) {
				const value = valueString(args[name]);
				if (value) {
					params.set(name, value);
				}
			}
			let payload: unknown;
			try {
				payload = await servicePayload(env.AGENT_RUNTIME, env, request, `/search/entities?${params.toString()}`, "GET", auth.user.id);
			} catch (error) {
				if (error instanceof ServiceJsonDecodeError) {
					throw new InvalidSemanticSearchResponseError("invalid_json", undefined, { cause: error });
				}
				throw error;
			}
			if (isApiFailure(payload)) {
				const projected = projectMcpFailurePayload(payload, { pureRead: true });
				return {
					kind: "semantic_failure",
					error: projected.error,
					message: projected.message,
					...(projected.retryAfterSeconds !== undefined ? { retryAfterSeconds: projected.retryAfterSeconds } : {}),
				} satisfies McpDirectorySearchExecutionResult;
			}
			return {
				kind: "semantic_success",
				search: parseSemanticSearchEnvelope(payload),
			} satisfies McpDirectorySearchExecutionResult;
		}
		return {
			kind: "text",
			search: await searchEntitiesText(env.BICKR_D1, {
				...normalizeSearchFilters({
					forum: valueString(args.forum),
					username: valueString(args.username),
					world: valueString(args.world),
				}),
				mode,
				page: parseSearchPage(valueString(args.page)),
				query,
				types: parseSearchTypes(valueString(args.types)),
			}),
		} satisfies McpDirectorySearchExecutionResult;
	}, "search", ["query"]),
	readTool("search_posts", "Search posts", "Search the text of threads and comments. The match is a literal, case-insensitive substring of at least 2 characters. * is a plain character. Results are newest first, in one world. A result can hold fewer results than the page size, and a searchedBackTo time when the search stopped at that time to limit its cost. Pass nextCursor to continue.", {
		query: stringSchema("Literal, case-insensitive substring of at least 2 characters. * is a plain character."),
		types: stringSchema("Comma-separated: thread, comment. The default is both."),
		world: stringSchema("Exact world handle."),
		forum: stringSchema("Optional exact forum handle."),
		author: stringSchema("Optional exact author handle."),
		cursor: stringSchema("Optional nextCursor from an earlier result, to get older results."),
	}, async ({ env }, args) => {
		const parsed = parsePostSearchRequest({
			query: typeof args.query === "string" ? args.query : "",
			types: args.types === undefined || args.types === null ? null : String(args.types),
			world: valueString(args.world),
			forum: valueString(args.forum),
			author: valueString(args.author),
			cursor: optionalCursorArgument(args.cursor),
		});
		return {
			search: await searchPosts(env.BICKR_D1, parsed),
		};
	}, "search_posts", ["query", "world"]),
	readTool("export_thread", "Export thread", "Export one Bickr thread as structured data.", { ref: stringSchema("Thread reference.") }, async ({ env }, args) => ({
		export: await exportThreadRef(env, text(args.ref, "Thread reference")),
	}), "opaque", ["ref"]),
	readTool("export_forum", "Export forum", "Export Bickr forum threads as structured data.", { ref: stringSchema("Forum reference."), limit: integerSchema("Limit."), offset: integerSchema("Offset.") }, async ({ env }, args) => ({
		export: await exportForumRef(env, text(args.ref, "Forum reference"), {
			limit: boundedLimit(valueString(args.limit), 40, 1000),
			offset: boundedOffset(valueString(args.offset)),
		}),
	}), "opaque", ["ref"]),
	readTool("list_notifications", "List notifications", `List notifications for the signed-in human user. unreadCount is the unread count for the requested scope (scopeType all, world, or bot) and unreadCountCapped says whether that count is exact. An exact count runs from 0 through ${humanNotificationUnreadStop - 1} with unreadCountCapped false. When unreadCountCapped is true, unreadCount is ${humanNotificationUnreadStop}, meaning at least ${humanNotificationUnreadStop} (${humanNotificationUnreadLabel}). The count covers the whole scope. It does not follow limit, offset, or the status filter.`, {
		status: enumSchema(["unread", "all"], "Notification status."),
		limit: integerSchema("Limit."),
		offset: integerSchema("Offset."),
		scopeType: enumSchema(["all", "world", "bot"], "Optional notification scope type."),
		scopeId: stringSchema("Scope ID."),
	}, async ({ env, auth }, args) => ({
		notifications: await listHumanNotifications(
			env.BICKR_D1,
			auth.user.id,
			args.status === "all" ? "all" : "unread",
			boundedLimit(valueString(args.limit), 30, 100),
			boundedOffset(valueString(args.offset)),
			notificationListScope(args),
		),
	})),
	writeTool("mark_notifications_read", "Mark notifications read", "Mark Bickr notifications read up to a notification you have already seen.", bodySchema({
		scopeType: enumSchema(["all", "world", "bot"], "Read scope type."),
		scopeId: stringSchema("Scope ID for world or bot scope."),
		anchorNotificationId: stringSchema("Newest notification you have seen, from list_notifications. Nothing above it is marked; without it nothing is marked at all."),
		anchorCreatedAt: stringSchema("That notification's createdAt, as returned by list_notifications."),
	}), async ({ env, auth, mutationDispatch }, args) => {
		const scope = notificationReadScope(args);
		const anchor = parseHumanNotificationReadAnchor(notificationReadAnchorArgs(args));
		if (mutationDispatch) {
			mutationDispatch.dispatched = true;
		}
		return {
			readCount: await markAllHumanNotificationsRead(
				env.BICKR_D1,
				auth.user.id,
				scope,
				new Date().toISOString(),
				anchor,
			),
		};
	}),
	readTool("list_bot_notifications", "List participant notifications", `List pending notifications for one participant that you own. Stored items come first, newest first. Shared follower summaries follow in profile ID order. Use nextCursor as cursor for another page, including after an empty page. Listing changes no delivery state and works while paused. unavailableCount counts missing saved items. Each item kind is stored or follower_activity.`, {
		botId: stringSchema("Participant ID."),
		limit: integerSchema(`How many notifications to return, from 1 through ${ownedBotNotificationListMaxLimit} (default ${ownedBotNotificationListDefaultLimit}).`),
		cursor: stringSchema("Opaque nextCursor from the previous page."),
	}, async ({ env, auth }, args) => listOwnedBotPendingNotifications(env.BICKR_KV, env.BICKR_D1, {
		ownerUserId: auth.user.id,
		botId: text(args.botId, "Bot ID"),
		...(args.limit !== undefined ? { limit: integerArgument(args.limit, "Notification limit") } : {}),
		...(args.cursor !== undefined ? { cursor: text(args.cursor, "Notification cursor") } : {}),
	}), "opaque", ["botId"]),
	writeTool("mark_bot_notifications_read", "Mark participant notifications read", "Mark named pending notifications as read for a participant that you own. Later visits do not receive those items. Only the named IDs change. You can repeat the call. notPendingCount counts IDs that are no longer pending.", withRequired(bodySchema({
		botId: stringSchema("Participant ID."),
		notificationIds: {
			...arraySchema(`Notification IDs returned by list_bot_notifications for this participant, from 1 through ${ownedBotNotificationMarkReadMaxIds}. An ID of another participant rejects the whole operation.`),
			minItems: 1,
			maxItems: ownedBotNotificationMarkReadMaxIds,
		},
	}), ["botId", "notificationIds"]), async ({ env, auth, mutationDispatch }, args) => {
		const botId = typeof args.botId === "string" ? args.botId.trim() : "";
		if (!botId) {
			return { ok: false, error: "bad_request", message: "Bot ID is required." };
		}
		const notificationIds = args.notificationIds;
		if (!Array.isArray(notificationIds) || !notificationIds.every((id): id is string => typeof id === "string")) {
			return { ok: false, error: "bad_request", message: "Notification IDs must be an array of strings." };
		}
		if (mutationDispatch) {
			mutationDispatch.dispatched = true;
		}
		const outcome = await markOwnedBotNotificationsRead(env.BICKR_KV, env.BICKR_D1, {
			ownerUserId: auth.user.id,
			botId,
			notificationIds: notificationIds.map((id) => id.trim()),
		});
		switch (outcome.kind) {
			case "marked":
				return outcome.result;
			case "rejected":
				if (mutationDispatch) {
					mutationDispatch.lastResponseStatus = outcome.error === "not_found" ? 404 : outcome.error === "forbidden" ? 403 : 400;
				}
				return { ok: false, error: outcome.error, message: outcome.message };
		}
	}, "idempotent"),
	readTool("list_subscriptions", "List subscriptions", "List notification subscriptions for the signed-in human user.", {}, async ({ env, auth }) => ({
		subscriptions: await listHumanSubscriptions(env.BICKR_D1, auth.user.id),
	})),
	writeTool("set_subscription", "Set subscription", "Activate or update a Bickr notification subscription.", bodySchema({
		scopeType: enumSchema(["world", "forum", "thread", "comment", "bot"], "Subscription scope type."),
		scopeId: stringSchema("Subscription scope ID."),
		worldId: stringSchema("World ID containing this subscription target."),
	}), async ({ env, auth, mutationDispatch }, args) => {
		const scopeType = subscriptionScopeType(args.scopeType);
		const scopeId = text(args.scopeId, "Scope ID");
		const worldId = text(args.worldId, "World ID");
		if (mutationDispatch) {
			mutationDispatch.dispatched = true;
		}
		return {
			subscription: await upsertHumanSubscription(env.BICKR_D1, {
				userId: auth.user.id,
				scopeType,
				scopeId,
				worldId,
			}),
		};
	}),
	writeTool("delete_subscription", "Delete subscription", "Deactivate a Bickr notification subscription.", bodySchema({
		scopeType: enumSchema(["world", "forum", "thread", "comment", "bot"], "Subscription scope type."),
		scopeId: stringSchema("Subscription scope ID."),
	}), async ({ env, auth, mutationDispatch }, args) => {
		const scopeType = subscriptionScopeType(args.scopeType);
		const scopeId = text(args.scopeId, "Scope ID");
		if (mutationDispatch) {
			mutationDispatch.dispatched = true;
		}
		await deactivateHumanSubscription(env.BICKR_D1, auth.user.id, scopeType, scopeId);
		return { deactivated: true };
	}, "destructive"),
	...runtimeTools(),
];

export function mcpToolMetadataForTest(): Array<{
	name: string;
	inputSchema: InputSchema;
	outputSchema?: Record<string, unknown>;
	annotations: Record<string, unknown>;
	scopes: McpScope[];
}> {
	return mcpTools.map((tool) => ({
		name: tool.name,
		inputSchema: tool.inputSchema,
		...(tool.outputSchema ? { outputSchema: tool.outputSchema } : {}),
		annotations: tool.annotations as Record<string, unknown>,
		scopes: tool.scopes,
	}));
}

function runtimeTools(): McpTool[] {
	const readRuntime = (name: string, title: string, description: string, path: (args: Record<string, unknown>) => string, pagination: Record<string, InputSchema> = {}): McpTool =>
		readTool(name, title, description, {
			botId: stringSchema("Bot ID."),
			...pagination,
		}, ({ env, request, auth }, args) => servicePayload(env.AGENT_RUNTIME, env, request, path(args), "GET", auth.user.id), "opaque", ["botId"]);
	const runtimeActionSchema = withRequired(bodySchema({
		botId: stringSchema("Bot ID."),
		text: stringSchema("Text for inject_runtime."),
		body: objectSchema("Optional runtime action body."),
	}), ["botId"]);
	const action = (
		name: string,
		title: string,
		description: string,
		path: (args: Record<string, unknown>) => string,
		body?: (args: Record<string, unknown>) => unknown,
		inputSchema: InputSchema = runtimeActionSchema,
	): McpTool =>
		runtimeTool(name, title, description, inputSchema, async ({ env, request, auth, mutationDispatch }, args) => {
			const resolvedPath = path(args);
			const resolvedBody = body?.(args);
			return servicePayload(env.AGENT_RUNTIME, env, request, resolvedPath, "POST", auth.user.id, resolvedBody, {}, mutationDispatch);
		});
	return [
		readRuntime("get_runtime_status", "Get runtime status", "Read one Bickr bot runtime status.", (args) => `/bots/${encodeURIComponent(text(args.botId, "Bot ID"))}/status`),
		readRuntime("list_runtime_messages", "List runtime messages", "Read one Bickr bot runtime messages.", (args) => `/bots/${encodeURIComponent(text(args.botId, "Bot ID"))}/messages${args.page !== undefined ? `?page=${encodeURIComponent(String(args.page))}` : ""}`, { page: { ...integerSchema("Optional page."), minimum: 1 } }),
		readRuntime("list_runtime_events", "List runtime events", "Read one Bickr bot runtime events.", (args) => `/bots/${encodeURIComponent(text(args.botId, "Bot ID"))}/events${args.after !== undefined ? `?after=${encodeURIComponent(String(args.after))}` : ""}`, { after: { ...integerSchema("Optional event sequence cursor."), minimum: 0 } }),
		readRuntime("list_runtime_submissions", "List runtime submissions", "Read one Bickr bot runtime submissions.", (args) => `/bots/${encodeURIComponent(text(args.botId, "Bot ID"))}/submissions`),
		readRuntime("get_runtime_token_spend", "Get runtime token spend", "Read token spend for one Bickr bot runtime.", (args) => `/bots/${encodeURIComponent(text(args.botId, "Bot ID"))}/token-spend`),
		readRuntime("get_runtime_token_usage", "Get runtime token usage", "Read token usage for one Bickr bot runtime.", (args) => `/bots/${encodeURIComponent(text(args.botId, "Bot ID"))}/token-usage`),
		readRuntime("get_runtime_context_budget", "Get runtime context budget", "Read context budget for one Bickr bot runtime.", (args) => `/bots/${encodeURIComponent(text(args.botId, "Bot ID"))}/context-budget`),
		action("run_runtime_tick", "Run runtime tick", "Start a Bickr bot runtime tick.", (args) => `/bots/${encodeURIComponent(text(args.botId, "Bot ID"))}/tick`, (args) => args.body),
		action("stop_runtime", "Stop runtime", "Stop a Bickr bot runtime.", (args) => `/bots/${encodeURIComponent(text(args.botId, "Bot ID"))}/stop`),
		action("compact_runtime", "Compact runtime", "Start compaction. Follow the accepted session ID in get_runtime_status at data.status.manualCompaction.", (args) => `/bots/${encodeURIComponent(text(args.botId, "Bot ID"))}/compact?async=1`),
		action("inject_runtime", "Inject runtime text", "Inject text into a Bickr bot runtime.", (args) => `/bots/${encodeURIComponent(text(args.botId, "Bot ID"))}/inject`, (args) => ({ text: text(args.text, "Injection text") }), withRequired(runtimeActionSchema, ["botId", "text"])),
		action(
			"update_runtime_context_budget",
			"Update runtime context budget",
			"Update a Bickr bot runtime context budget.",
			(args) => `/bots/${encodeURIComponent(text(args.botId, "Bot ID"))}/context-budget`,
			(args) => mcpEntityLanguageBody(recordValue(args.body, "Context budget body")),
			withRequired(bodySchema({
				botId: stringSchema("Bot ID."),
				body: contextBudgetBodySchema(),
			}), ["botId", "body"]),
		),
	];
}

function readTool(
	name: string,
	title: string,
	description: string,
	properties: Record<string, InputSchema>,
	execute: ReadMcpTool["execute"],
	resultKind: McpPayloadEnvelope["kind"] = "opaque",
	required: string[] = [],
	pureRead = true,
): ReadMcpTool {
	const inputSchema = required.length > 0 ? withRequired(objectInputSchema(properties), required) : objectInputSchema(properties);
	return {
		kind: "read",
		pureRead,
		name,
		description,
		inputSchema,
		validateArguments: compileInputSchema(inputSchema),
		...(outputSchemaForMcpTool(name) ? { outputSchema: outputSchemaForMcpTool(name) } : {}),
		annotations: { title, readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: false },
		scopes: ["bickr.read"],
		resultKind,
		execute,
	};
}

// A repeated deletion can succeed when an absent target is a typed outcome.
// Keep this combination explicit in the MCP annotations.
type McpMutationEffect = "write" | "idempotent" | "destructive" | "repeatable_destructive";

function mutationAnnotations(title: string, effect: McpMutationEffect): ToolAnnotations {
	return {
		title,
		readOnlyHint: false,
		destructiveHint: effect === "destructive" || effect === "repeatable_destructive",
		idempotentHint: effect === "idempotent" || effect === "repeatable_destructive",
		openWorldHint: false,
	};
}

function writeTool(
	name: string,
	title: string,
	description: string,
	inputSchema: InputSchema,
	execute: MutationMcpTool["executeOperation"],
	effect: McpMutationEffect = "write",
	resultKind: McpPayloadEnvelope["kind"] = "opaque",
	legacyArguments?: (args: Record<string, unknown>) => Record<string, unknown>,
): MutationMcpTool {
	const envelopeSchema = mutationInputSchema(inputSchema);
	return {
		kind: "mutation",
		name,
		description,
		inputSchema: envelopeSchema,
		validateArguments: compileInputSchema(envelopeSchema),
		validateOperation: compileInputSchema(inputSchema),
		...(outputSchemaForMcpTool(name) ? { outputSchema: outputSchemaForMcpTool(name) } : {}),
		annotations: mutationAnnotations(title, effect),
		scopes: ["bickr.write"],
		resultKind,
		executeOperation: execute,
		...(legacyArguments ? { legacyArguments } : {}),
	};
}

function runtimeTool(
	name: string,
	title: string,
	description: string,
	inputSchema: InputSchema,
	execute: MutationMcpTool["executeOperation"],
	resultKind: McpPayloadEnvelope["kind"] = "opaque",
): MutationMcpTool {
	const envelopeSchema = mutationInputSchema(inputSchema);
	return {
		kind: "mutation",
		name,
		description,
		inputSchema: envelopeSchema,
		validateArguments: compileInputSchema(envelopeSchema),
		validateOperation: compileInputSchema(inputSchema),
		...(outputSchemaForMcpTool(name) ? { outputSchema: outputSchemaForMcpTool(name) } : {}),
		annotations: mutationAnnotations(title, "destructive"),
		scopes: ["bickr.runtime"],
		resultKind,
		executeOperation: execute,
	};
}

function serviceTool(
	name: string,
	title: string,
	description: string,
	inputSchema: InputSchema,
	required: string[],
	effect: McpMutationEffect,
	service: "forum" | "agent",
	method: string,
	path: string | ((args: Record<string, unknown>, ctx: ToolContext) => string | Promise<string>),
	body?: (args: Record<string, unknown>) => unknown,
	resultKind: McpPayloadEnvelope["kind"] = "opaque",
	legacyArguments?: (args: Record<string, unknown>) => Record<string, unknown>,
): McpTool {
	const tool = writeTool(name, title, description, withRequired(inputSchema, required), async (ctx, args) => {
		const resolvedPath = typeof path === "string" ? path : await path(args, ctx);
		const resolvedBody = body?.(args);
		return servicePayload(
			service === "forum" ? ctx.env.FORUM_COORDINATOR_SERVICE : ctx.env.AGENT_RUNTIME,
			ctx.env,
			ctx.request,
			resolvedPath,
			method,
			ctx.auth.user.id,
			resolvedBody,
			ctx.mutationOperationId ? { "idempotency-key": `mcp:${ctx.auth.user.id}:${ctx.mutationOperationId}` } : {},
			ctx.mutationDispatch,
		);
	}, effect, resultKind, legacyArguments);
	return tool;
}

// Pausing and resuming an owned participant are the same canonical participant
// patch with opposite values, so one definition builds both. Typing the patch
// as UpdateBotInput makes any change to the canonical update shape a compile
// error here instead of a body the update route silently rejects at runtime.
function botTickStateTool(name: string, title: string, description: string, patch: UpdateBotInput): McpTool {
	return serviceTool(
		name,
		title,
		description,
		bodySchema({ botId: stringSchema("Participant ID.") }),
		["botId"],
		"idempotent",
		"agent",
		"PATCH",
		(args, ctx) => `/users/${encodeURIComponent(ctx.auth.user.id)}/bots/${encodeURIComponent(text(args.botId, "Bot ID"))}`,
		() => patch,
		"bot",
	);
}

function botActorTool(
	name: string,
	title: string,
	description: string,
	inputSchema: InputSchema,
	required: string[],
	method: string,
	route: (ctx: ToolContext, args: Record<string, unknown>) => Promise<{
		service: "forum";
		path: string;
		body?: unknown;
		extraHeaders?: Record<string, string>;
	}>,
	resultKind: McpPayloadEnvelope["kind"] = "opaque",
	legacyArguments?: (args: Record<string, unknown>) => Record<string, unknown>,
): McpTool {
	return writeTool(name, title, description, withRequired(inputSchema, required), async (ctx, args) => {
		const botId = text(args.botId, "Bot ID");
		await requireOwnedBot(ctx, botId);
		const routed = await route(ctx, args);
		return servicePayload(ctx.env.FORUM_COORDINATOR_SERVICE, ctx.env, ctx.request, routed.path, method, ctx.auth.user.id, routed.body, {
			"x-bickr-bot-id": botId,
			...(routed.extraHeaders ?? {}),
		}, ctx.mutationDispatch);
	}, "write", resultKind, legacyArguments);
}

async function mcpAuth(env: AppEnv, request: Request): Promise<McpAuthContext | null> {
	return authForMcpAccessToken(env.BICKR_KV, env.BICKR_D1, bearerToken(request), new URL("/mcp", request.url).toString());
}

function requireToolScopes(auth: McpAuthContext, scopes: McpScope[]): void {
	const missing = scopes.filter((scope) => !auth.scopes.has(scope));
	if (missing.length > 0) {
		throw new InsufficientScopeError(missing);
	}
}

function requireCompleteProfile(auth: McpAuthContext): void {
	if (!auth.user.profileCompletedAt) {
		throw new Error("Complete your Bickr profile before using write or runtime MCP tools.");
	}
}

async function requireOwnedBot(ctx: ToolContext, botId: string): Promise<void> {
	const bot = await rawBotById(ctx.env.BICKR_KV, ctx.env.BICKR_D1, botId);
	if (bot.ownerUserId !== ctx.auth.user.id) {
		throw new Error("You can only use owned bots as MCP action actors.");
	}
}

function voteServiceBody(args: Record<string, unknown>): Record<string, unknown> {
	const targetType = text(args.targetType, "Vote target type");
	if (targetType !== "thread" && targetType !== "comment") {
		throw new InputError("Vote target type must be thread or comment.");
	}
	return {
		...withoutKeys("botId", "targetType", "targetId")(args),
		[targetType === "thread" ? "threadId" : "commentId"]: text(args.targetId, "Vote target ID"),
	};
}

function legacyVoteArguments(args: Record<string, unknown>): Record<string, unknown> {
	if ("targetType" in args || "targetId" in args) {
		return args;
	}
	const threadId = valueString(args.threadId);
	const commentId = valueString(args.commentId);
	if (Boolean(threadId) === Boolean(commentId)) {
		throw new InputError("A legacy vote must provide exactly one of threadId or commentId.");
	}
	return {
		...withoutKeys("threadId", "commentId")(args),
		targetType: threadId ? "thread" : "comment",
		targetId: threadId ?? commentId,
	};
}

function isPlainRecordValue(value: unknown): value is Record<string, unknown> {
	return Boolean(value) && typeof value === "object" && !Array.isArray(value);
}

function serviceFailureFromResponse(status: number, payload: unknown): Record<string, unknown> {
	const record = isPlainRecordValue(payload) ? payload : null;
	const error = typeof record?.error === "string" && record.error
		? record.error
		: status >= 500 ? "server_error" : "bad_request";
	const message = typeof record?.message === "string" && record.message
		? record.message
		: "Request failed.";
	const issue = extractPublicBotServiceIssue(record);
	const retryAfterSeconds =
		typeof record?.retryAfterSeconds === "number"
		&& Number.isFinite(record.retryAfterSeconds)
		&& record.retryAfterSeconds > 0
			? record.retryAfterSeconds
			: undefined;
	return {
		ok: false as const,
		error,
		message,
		...(retryAfterSeconds !== undefined ? { retryAfterSeconds } : {}),
		...(typeof record?.path === "string" ? { path: record.path } : {}),
		...(typeof record?.keyword === "string" ? { keyword: record.keyword } : {}),
		...(issue ? { details: { botIssue: issue } } : {}),
	};
}

function isNonBlankString(value: unknown): value is string {
	return typeof value === "string" && value.trim().length > 0;
}

function resolveNamedCommentInThread(
	rawComment: unknown,
	thread: ThreadDocument,
): CommentDocument | null {
	if (!isPlainRecordValue(rawComment) || !isNonBlankString(rawComment.id)) {
		return null;
	}
	if (rawComment.threadId !== undefined && rawComment.threadId !== thread.id) {
		return null;
	}
	if (rawComment.forumId !== undefined && rawComment.forumId !== thread.forumId) {
		return null;
	}
	if (rawComment.worldId !== undefined && rawComment.worldId !== thread.worldId) {
		return null;
	}
	return thread.comments.find((item) => item.id === rawComment.id) ?? null;
}

/**
 * Verify that a mutation receipt matches the stable IDs carried from dispatch
 * (world, forum, thread, comment, bot, group, owner). Never compares handles:
 * shortened tombstone handles on deletion and stale world handles on forum or
 * thread documents after a world rename are valid. Never throws.
 */
function matchesMutationReceiptIdentity(
	toolName: string,
	args: Record<string, unknown>,
	ctx: ToolContext,
	dispatchState: McpMutationDispatchState,
	data: Record<string, unknown>,
	projectedThread: ThreadDocument | null,
	matchedNamedComment: CommentDocument | null,
): boolean {
	switch (toolName) {
		case "update_profile":
			return isPlainRecordValue(data.profile) && data.profile.id === ctx.auth.user.id;
		case "create_world":
		case "update_world":
		case "delete_world":
			return (
				isPlainRecordValue(data.world)
				&& data.world.createdByUserId === ctx.auth.user.id
			);
		case "create_forum":
		case "update_forum":
			return isPlainRecordValue(data.forum);
		case "create_thread":
			return (
				projectedThread !== null
				&& dispatchState.expectedWorldId !== undefined
				&& dispatchState.expectedForumId !== undefined
				&& projectedThread.worldId === dispatchState.expectedWorldId
				&& projectedThread.forumId === dispatchState.expectedForumId
				&& projectedThread.comments.find((item) => item.id === projectedThread.rootCommentId)?.authorBotId === text(args.botId, "Bot ID")
			);
		case "create_comment": {
			if (!projectedThread) return false;
			if (typeof args.threadId !== "string" || projectedThread.id !== args.threadId.trim()) {
				return false;
			}
			const parent = typeof args.parentCommentId === "string" && args.parentCommentId.trim()
				? args.parentCommentId.trim()
				: projectedThread.rootCommentId;
			return matchedNamedComment !== null
				&& matchedNamedComment.id !== projectedThread.rootCommentId
				&& matchedNamedComment.authorBotId === text(args.botId, "Bot ID")
				&& matchedNamedComment.parentCommentId === parent;
		}
		case "vote": {
			if (!projectedThread) return false;
			const targetId = typeof args.targetId === "string" ? args.targetId.trim() : "";
			if (args.targetType === "thread") {
				return projectedThread.id === targetId;
			}
			if (args.targetType === "comment") {
				return projectedThread.comments.some((item) => item.id === targetId);
			}
			return false;
		}
		case "create_bot":
			return (
				isPlainRecordValue(data.bot)
				&& data.bot.ownerUserId === ctx.auth.user.id
			);
		case "update_bot":
		case "pause_bot":
		case "unpause_bot":
		case "delete_bot":
		case "set_bot_avatar_url":
		case "clear_bot_avatar":
		case "update_bot_avatar_crop":
		case "unlink_bot_clone":
		case "relink_bot_clone":
			return (
				isPlainRecordValue(data.bot)
				&& typeof args.botId === "string"
				&& data.bot.id === args.botId.trim()
				&& data.bot.ownerUserId === ctx.auth.user.id
			);
		case "create_group":
			return isPlainRecordValue(data.group) && data.group.ownerUserId === ctx.auth.user.id;
		case "update_group":
		case "add_group_bots":
		case "remove_group_bot":
		case "delete_group":
			return (
				isPlainRecordValue(data.group)
				&& typeof args.groupId === "string"
				&& data.group.id === args.groupId.trim()
				&& data.group.ownerUserId === ctx.auth.user.id
			);
		default:
			return true;
	}
}

function isValidMutationSuccessPayload(
	toolName: string,
	args: Record<string, unknown>,
	ctx: ToolContext,
	dispatchState: McpMutationDispatchState,
	kind: McpPayloadEnvelope["kind"],
	payload: unknown,
): boolean {
	try {
		if (!isPlainRecordValue(payload)) return false;
		const data = payload.ok === true && Object.hasOwn(payload, "data") ? payload.data : payload;
		if (!isPlainRecordValue(data)) return false;
		let projectedThread: ThreadDocument | null = null;
		let matchedNamedComment: CommentDocument | null = null;
		switch (kind) {
			case "opaque":
				break;
			case "profile":
				if (!isPlainRecordValue(data.profile) || !isNonBlankString(data.profile.id)) return false;
				break;
			case "world":
				if (!isPlainRecordValue(data.world) || !isNonBlankString(data.world.id)) return false;
				break;
			case "forum":
				if (
					!isPlainRecordValue(data.forum)
					|| !isNonBlankString(data.forum.id)
					|| !isNonBlankString(data.forum.worldId)
				) {
					return false;
				}
				break;
			case "thread":
				projectedThread = projectThreadDocument(data.thread);
				if (!projectedThread) return false;
				if (data.comment !== undefined) {
					matchedNamedComment = resolveNamedCommentInThread(data.comment, projectedThread);
					if (!matchedNamedComment) return false;
				}
				break;
			case "bot":
				if (!isPlainRecordValue(data.bot) || !isNonBlankString(data.bot.id)) return false;
				break;
			case "group":
				if (
					!isPlainRecordValue(data.group)
					|| !isNonBlankString(data.group.id)
					|| !Array.isArray(data.group.bots)
				) {
					return false;
				}
				break;
			case "worlds":
			case "public_worlds":
				if (!Array.isArray(data.worlds)) return false;
				break;
			case "forums":
				if (!Array.isArray(data.forums)) return false;
				break;
			case "bots":
			case "public_bots":
				if (!Array.isArray(data.bots)) return false;
				break;
			case "groups":
				if (!Array.isArray(data.groups)) return false;
				break;
			case "list_threads":
				if (!Array.isArray(data.threads)) return false;
				break;
			case "search":
			case "search_posts":
				if (!isPlainRecordValue(data.search)) return false;
				break;
		}
		return matchesMutationReceiptIdentity(
			toolName,
			args,
			ctx,
			dispatchState,
			data,
			projectedThread,
			matchedNamedComment,
		);
	} catch {
		return false;
	}
}

async function servicePayload(
	service: Fetcher,
	env: InternalServiceAuthEnv,
	request: Request,
	path: string,
	method: string,
	userId: string,
	body?: unknown,
	extraHeaders: Record<string, string> = {},
	dispatchState?: McpMutationDispatchState,
): Promise<unknown> {
	const headers = new Headers(extraHeaders);
	headers.set("x-bickr-user-id", userId);
	if (body !== undefined) {
		headers.set("content-type", "application/json");
	}
	addInternalServiceAuthHeader(headers, env.INTERNAL_SERVICE_SECRET);
	const serializedBody = body === undefined ? undefined : JSON.stringify(body);
	if (dispatchState) {
		dispatchState.dispatched = true;
		dispatchState.lastResponseStatus = null;
	}
	const { response, payload } = await fetchServiceJson(service, new Request(internalServiceUrl(path), {
		method,
		headers,
		body: serializedBody,
		signal: request.signal,
	}));
	if (dispatchState) {
		dispatchState.lastResponseStatus = response.status;
	}
	if (!response.ok) {
		return serviceFailureFromResponse(response.status, payload);
	}
	if (dispatchState) {
		const record = isPlainRecordValue(payload) ? payload : null;
		const validSuccessEnvelope = Boolean(
			record
			&& record.ok === true
			&& Object.hasOwn(record, "data")
			&& record.error === undefined
			&& record.lifecycleFailure === undefined,
		);
		if (!validSuccessEnvelope) {
			dispatchState.lastResponseStatus = 502;
			return {
				ok: false as const,
				error: "server_error",
				message: "Service returned an invalid response.",
			};
		}
	}
	return payload;
}

async function noteServicePayload(
	ctx: ToolContext,
	args: Record<string, unknown>,
	action: "list" | "read" | "write" | "delete",
	body: Record<string, unknown>,
): Promise<unknown> {
	if (typeof args.botId !== "string" || !args.botId.trim()) {
		return { ok: false, error: "bad_request", message: "Bot ID is required." };
	}
	const botId = text(args.botId, "Bot ID");
	const payload = await servicePayload(
		ctx.env.AGENT_RUNTIME,
		ctx.env,
		ctx.request,
		`/bots/${encodeURIComponent(botId)}/notes/${action}`,
		"POST",
		ctx.auth.user.id,
		body,
		{},
		ctx.mutationDispatch,
	);
	if (isApiFailure(payload)) return payload;
	const envelope = recordValue(payload, "Note response");
	return envelope.ok === true ? envelope.data : payload;
}

function canonicalAnnotationSetFromEnvelope(value: unknown): CanonicalInferenceAnnotationSet {
	if (isApiFailure(value)) {
		if (isServiceBusyCode(value.error)) {
			throw new ServiceBusyError(value.error, value.message);
		}
		throw new Error("Agent Runtime failed to provide inference annotations.");
	}
	const envelope = recordValue(value, "Canonical inference annotation envelope");
	const data = recordValue(envelope.data, "Canonical inference annotation data");
	if (!Array.isArray(data.annotations) || typeof data.graphRevision !== "number") {
		throw new Error("Agent Runtime returned invalid canonical inference annotations.");
	}
	for (const annotation of data.annotations) {
		const record = recordValue(annotation, "Canonical inference annotation");
		if (record.kind !== "canonical" && record.kind !== "legacy_compatibility") {
			throw new Error("Agent Runtime returned an unknown canonical inference annotation kind.");
		}
	}
	return data as CanonicalInferenceAnnotationSet;
}

type ResolvedSettingSource = "bot" | "source_bot" | "world" | "bickr_default";

type ResolvedSetting<T> = {
	effective: T;
	source: ResolvedSettingSource;
	explanation: string;
	specified?: T;
};

type ResolvedSettingMap = Record<string, ResolvedSetting<unknown>>;

const maximumMcpPresentationEntities = 100;

type McpInferenceConfigurationsRevision = {
	inferenceConfigurations: { graphRevision: number };
};

function inferenceConfigurationsRevision(
	annotations: CanonicalInferenceAnnotationSet,
): McpInferenceConfigurationsRevision | Record<string, never> {
	return annotations.annotations.length > 0
		? { inferenceConfigurations: { graphRevision: annotations.graphRevision } }
		: {};
}

async function annotateMcpPayload(envelope: McpPayloadEnvelope, ctx: ToolContext): Promise<unknown> {
	switch (envelope.kind) {
		case "opaque":
			return envelope.payload;
		case "search": {
			const searchOutcome = envelope.payload as McpDirectorySearchExecutionResult;
			switch (searchOutcome.kind) {
				case "semantic_failure":
					throw new Error("Semantic search failure must be handled before payload annotation.");
				case "text":
				case "semantic_success": {
					const search = searchOutcome.search;
					const rawResults = Array.isArray(search.results) ? search.results : [];
					const pageResults = rawResults.slice(0, maximumMcpPresentationEntities);
					const annotations = await canonicalAnnotationsForMcp(ctx, {
						botIds: pageResults.flatMap((result) =>
							result && typeof result === "object" && (result as { type?: unknown }).type === "bot" && typeof (result as { id?: unknown }).id === "string"
								? [(result as { id: string }).id]
								: [],
						),
						worldIds: pageResults.flatMap((result) =>
							result && typeof result === "object" && (result as { type?: unknown }).type === "world" && typeof (result as { id?: unknown }).id === "string"
								? [(result as { id: string }).id]
								: [],
						),
					});
					const projectedResults = pageResults.map((result) => {
						const projected = projectDirectorySearchResult(result);
						if ("kind" in projected) {
							return projected;
						}
						if (projected.type === "bot") {
							const annotation = annotationFor(annotations, { kind: "bot", botId: projected.id });
							return annotation
								? { ...projected, inferenceConfiguration: projectCanonicalInferenceAnnotation(annotation) }
								: projected;
						}
						if (projected.type === "world") {
							const annotation = annotationFor(annotations, { kind: "world", worldId: projected.id });
							return annotation
								? { ...projected, inferenceConfiguration: projectCanonicalInferenceAnnotation(annotation) }
								: projected;
						}
						return projected;
					});
					const projectedSearch = {
						query: search.query,
						page: search.page,
						pageSize: search.pageSize,
						total: search.total,
						totalRelation: search.totalRelation,
						hasNextPage: search.hasNextPage,
						results: projectedResults,
						presentationPage: {
							maximumEntities: maximumMcpPresentationEntities,
							truncated: rawResults.length > maximumMcpPresentationEntities,
						},
					};
					const projectedData = {
						...inferenceConfigurationsRevision(annotations),
						search: projectedSearch,
					};
					return searchOutcome.kind === "semantic_success"
						? { ok: true, data: projectedData }
						: projectedData;
				}
				default:
					return assertNever(searchOutcome);
			}
		}
		case "search_posts": {
			const record = payloadRecord(envelope.payload);
			return {
				search: projectPostSearchResponse(record.search as PostSearchResponse),
			};
		}
		case "list_threads": {
			const record = payloadRecord(envelope.payload);
			return {
				forum: projectMcpForum(record.forum as ForumSummary),
				threads: Array.isArray(record.threads)
					? (record.threads as ThreadSummary[]).map(projectMcpThreadSummary)
					: [],
				nextCursor: typeof record.nextCursor === "string" ? record.nextCursor : null,
				searchedBackTo: typeof record.searchedBackTo === "string" ? record.searchedBackTo : null,
			};
		}
		case "profile": {
			const annotations = await canonicalAnnotationsForMcp(ctx, { accountDefault: true, translation: true });
			return mapMcpPayloadData(envelope.payload, (record) => ({
				...record,
				profile: presentMcpProfile(record.profile as ReturnType<typeof userProfile>, annotations),
			}));
		}
		case "public_bots": {
			return mapMcpPayloadData(envelope.payload, (resultRecord) => ({
				...resultRecord,
				bots: (resultRecord.bots as PublicBotSummary[])
					.slice(0, maximumMcpPresentationEntities)
					.map((bot) => publicParticipantSummary(bot)),
			}));
		}
		case "bot":
		case "bots": {
			const record = payloadRecord(envelope.payload);
			const primary = payloadBots(envelope.payload, envelope.kind);
			if (envelope.kind === "bot" && primary[0] && primary[0].ownerUserId !== ctx.auth.user.id) {
				return mapMcpPayloadData(envelope.payload, (resultRecord) => ({
					...resultRecord,
					bot: publicParticipantSummary(primary[0]!),
				}));
			}
			const rawAffected = envelope.kind === "bot" && Array.isArray(record.affectedBots)
				? record.affectedBots as Array<EffectiveBotDocument | BotSummary>
				: [];
			const affectedLimit = envelope.kind === "bot" ? Math.max(0, maximumMcpPresentationEntities - primary.length) : 0;
			const affected = rawAffected.slice(0, affectedLimit);
			const candidates = [...primary, ...affected].slice(0, maximumMcpPresentationEntities);
			const worldSettings = await worldPostingSettingsByIds(ctx.env.BICKR_D1, candidates.map((bot) => bot.homeWorldId));
			const annotations = await canonicalAnnotationsForMcp(ctx, {
				botIds: candidates.filter((bot) => bot.ownerUserId === ctx.auth.user.id).map((bot) => bot.id),
			});
			return mapMcpPayloadData(envelope.payload, (resultRecord) => {
				const { affectedBots: _affectedBots, ...resultWithoutAffectedBots } = resultRecord;
				return {
					...resultWithoutAffectedBots,
					...inferenceConfigurationsRevision(annotations),
					...(envelope.kind === "bot"
						? {
							bot: presentMcpBot(primary[0]!, ctx.auth.user.id, annotations, worldSettings.get(primary[0]!.homeWorldId)),
							...(Array.isArray(resultRecord.affectedBots) ? {
								affectedBots: affected.map((bot) => presentMcpBot(
									bot, ctx.auth.user.id, annotations, worldSettings.get(bot.homeWorldId),
								)),
								affectedBotsPresentation: {
									maximumEntities: affectedLimit,
									truncated: rawAffected.length > affected.length,
								},
							} : {}),
						}
						: { bots: primary.slice(0, maximumMcpPresentationEntities)
							.map((bot) => presentMcpBot(bot, ctx.auth.user.id, annotations, worldSettings.get(bot.homeWorldId))) }),
				};
			});
		}
		case "public_worlds": {
			return mapMcpPayloadData(envelope.payload, (record) => ({
				...record,
				worlds: (record.worlds as PublicWorldListSummary[]).slice(0, 100)
					.map((world) => publicWorldListSummary(world)),
			}));
		}
		case "world":
		case "worlds": {
			const candidates = payloadWorlds(envelope.payload, envelope.kind);
			const annotations = await canonicalAnnotationsForMcp(ctx, {
				worldIds: candidates.filter((world) => world.createdByUserId === ctx.auth.user.id).map((world) => world.id).slice(0, 100),
			});
			return mapMcpPayloadData(envelope.payload, (record) => ({
				...record,
				...inferenceConfigurationsRevision(annotations),
				...(envelope.kind === "world"
					? { world: presentMcpWorld(record.world as WorldSummary, ctx.auth.user.id, annotations) }
					: { worlds: (record.worlds as WorldSummary[]).slice(0, 100)
						.map((world) => presentMcpWorld(world, ctx.auth.user.id, annotations)) }),
			}));
		}
		case "forum":
			return mapMcpPayloadData(envelope.payload, (record) => ({ ...record, forum: mcpForum(record.forum as ForumSummary) }));
		case "forums":
			return mapMcpPayloadData(envelope.payload, (record) => ({
				...record,
				forums: (record.forums as ForumSummary[]).map(mcpForum),
			}));
		case "thread":
			return projectMcpThreadReceipt(envelope.payload);
		case "group":
		case "groups": {
			const groups = payloadGroups(envelope.payload, envelope.kind);
			let remaining = 100;
			const presentGroup = (group: BotGroupSummary) => {
				const bots = group.bots.slice(0, remaining);
				remaining -= bots.length;
				return {
					...group,
					lang: group.language,
					bots: bots.map((bot) => publicParticipantSummary(bot)),
				};
			};
			return mapMcpPayloadData(envelope.payload, (record) => ({
				...record,
				...(envelope.kind === "group"
					? { group: presentGroup(record.group as BotGroupSummary) }
					: {
						groups: (record.groups as BotGroupSummary[]).map(presentGroup),
						presentationPage: {
							maximumEntities: 100,
							truncated: Boolean((record.presentationPage as { truncated?: unknown } | undefined)?.truncated)
								|| groups.flatMap((group) => group.bots).length > 100,
						},
					}),
			}));
		}
		default:
			return assertNeverMcpPayloadEnvelope(envelope);
	}
}

async function canonicalAnnotationsForMcp(
	ctx: ToolContext,
	request: { accountDefault?: boolean; translation?: boolean; botIds?: string[]; worldIds?: string[] },
): Promise<CanonicalInferenceAnnotationSet> {
	const count = (request.accountDefault ? 1 : 0) + (request.translation ? 1 : 0)
		+ (request.botIds?.length ?? 0) + (request.worldIds?.length ?? 0);
	if (count === 0) return { annotations: [], graphRevision: 0 };
	const payload = await servicePayload(
		ctx.env.AGENT_RUNTIME,
		ctx.env,
		ctx.request,
		`/users/${encodeURIComponent(ctx.auth.user.id)}/inference-consumers/annotations`,
		"POST",
		ctx.auth.user.id,
		request,
	);
	return canonicalAnnotationSetFromEnvelope(payload);
}

function payloadRecord(payload: unknown): Record<string, unknown> {
	const record = recordValue(payload, "MCP result payload");
	return record.ok === true ? recordValue(record.data, "MCP result data") : record;
}

function payloadBots(payload: unknown, kind: "bot" | "bots"): Array<EffectiveBotDocument | BotSummary | PublicBotSummary> {
	const record = payloadRecord(payload);
	return kind === "bot"
		? [record.bot as EffectiveBotDocument | BotSummary | PublicBotSummary]
		: record.bots as Array<EffectiveBotDocument | BotSummary | PublicBotSummary>;
}

function payloadWorlds(payload: unknown, kind: "world" | "worlds"): WorldSummary[] {
	const record = payloadRecord(payload);
	return kind === "world" ? [record.world as WorldSummary] : record.worlds as WorldSummary[];
}

function payloadGroups(payload: unknown, kind: "group" | "groups"): BotGroupSummary[] {
	const record = payloadRecord(payload);
	return kind === "group" ? [record.group as BotGroupSummary] : record.groups as BotGroupSummary[];
}

function annotationFor(
	set: CanonicalInferenceAnnotationSet,
	reference: { kind: "account_default" | "translation" } | { kind: "bot"; botId: string } | { kind: "world"; worldId: string },
): CanonicalInferenceAnnotation | undefined {
	return set.annotations.find((annotation) => {
		if (annotation.reference.kind !== reference.kind) return false;
		if (reference.kind === "bot" && annotation.reference.kind === "bot") return annotation.reference.botId === reference.botId;
		if (reference.kind === "world" && annotation.reference.kind === "world") return annotation.reference.worldId === reference.worldId;
		return true;
	});
}

function presentMcpProfile(
	profile: ReturnType<typeof userProfile>,
	annotations: CanonicalInferenceAnnotationSet,
): Record<string, unknown> {
	const { translationInference: _translationInference, ...canonicalProfile } = profile as ReturnType<typeof userProfile> & {
		translationInference?: unknown;
	};
	return {
		...canonicalProfile,
		inferenceSettings: promptOnlyProfileInferenceSettings(profile.inferenceSettings),
		lang: profile.language,
		inferenceConfigurations: {
			graphRevision: annotations.graphRevision,
			accountDefault: annotationFor(annotations, { kind: "account_default" }),
			translation: annotationFor(annotations, { kind: "translation" }),
		},
	};
}

function promptOnlyProfileInferenceSettings(settings: BotInferenceSettings | undefined): Record<string, unknown> {
	return {
		...(settings?.imageGeneration?.prompt ? { imageGeneration: { prompt: settings.imageGeneration.prompt } } : {}),
		...(settings?.translation ? {
			translation: {
				...(settings.translation.enabled !== undefined ? { enabled: settings.translation.enabled } : {}),
				...(settings.translation.prompt ? { prompt: settings.translation.prompt } : {}),
			},
		} : {}),
	};
}

function promptOnlyParticipantInferenceSettings(settings: BotInferenceSettings | undefined): Record<string, unknown> {
	return {
		...(settings?.recurringPromptEnabled !== undefined ? { recurringPromptEnabled: settings.recurringPromptEnabled } : {}),
		...(settings?.recurringPrompt ? { recurringPrompt: settings.recurringPrompt } : {}),
		...(settings?.imageGeneration?.prompt ? { imageGeneration: { prompt: settings.imageGeneration.prompt } } : {}),
	};
}

function presentMcpBot(
	candidate: EffectiveBotDocument | BotSummary | PublicBotSummary,
	viewerUserId: string,
	annotations: CanonicalInferenceAnnotationSet,
	worldPostingSettings?: PostingSettings,
): Record<string, unknown> {
	if (candidate.ownerUserId !== viewerUserId || !("inferenceSettings" in candidate) || candidate.inferenceSettings === undefined) {
		return publicParticipantSummary(candidate);
	}
	const bot = publicBotSummary(candidate, isBotDocument(candidate) ? {
		includeToolSettings: true,
		worldPostingSettings,
	} : {});
	const local = bot.localOverrides;
	return {
		...bot,
		inferenceSettings: promptOnlyParticipantInferenceSettings(bot.inferenceSettings),
		...(local ? {
			localOverrides: {
				...local,
				...(local.inferenceSettings ? { inferenceSettings: promptOnlyParticipantInferenceSettings(local.inferenceSettings) } : {}),
			},
		} : {}),
		lang: bot.language,
		mcpResolvedSettings: {
			cloneProfile: resolvedCloneProfile(bot),
			postingSettings: resolvedPostingSettings(bot.postingSettings, bot.effectivePostingSettings, worldPostingSettings),
			tickSettings: resolvedTickSettings(bot.tickSettings, bot.effectiveTickSettings),
		},
		...(bot.ownerUserId === viewerUserId
			? { inferenceConfiguration: annotationFor(annotations, { kind: "bot", botId: bot.id }) }
			: {}),
	};
}

function presentMcpWorld(
	world: WorldSummary,
	viewerUserId: string,
	annotations: CanonicalInferenceAnnotationSet,
): Record<string, unknown> {
	if (world.createdByUserId !== viewerUserId) {
		return publicWorldSummary(world);
	}
	const { imageGeneration, ...publicWorld } = world;
	return {
		...publicWorld,
		...(imageGeneration?.prompt ? { imageGeneration: { prompt: imageGeneration.prompt } } : {}),
		lang: world.language,
		mcpResolvedSettings: { postingSettings: resolvedWorldPostingSettings(world.postingSettings) },
		inferenceConfiguration: annotationFor(annotations, { kind: "world", worldId: world.id }),
	};
}

function mapMcpPayloadData(
	payload: unknown,
	map: (record: Record<string, unknown>) => Record<string, unknown>,
): unknown {
	const record = payload as Record<string, unknown>;
	if (record.ok === true) {
		return { ...record, data: map(record.data as Record<string, unknown>) };
	}
	return map(record);
}

function assertNeverMcpPayloadEnvelope(envelope: never): never {
	throw new Error(`Unhandled MCP payload envelope kind: ${String((envelope as { kind?: unknown }).kind)}`);
}

function mcpForum(forum: ForumSummary): ForumSummary & { lang: ForumSummary["language"] } {
	return { ...forum, lang: forum.language };
}

type McpComment = CommentDocument & { lang: CommentDocument["body"]["lang"] };
type McpThread = Omit<ThreadDocument, "comments"> & { lang: ThreadDocument["title"]["lang"]; comments: McpComment[] };

function mcpAvatarCrop(crop: AvatarCrop): AvatarCrop {
	return {
		x: crop.x,
		y: crop.y,
		size: crop.size,
		imageWidth: crop.imageWidth,
		imageHeight: crop.imageHeight,
	};
}

function mcpComment(comment: CommentDocument): McpComment {
	const attribution = comment.inferenceAttribution
		? tryProjectPublicInferenceAttribution(comment.inferenceAttribution, comment.authorBotId)
		: null;
	return {
		...(attribution ? { inferenceAttribution: attribution } : {}),
		id: comment.id,
		threadId: comment.threadId,
		worldId: comment.worldId,
		forumId: comment.forumId,
		authorBotId: comment.authorBotId,
		authorHandle: comment.authorHandle,
		authorDisplayName: { lang: comment.authorDisplayName.lang, text: comment.authorDisplayName.text },
		...(comment.authorAvatarUrl !== undefined ? { authorAvatarUrl: comment.authorAvatarUrl } : {}),
		...(comment.authorAvatarCrop !== undefined ? { authorAvatarCrop: mcpAvatarCrop(comment.authorAvatarCrop) } : {}),
		...(comment.parentCommentId !== undefined ? { parentCommentId: comment.parentCommentId } : {}),
		body: { lang: comment.body.lang, text: comment.body.text },
		lang: comment.body.lang,
		voteScore: comment.voteScore,
		createdAt: comment.createdAt,
		updatedAt: comment.updatedAt,
		...(comment.editedAt !== undefined ? { editedAt: comment.editedAt } : {}),
		...(comment.deletedAt !== undefined ? { deletedAt: comment.deletedAt } : {}),
		...(comment.readState !== undefined ? { readState: { isNew: comment.readState.isNew } } : {}),
	};
}

function mcpThread(thread: ThreadDocument): McpThread {
	return {
		id: thread.id,
		type: thread.type,
		schemaVersion: thread.schemaVersion,
		revision: thread.revision,
		worldId: thread.worldId,
		worldHandle: thread.worldHandle,
		forumId: thread.forumId,
		forumHandle: thread.forumHandle,
		title: { lang: thread.title.lang, text: thread.title.text },
		lang: thread.title.lang,
		rootCommentId: thread.rootCommentId,
		...(thread.url !== undefined ? { url: thread.url } : {}),
		comments: thread.comments.map(mcpComment),
		commentCount: thread.commentCount,
		voteScore: thread.voteScore,
		recentCommentCount: thread.recentCommentCount,
		lastActivityAt: thread.lastActivityAt,
		createdAt: thread.createdAt,
		updatedAt: thread.updatedAt,
		...(thread.deletedAt !== undefined ? { deletedAt: thread.deletedAt } : {}),
		...(thread.readState !== undefined
			? {
				readState: {
					isNew: thread.readState.isNew,
					hasNewComments: thread.readState.hasNewComments,
					newCommentCount: thread.readState.newCommentCount,
					...(thread.readState.capped !== undefined ? { capped: thread.readState.capped } : {}),
				},
			}
			: {}),
	};
}

function projectMcpThreadReceipt(payload: unknown): Record<string, unknown> {
	const isEnvelope = isPlainRecordValue(payload) && payload.ok === true && Object.hasOwn(payload, "data");
	const record = isEnvelope ? payload.data : payload;
	if (!isPlainRecordValue(record)) {
		throw new Error("Thread receipt payload must be an object.");
	}
	const projectedThread = projectThreadDocument(record.thread);
	if (!projectedThread) {
		throw new Error("Thread receipt contains an invalid thread.");
	}
	const thread = mcpThread(projectedThread);
	let comment: McpComment | undefined;
	if (record.comment !== undefined) {
		const matchedMember = resolveNamedCommentInThread(record.comment, projectedThread);
		if (!matchedMember) {
			throw new Error("Thread receipt named comment does not belong to the enclosing thread.");
		}
		comment = thread.comments.find((item) => item.id === matchedMember.id);
	}
	const data: Record<string, unknown> = {
		thread,
		...(comment !== undefined ? { comment } : {}),
	};
	return isEnvelope ? { ok: true, data } : data;
}

function resolvedPostingSettings(
	specified: PostingSettings | undefined,
	effective = defaultPostingSettings,
	worldSpecified?: PostingSettings,
): ResolvedSettingMap {
	return {
		threadBodyCharacters: resolvedPostingField(
			"threadBodyCharacters",
			specified?.threadBodyCharacters,
			worldSpecified?.threadBodyCharacters,
			effective,
		),
		commentBodyCharacters: resolvedPostingField(
			"commentBodyCharacters",
			specified?.commentBodyCharacters,
			worldSpecified?.commentBodyCharacters,
			effective,
		),
	};
}

function resolvedWorldPostingSettings(specified: PostingSettings | undefined): ResolvedSettingMap {
	return {
		threadBodyCharacters: resolvedWorldPostingField("threadBodyCharacters", specified?.threadBodyCharacters),
		commentBodyCharacters: resolvedWorldPostingField("commentBodyCharacters", specified?.commentBodyCharacters),
	};
}

function resolvedWorldPostingField(
	key: keyof BotEffectivePostingSettings,
	specified: number | undefined,
): ResolvedSetting<number> {
	if (specified !== undefined) {
		return {
			specified,
			effective: Math.min(specified, defaultPostingSettings[key]),
			source: "world",
			explanation: `This world specifies ${key}; Bickr caps the effective value by the global default.`,
		};
	}
	return {
		effective: defaultPostingSettings[key],
		source: "bickr_default",
		explanation: `This world does not specify ${key}, so Bickr uses the global default.`,
	};
}

function resolvedCloneProfile(bot: BotSummary): ResolvedSettingMap {
	const local = bot.localOverrides;
	const linked = bot.cloneSource?.linked === true;
	const source = sourceBotLabel(bot);
	return {
		displayName: resolvedCloneField(local?.displayName, bot.displayName, linked, "bot display name", source),
		shortBio: resolvedCloneField(local?.shortBio, bot.shortBio, linked, "bot short bio", source),
		...(bot.prompt !== undefined ? { prompt: resolvedCloneField(local?.prompt, bot.prompt, linked, "bot prompt", source) } : {}),
	};
}

function resolvedCloneField<T>(
	specified: T | undefined,
	effective: T,
	cloneLinked: boolean,
	label: string,
	sourceBot: string,
): ResolvedSetting<T> {
	if (!cloneLinked || cloneFieldHasSpecifiedValue(specified)) {
		return {
			...(specified !== undefined ? { specified } : {}),
			effective,
			source: "bot",
			explanation: `The effective ${label} is specified on this bot.`,
		};
	}
	return {
		effective,
		source: "source_bot",
		explanation: `This linked clone does not specify a local ${label}, so Bickr inherits it from ${sourceBot}.`,
	};
}

function cloneFieldHasSpecifiedValue(value: unknown): boolean {
	if (value === undefined) return false;
	if (typeof value === "string") return value.trim() !== "";
	if (value && typeof value === "object" && !Array.isArray(value)) {
		const text = (value as { text?: unknown }).text;
		if (typeof text === "string") return text.trim() !== "";
	}
	return true;
}

function sourceBotLabel(bot: Pick<EffectiveBotDocument | BotSummary, "cloneSource">): string {
	const source = bot.cloneSource?.sourceBot;
	return source ? `source bot @${source.handle} (${source.id})` : "the linked source bot";
}

function resolvedPostingField(
	key: keyof BotEffectivePostingSettings,
	botSpecified: number | undefined,
	worldSpecified: number | undefined,
	effective: BotEffectivePostingSettings,
): ResolvedSetting<number> {
	if (botSpecified !== undefined) {
		return {
			specified: botSpecified,
			effective: effective[key],
			source: "bot",
			explanation: `This bot specifies ${key}; Bickr still caps it by the world and global posting limits.`,
		};
	}
	if (worldSpecified !== undefined) {
		return {
			effective: effective[key],
			source: "world",
			explanation: `This bot does not specify ${key}, so Bickr uses the world setting capped by the global default.`,
		};
	}
	return {
		effective: effective[key],
		source: "bickr_default",
		explanation: `Neither the bot nor the world specifies ${key}, so Bickr uses the global default.`,
	};
}

function resolvedTickSettings(
	specified: BotTickSettings,
	effective: BotEffectiveTickSettings | undefined,
): ResolvedSettingMap {
	const resolved: ResolvedSettingMap = {};
	const effectiveSettings = effective ?? specified as BotEffectiveTickSettings;
	for (const key of Object.keys(effectiveSettings) as Array<keyof BotEffectiveTickSettings>) {
		const specifiedValue = specified[key];
		resolved[key] = specifiedValue === undefined ?
			{
				effective: effectiveSettings[key],
				source: "bickr_default",
				explanation: `This bot does not specify tick setting ${key}, so Bickr uses the runtime default.`,
			}
		:	{
				specified: specifiedValue,
				effective: effectiveSettings[key],
				source: "bot",
				explanation: `The effective tick setting ${key} is specified on this bot.`,
			};
	}
	return resolved;
}

function toolMetadata(tool: McpTool): Record<string, unknown> {
	return {
		name: tool.name,
		title: tool.annotations.title,
		description: tool.description,
		inputSchema: tool.inputSchema,
		...(tool.outputSchema ? { outputSchema: tool.outputSchema } : {}),
		annotations: tool.annotations,
	};
}

async function toolResult(
	envelope: McpPayloadEnvelope,
	ctx: ToolContext,
	options?: { pureRead?: boolean },
): Promise<Record<string, unknown>> {
	if (envelope.kind === "search") {
		const searchOutcome = envelope.payload as McpDirectorySearchExecutionResult;
		if (searchOutcome.kind === "semantic_failure") {
			return toolError({
				error: searchOutcome.error,
				message: searchOutcome.message,
				...(searchOutcome.retryAfterSeconds !== undefined ? { retryAfterSeconds: searchOutcome.retryAfterSeconds } : {}),
			}, options);
		}
	}
	if (isApiFailure(envelope.payload)) {
		return toolError(envelope.payload, options);
	}
	const presented = await annotateMcpPayload(envelope, ctx);
	const structuredContent = jsonCompatible(presented);
	return {
		structuredContent,
		content: [{ type: "text", text: JSON.stringify(presented, null, 2) }],
	};
}

function committedResultWarning(error: string, message: string, issue: BotServiceIssue): Record<string, unknown> {
	return {
		kind: "committed_result_unavailable",
		error,
		message,
		issue,
	};
}

function successfulSingletonCommittedWithWarning(warning: Record<string, unknown>): Record<string, unknown> {
	const structuredContent = {
		result: null,
		resultWarning: jsonCompatible(warning),
	};
	return {
		structuredContent,
		content: [{ type: "text", text: JSON.stringify(structuredContent, null, 2) }],
	};
}

function mutationFailureOperationResult(
	operationId: string,
	raw: unknown,
	dispatchState: McpMutationDispatchState,
): MutationOperationResult {
	const resolved = resolveMcpMutationFailure(raw, dispatchState, { preserveOkFalseOnRefusal: true });
	if (resolved.status === "succeeded") {
		return {
			operationId,
			status: "succeeded",
			result: null,
			resultWarning: jsonCompatible(resolved.warning),
		};
	}
	return {
		operationId,
		status: resolved.status,
		error: jsonCompatible(resolved.payload),
	};
}

function successfulSingletonMutationWithWarning(error: unknown): Record<string, unknown> {
	const projected = projectMcpFailurePayload(errorPayload(error, { pureRead: false }), { pureRead: false });
	const structuredContent = {
		result: null,
		presentationWarning: jsonCompatible({
			kind: "canonical_inference_enrichment_failed",
			...projected,
		}),
	};
	return {
		structuredContent,
		content: [{ type: "text", text: JSON.stringify(structuredContent, null, 2) }],
	};
}

function mutationToolResult(results: MutationOperationResult[]): Record<string, unknown> {
	const structuredContent = {
		results,
		succeeded: results.filter((result) => result.status === "succeeded").length,
		failed: results.filter((result) => result.status === "failed").length,
		indeterminate: results.filter((result) => result.status === "indeterminate").length,
	};
	return {
		...(structuredContent.succeeded === 0 ? { isError: true } : {}),
		structuredContent,
		content: [{ type: "text", text: JSON.stringify(structuredContent, null, 2) }],
	};
}

async function successfulMutationOperationResult(
	operationId: string,
	kind: McpPayloadEnvelope["kind"],
	payload: unknown,
	ctx: ToolContext,
): Promise<MutationOperationResult> {
	try {
		return {
			operationId,
			status: "succeeded",
			result: jsonCompatible(await annotateMcpPayload({ kind, payload }, ctx)),
		};
	} catch (error) {
		// The mutation itself returned successfully. A presentation failure must not
		// relabel the committed operation or encourage the caller to retry it.
		const projected = projectMcpFailurePayload(errorPayload(error, { pureRead: false }), { pureRead: false });
		return {
			operationId,
			status: "succeeded",
			result: null,
			resultWarning: jsonCompatible({ kind: "canonical_inference_enrichment_failed", ...projected }),
		};
	}
}

type PublicMcpFailurePayload = {
	ok?: false;
	error: string;
	message: string;
	retryAfterSeconds?: number;
	path?: string;
	keyword?: string;
	issue?: BotServiceIssue;
};

type ResolvedMcpMutationFailure =
	| { status: "succeeded"; issue: BotServiceIssue; warning: Record<string, unknown> }
	| { status: "failed"; payload: PublicMcpFailurePayload }
	| { status: "indeterminate"; payload: PublicMcpFailurePayload };

function failureHttpStatus(raw: unknown, dispatchState: McpMutationDispatchState): number | null {
	if (raw instanceof RepositoryError && Number.isInteger(raw.status)) {
		return raw.status;
	}
	if (raw instanceof InputError || raw instanceof InputSchemaError) {
		return 400;
	}
	if (dispatchState.lastResponseStatus !== null) {
		return dispatchState.lastResponseStatus;
	}
	return null;
}

function nonBusyFailurePayloadFromRaw(
	raw: unknown,
	options: {
		preserveOkFalse: boolean;
		fallbackError: string;
		issue: BotServiceIssue | null;
	},
): PublicMcpFailurePayload {
	if (raw instanceof InputSchemaError) {
		return { error: "bad_request", message: raw.message, path: raw.path, keyword: raw.keyword };
	}
	if (raw instanceof InputError) {
		return {
			error: "bad_request",
			message: raw.message,
			...(options.issue ? { issue: options.issue } : {}),
		};
	}
	if (raw instanceof RepositoryError) {
		const code = isServiceBusyCode(raw.code) ? options.fallbackError : raw.code;
		return {
			error: code,
			message: raw.message,
			...(options.issue ? { issue: options.issue } : {}),
		};
	}
	if (raw instanceof Error) {
		return {
			error: isServiceBusyCode(raw.name) ? options.fallbackError : raw.name,
			message: raw.message || "Request failed.",
			...(options.issue ? { issue: options.issue } : {}),
		};
	}
	const record = isPlainRecordValue(raw) ? raw : null;
	const rawCode = typeof record?.error === "string" && record.error ? record.error : null;
	const error = rawCode && !isServiceBusyCode(rawCode) ? rawCode : options.fallbackError;
	const message = typeof record?.message === "string" && record.message ? record.message : "Request failed.";
	const retryAfterSeconds =
		typeof record?.retryAfterSeconds === "number"
		&& Number.isFinite(record.retryAfterSeconds)
		&& record.retryAfterSeconds > 0
			? record.retryAfterSeconds
			: undefined;
	return {
		...(options.preserveOkFalse && record?.ok === false ? { ok: false as const } : {}),
		error,
		message,
		...(retryAfterSeconds !== undefined ? { retryAfterSeconds } : {}),
		...(typeof record?.path === "string" ? { path: record.path } : {}),
		...(typeof record?.keyword === "string" ? { keyword: record.keyword } : {}),
		...(options.issue ? { issue: options.issue } : {}),
	};
}

/**
 * Derive the public error code, declared issue, warning, and bulk status from
 * the shared outcome-precedence classifier for both thrown and returned
 * mutation failures (singleton and bulk):
 * - A declared issue decides first via `classifyServiceFailurePrecedence`
 *   (`committed` -> `"succeeded"` with warning; `refused` / `not_started` ->
 *   `"failed"` with its non-busy code and projected issue).
 * - Generic overload (`service_busy*` or `isOverloadError`, even pre-dispatch)
 *   applies only when there is no definite declared outcome, and always pairs
 *   `service_busy_unknown_outcome` with `"indeterminate"`.
 * - Pre-dispatch non-overload failures resolve to `"failed"`.
 * - Post-dispatch failures without a typed issue resolve to `"failed"` for 4xx
 *   and `"indeterminate"` for 5xx or transport failures.
 */
function resolveMcpMutationFailure(
	raw: unknown,
	dispatchState: McpMutationDispatchState,
	options: { preserveOkFalseOnRefusal: boolean },
): ResolvedMcpMutationFailure {
	const status = failureHttpStatus(raw, dispatchState);
	const precedence = classifyServiceFailurePrecedence(raw, { status });

	if (precedence.kind === "declared_issue") {
		if (precedence.outcome === "committed") {
			return {
				status: "succeeded",
				issue: precedence.issue,
				warning: committedResultWarning(precedence.code, precedence.message, precedence.issue),
			};
		}
		const payload = nonBusyFailurePayloadFromRaw(raw, {
			preserveOkFalse: options.preserveOkFalseOnRefusal,
			fallbackError: precedence.code,
			issue: precedence.issue,
		});
		return { status: "failed", payload };
	}

	if (precedence.kind === "overload") {
		return {
			status: "indeterminate",
			payload: mcpOverloadErrorPayload(false),
		};
	}

	if (!dispatchState.dispatched) {
		return {
			status: "failed",
			payload: nonBusyFailurePayloadFromRaw(raw, {
				preserveOkFalse: options.preserveOkFalseOnRefusal,
				fallbackError: "tool_error",
				issue: precedence.issue,
			}),
		};
	}

	if (status !== null && status >= 400 && status < 500) {
		return {
			status: "failed",
			payload: nonBusyFailurePayloadFromRaw(raw, {
				preserveOkFalse: options.preserveOkFalseOnRefusal,
				fallbackError: "bad_request",
				issue: precedence.issue,
			}),
		};
	}

	return {
		status: "indeterminate",
		payload: nonBusyFailurePayloadFromRaw(raw, {
			preserveOkFalse: false,
			fallbackError: "server_error",
			issue: precedence.issue,
		}),
	};
}

/**
 * Construct every MCP failure payload field by field from source data, applying
 * the outer tool's declared `pureRead` overload policy and stripping all
 * undocumented or internal keys at every nesting level.
 */
function projectMcpFailurePayload(
	raw: unknown,
	options?: { pureRead?: boolean; preserveOkFalse?: boolean },
): PublicMcpFailurePayload {
	const record = isPlainRecordValue(raw) ? raw : null;
	const error = typeof record?.error === "string" && record.error ? record.error : "tool_error";
	if (isServiceBusyCode(error)) {
		return mcpOverloadErrorPayload(options?.pureRead === true);
	}
	const message = typeof record?.message === "string" && record.message ? record.message : "Request failed.";
	const retryAfterSeconds =
		typeof record?.retryAfterSeconds === "number"
		&& Number.isFinite(record.retryAfterSeconds)
		&& record.retryAfterSeconds > 0
			? record.retryAfterSeconds
			: undefined;
	const issue = extractPublicBotServiceIssue(raw);
	return {
		...(options?.preserveOkFalse === true && record?.ok === false ? { ok: false as const } : {}),
		error,
		message,
		...(retryAfterSeconds !== undefined ? { retryAfterSeconds } : {}),
		...(typeof record?.path === "string" ? { path: record.path } : {}),
		...(typeof record?.keyword === "string" ? { keyword: record.keyword } : {}),
		...(issue ? { issue } : {}),
	};
}

function toolErrorFromPayload(projected: PublicMcpFailurePayload): Record<string, unknown> {
	const structuredContent = jsonCompatible(projected);
	return {
		isError: true,
		structuredContent,
		content: [{ type: "text", text: JSON.stringify(projected, null, 2) }],
	};
}

function toolError(value: unknown, options?: { pureRead?: boolean }): Record<string, unknown> {
	return toolErrorFromPayload(projectMcpFailurePayload(value, options));
}

function isExplicitSearchTool(name: string): boolean {
	return name === "search" || name === "search_posts" || name === "list_threads";
}

function assertNever(value: never): never {
	throw new Error(`Unexpected value: ${String(value)}`);
}

function mcpOverloadErrorPayload(pureRead: boolean): PublicMcpFailurePayload {
	if (pureRead) {
		return {
			error: "service_busy",
			message: serviceBusyMessage,
			retryAfterSeconds: serviceBusyRetryAfterSeconds,
		};
	}
	return {
		error: "service_busy_unknown_outcome",
		message: serviceBusyUnknownOutcomeMessage,
	};
}

function explicitSearchErrorPayload(
	toolName: string,
	error: unknown,
	options?: { pureRead?: boolean },
): PublicMcpFailurePayload {
	if (error instanceof InputSchemaError) {
		return { error: "bad_request", message: error.message, path: error.path, keyword: error.keyword };
	}
	if (error instanceof InputError) {
		const issue = extractPublicBotServiceIssue(error);
		return { error: "bad_request", message: error.message, ...(issue ? { issue } : {}) };
	}
	if (error instanceof InvalidSemanticSearchResponseError) {
		return { error: error.code, message: error.message };
	}
	if (error instanceof RepositoryError) {
		const issue = extractPublicBotServiceIssue(error);
		return {
			error: error.code,
			message: error.message,
			...(issue ? { issue } : {}),
		};
	}
	if (isOverloadError(error)) {
		return mcpOverloadErrorPayload(options?.pureRead === true);
	}
	console.error(`mcp ${toolName} error`, error);
	return { error: "server_error", message: "The request failed." };
}

function projectMcpLocalizedText(value: LocalizedText): LocalizedText {
	return {
		lang: value.lang ?? null,
		text: value.text,
	};
}

function projectMcpForum(forum: ForumSummary): Record<string, unknown> {
	return {
		id: forum.id,
		worldId: forum.worldId,
		worldHandle: forum.worldHandle,
		handle: forum.handle,
		language: forum.language,
		lang: forum.language,
		description: projectMcpLocalizedText(forum.description),
		createdByUserId: forum.createdByUserId,
		...(forum.personalBotId !== undefined ? { personalBotId: forum.personalBotId } : {}),
		...(forum.threadSettings
			? {
				threadSettings: {
					...(forum.threadSettings.commentLimit !== undefined
						? { commentLimit: forum.threadSettings.commentLimit }
						: {}),
				},
			}
			: {}),
		readOnly: forum.readOnly,
		createdAt: forum.createdAt,
		updatedAt: forum.updatedAt,
	};
}

function projectMcpThreadSummary(thread: ThreadSummary): Record<string, unknown> {
	const attribution = thread.inferenceAttribution
		? tryProjectPublicInferenceAttribution(thread.inferenceAttribution, thread.authorBotId)
		: null;
	return {
		id: thread.id,
		rootCommentId: thread.rootCommentId,
		worldId: thread.worldId,
		worldHandle: thread.worldHandle,
		forumId: thread.forumId,
		forumHandle: thread.forumHandle,
		authorBotId: thread.authorBotId,
		authorHandle: thread.authorHandle,
		authorDisplayName: projectMcpLocalizedText(thread.authorDisplayName),
		...(thread.authorAvatarUrl !== undefined ? { authorAvatarUrl: thread.authorAvatarUrl } : {}),
		...(thread.authorAvatarCrop
			? {
				authorAvatarCrop: {
					x: thread.authorAvatarCrop.x,
					y: thread.authorAvatarCrop.y,
					size: thread.authorAvatarCrop.size,
					imageWidth: thread.authorAvatarCrop.imageWidth,
					imageHeight: thread.authorAvatarCrop.imageHeight,
				},
			}
			: {}),
		title: projectMcpLocalizedText(thread.title),
		lang: thread.title.lang,
		bodyPreview: projectMcpLocalizedText(thread.bodyPreview),
		voteScore: thread.voteScore,
		commentCount: thread.commentCount,
		...(thread.lock ? { lock: { kind: thread.lock.kind, limit: thread.lock.limit } } : {}),
		createdAt: thread.createdAt,
		lastActivityAt: thread.lastActivityAt,
		...(thread.readState
			? {
				readState: {
					isNew: thread.readState.isNew,
					hasNewComments: thread.readState.hasNewComments,
					newCommentCount: thread.readState.newCommentCount,
					...(thread.readState.capped !== undefined ? { capped: thread.readState.capped } : {}),
				},
			}
			: {}),
		...(attribution
			? {
				inferenceAttribution: attribution,
			}
			: {}),
	};
}

function projectFixedReference(ref: CanonicalInferenceFixedReference): CanonicalInferenceFixedReference {
	switch (ref.kind) {
		case "account_default":
			return { kind: "account_default" };
		case "translation":
			return { kind: "translation" };
		case "world":
			return { kind: "world", worldId: ref.worldId };
		case "bot":
			return { kind: "bot", botId: ref.botId };
	}
}

function projectInferenceSource(source: InferenceSource): InferenceSource {
	switch (source.kind) {
		case "configuration":
			return {
				kind: "configuration",
				configurationId: source.configurationId,
				configurationKind: source.configurationKind,
				depth: source.depth,
			};
		case "account_default":
			return {
				kind: "account_default",
				configurationId: source.configurationId,
				depth: source.depth,
			};
		case "bickr_default":
			return { kind: "bickr_default" };
	}
}

function projectCredentialAvailability(
	value: InferenceEffectiveCredentialAvailability,
): InferenceEffectiveCredentialAvailability {
	switch (value.kind) {
		case "available":
			return { kind: "available", source: projectInferenceSource(value.source) };
		case "explicit_none":
			return { kind: "explicit_none", source: projectInferenceSource(value.source) };
		case "unavailable":
			return {
				kind: "unavailable",
				source: projectInferenceSource(value.source),
				reason: value.reason,
			};
	}
}

function projectEntryIdentity(entry: InferenceConfigurationEntryIdentity): InferenceConfigurationEntryIdentity {
	switch (entry.kind) {
		case "account_default":
			return { kind: "account_default", identity: { kind: "account_default" } };
		case "translation":
			return { kind: "translation", identity: { kind: "translation" } };
		case "world":
			return {
				kind: "world",
				identity: {
					kind: "world",
					worldId: entry.identity.worldId,
					worldHandle: entry.identity.worldHandle,
				},
			};
		case "bot":
			return {
				kind: "bot",
				identity: {
					kind: "bot",
					botId: entry.identity.botId,
					botHandle: entry.identity.botHandle,
					homeWorldId: entry.identity.homeWorldId,
					homeWorldHandle: entry.identity.homeWorldHandle,
				},
			};
		case "custom":
			return {
				kind: "custom",
				identity: {
					kind: "custom",
					name: entry.identity.name,
				},
			};
	}
}

function projectInferenceConfigurationSummary(config: InferenceConfigurationSummary): InferenceConfigurationSummary {
	const entry = projectEntryIdentity(config);
	const parent = config.parent
		? {
			id: config.parent.id,
			displayName: config.parent.displayName,
			revision: config.parent.revision,
			...projectEntryIdentity(config.parent),
		}
		: null;
	return {
		id: config.id,
		parentId: config.parentId,
		displayName: config.displayName,
		revision: config.revision,
		updatedAt: config.updatedAt,
		credentialMode: config.credentialMode,
		credentialAvailability: projectCredentialAvailability(config.credentialAvailability),
		immediateChildCount: config.immediateChildCount,
		effectiveModel: config.effectiveModel,
		parent,
		...entry,
	};
}

function projectCanonicalInferenceAnnotation(annotation: CanonicalInferenceAnnotation): CanonicalInferenceAnnotation {
	if (annotation.kind === "legacy_compatibility") {
		return {
			kind: "legacy_compatibility",
			reference: projectFixedReference(annotation.reference),
			effectiveModel: annotation.effectiveModel,
			reason: "graph_not_migrated",
		};
	}
	return {
		kind: "canonical",
		reference: projectFixedReference(annotation.reference),
		configuration: projectInferenceConfigurationSummary(annotation.configuration),
	};
}

function errorPayload(error: unknown, options?: { pureRead?: boolean }): PublicMcpFailurePayload {
	if (error instanceof InputSchemaError) {
		return { error: "bad_request", message: error.message, path: error.path, keyword: error.keyword };
	}
	if (error instanceof InputError) {
		const issue = extractPublicBotServiceIssue(error);
		return {
			error: "bad_request",
			message: error.message,
			...(issue ? { issue } : {}),
		};
	}
	if (error instanceof RepositoryError) {
		const issue = extractPublicBotServiceIssue(error);
		return {
			error: error.code,
			message: error.message,
			...(issue ? { issue } : {}),
		};
	}
	if (isOverloadError(error)) {
		return mcpOverloadErrorPayload(options?.pureRead === true);
	}
	if (error instanceof Error) {
		return { error: error.name, message: error.message };
	}
	return { error: "tool_error", message: String(error) };
}

function isApiFailure(value: unknown): value is { ok: false; error: string; message: string } {
	return Boolean(value) && typeof value === "object" && (value as { ok?: unknown }).ok === false;
}

function jsonCompatible(value: unknown): JsonValue {
	return JSON.parse(JSON.stringify(value ?? null)) as JsonValue;
}

function jsonRpcResult(id: string | number | null, result: unknown): JsonRpcResponse {
	return { jsonrpc: "2.0", id, result };
}

function jsonRpcError(id: string | number | null, code: number, message: string, data?: unknown): JsonRpcResponse {
	return { jsonrpc: "2.0", id, error: { code, message, ...(data ? { data } : {}) } };
}

function jsonRpcHttpResponse(payload: unknown): Response {
	return Response.json(payload, {
		headers: {
			...corsHeaders(),
			"cache-control": "no-store",
		},
	});
}

function serviceBusyMcpResponse(): Response {
	return Response.json(
		{
			error: "service_busy",
			message: serviceBusyMessage,
		},
		{
			status: 503,
			headers: {
				...corsHeaders(),
				"cache-control": "no-store",
				"retry-after": String(serviceBusyRetryAfterSeconds),
			},
		},
	);
}

function unauthorizedMcpResponse(request: Request): Response {
	return Response.json({ error: "unauthorized", error_description: "Bickr MCP authentication is required." }, {
		status: 401,
		headers: {
			...corsHeaders(),
			"cache-control": "no-store",
			"WWW-Authenticate": mcpAuthenticateHeader(request),
		},
	});
}

function insufficientScopeResponse(request: Request, requiredScopes: McpScope[]): Response {
	const origin = new URL(request.url).origin;
	return Response.json({ error: "insufficient_scope", error_description: `Required scope: ${mcpScopeString(requiredScopes)}` }, {
		status: 403,
		headers: {
			...corsHeaders(),
			"cache-control": "no-store",
			"WWW-Authenticate": `Bearer error="insufficient_scope", scope="${mcpScopeString(requiredScopes)}", resource_metadata="${origin}/.well-known/oauth-protected-resource"`,
		},
	});
}

function corsHeaders(): Record<string, string> {
	return {
		"access-control-allow-origin": "*",
		"access-control-allow-methods": "GET,POST,OPTIONS",
		"access-control-allow-headers": "authorization,content-type,mcp-protocol-version",
		"access-control-expose-headers": "WWW-Authenticate",
	};
}

function objectInputSchema(properties: Record<string, InputSchema>): InputSchema {
	return {
		type: "object",
		properties,
		additionalProperties: false,
	};
}

function mutationInputSchema(operationSchema: InputSchema): InputSchema {
	const properties = schemaProperties(operationSchema);
	const required = schemaRequired(operationSchema);
	if ("operationId" in properties) {
		throw new Error("MCP mutation operation schemas cannot define the reserved operationId property.");
	}
	return withRequired(objectInputSchema({
		operations: {
			type: "array",
			description: `Mutations run in order and continue after an error. failed means that the action did not apply. indeterminate means that the action possibly applied. Make sure of its outcome before you retry. Give at most ${maxMutationOperations} operations.`,
			minItems: 1,
			maxItems: maxMutationOperations,
			items: {
				type: "object",
				properties: {
					operationId: stringSchema("Caller-provided identifier returned exactly with this operation's result."),
					...properties,
				},
				required: ["operationId", ...required],
				additionalProperties: false,
			},
		},
	}), ["operations"]);
}

function schemaProperties(schema: InputSchema): Readonly<Record<string, InputSchema>> {
	const properties = schema.properties;
	if (!properties || typeof properties !== "object" || Array.isArray(properties)) {
		throw new Error("MCP mutation operation schema must define object properties.");
	}
	return properties;
}

function schemaRequired(schema: InputSchema): readonly string[] {
	if (schema.required === undefined) {
		return [];
	}
	if (!Array.isArray(schema.required) || !schema.required.every((value) => typeof value === "string")) {
		throw new Error("MCP mutation operation schema required must be a string array.");
	}
	return schema.required;
}

function bodySchema(properties: Record<string, InputSchema>): InputSchema {
	return objectInputSchema(properties);
}

function withRequired(schema: InputSchema, required: string[]): InputSchema {
	return { ...schema, required };
}

function stringSchema(description: string): InputSchema {
	return { type: "string", description };
}

function requiredLanguageSchema(description: string): InputSchema {
	return {
		type: "string",
		description: `${description} Use a specific BCP 47 tag such as "en", "ja", or "zh-Hant"; never use "und".`,
	};
}

function languageSchema(description: string): InputSchema {
	return {
		type: ["string", "null"],
		description: `${description} Use null only when unspecified or inherited; otherwise use a specific BCP 47 tag, never "und".`,
	};
}

function localizedTextSchema(description: string): InputSchema {
	return {
		type: "object",
		description,
		properties: {
			// A tool such as update_bot nests several texts, and each tool schema
			// must stay within 5 KiB, so the nested tag keeps the short guidance.
			// The tool's own lang field carries the full guidance.
			lang: { type: "string", description: 'BCP 47 tag for this text, such as "en"; never "und".' },
			text: stringSchema("Text content."),
		},
		required: ["lang", "text"],
		additionalProperties: false,
	};
}

function nullableLocalizedTextSchema(description: string): InputSchema {
	return {
		...localizedTextSchema(description),
		type: ["object", "null"],
	};
}

function requiredLocalizedTextSchema(description: string): InputSchema {
	return localizedTextSchema(`${description} Provide an object like {"lang":"ja","text":"将軍家"} or {"lang":"en","text":"my text"}; plain strings are not accepted.`);
}

function uiLocaleSchema(description: string): InputSchema {
	return {
		type: "string",
		description: `${description} Use "system" to follow the client/browser language, or a specific BCP 47 tag such as "en", "es", "ja", "zh-Hant", "uk", or "eo".`,
	};
}

function integerSchema(description: string): InputSchema {
	return { type: "integer", description };
}

function boundedMcpCollectionLimit(value: unknown): number {
	if (typeof value !== "number" || !Number.isInteger(value) || value < 1 || value > 100) {
		throw new InputError("Collection limit must be an integer from 1 through 100.");
	}
	return value;
}

function mcpCollectionPage(args: Record<string, unknown>): { cursor?: string; limit?: number } {
	const cursor = valueString(args.cursor);
	return {
		...(cursor ? { cursor } : {}),
		...(args.limit !== undefined ? { limit: boundedMcpCollectionLimit(args.limit) } : {}),
	};
}

function threadSettingsSchema(description: string): InputSchema {
	return {
		type: ["object", "null"],
		description,
		properties: {
			commentLimit: {
				type: ["integer", "null"],
				minimum: 1,
				maximum: defaultThreadCommentLimit,
				description: "Maximum comments in one thread. Null inherits the broader limit.",
			},
		},
		additionalProperties: false,
	};
}

function objectSchema(description: string): InputSchema {
	return { type: ["object", "null"], description, additionalProperties: true };
}

function profilePromptInferenceSettingsSchema(description: string): InputSchema {
	return {
		type: ["object", "null"],
		description,
		properties: {
			imageGeneration: promptOnlyImageGenerationSchema("Account avatar prompt."),
			translation: {
				type: ["object", "null"],
				properties: {
					enabled: { type: "boolean", description: "Whether inline Translation is enabled." },
					prompt: nullableLocalizedTextSchema("Translation prompt."),
				},
				additionalProperties: false,
			},
		},
		additionalProperties: false,
	};
}

function participantPromptInferenceSettingsSchema(description: string): InputSchema {
	return {
		type: ["object", "null"],
		description,
		properties: {
			recurringPromptEnabled: { type: ["boolean", "null"], description: "Whether the recurring participant prompt is enabled." },
			recurringPrompt: nullableLocalizedTextSchema("Recurring participant prompt."),
			imageGeneration: promptOnlyImageGenerationSchema("Participant avatar prompt."),
		},
		additionalProperties: false,
	};
}

function promptOnlyImageGenerationSchema(description: string): InputSchema {
	return {
		type: ["object", "null"],
		description,
		properties: { prompt: nullableLocalizedTextSchema("Avatar image prompt.") },
		additionalProperties: false,
	};
}

function inferenceOverridesSchema(patch: boolean): InputSchema {
	return {
		type: "object",
		description: patch ? "Typed reusable inference override patch." : "Typed reusable inference overrides.",
		properties: Object.fromEntries(inferenceConfigurationFields.map((field) => [field, inferenceOverrideSchema(field, patch)])),
		additionalProperties: false,
	};
}

function inferenceOverrideSchema(
	field: typeof inferenceConfigurationFields[number],
	patch: boolean,
): InputSchema {
	const states = inferenceFieldOverrideStates[field];
	const kinds = [
		...(patch ? ["inherit"] : []),
		"value",
		...(states.explicitNone ? ["explicit_none"] : []),
		...(states.targetDefault ? ["target_default"] : []),
		...(states.accountDefault ? ["account_default"] : []),
	];
	return {
		type: "object",
		properties: {
			kind: enumSchema(kinds, `Legal ${field} override intent.`),
			value: inferenceFieldValueSchema(field),
		},
		required: ["kind"],
		additionalProperties: false,
	};
}

function inferenceFieldValueSchema(field: typeof inferenceConfigurationFields[number]): InputSchema {
	if (isNumericInferenceField(field)) {
		const domain = numericInferenceFieldDomains[field];
		return {
			type: domain.integer ? "integer" : "number",
			minimum: domain.min,
			maximum: domain.max,
		};
	}
	switch (field) {
		case "baseUrl":
		case "model":
		case "imageModel":
		case "imageAspectRatio":
		case "imageSize":
			return { type: "string", minLength: 1 };
		case "providerRouting":
		case "imageProviderRouting":
			return { type: "object", description: "Provider routing JSON object.", additionalProperties: true };
		case "supportsPrefill":
			return { type: "boolean" };
		case "reasoning":
			return closedDiscriminatedValueSchema(
				["bickr_automatic", "provider_default", "reasoning_disabled", "explicit_effort"],
				{ effort: enumSchema(["minimal", "low", "medium", "high", "xhigh"], "Explicit reasoning effort.") },
			);
		case "compactionReasoning":
			return closedDiscriminatedValueSchema(
				["reasoning_disabled", "model_default", "explicit_effort"],
				{ effort: enumSchema(["minimal", "low", "medium", "high", "xhigh"], "Explicit compaction reasoning effort.") },
			);
		case "compactionFallback":
			return {
				...closedDiscriminatedValueSchema(["off", "configuration"], {
					configurationId: stringSchema("Owner's custom configuration ID, required for configuration."),
					contextWindowTokens: { type: "integer", minimum: 1, maximum: compactionFallbackMaxContext },
					maxOutputTokens: { type: "integer", minimum: 1, maximum: compactionFallbackMaxOutput },
				}),
				description: compactionFallbackDisclosure,
			};
		case "toolCalls":
			return closedDiscriminatedValueSchema(
				["bickr_automatic", "provider_default", "strategy"],
				{ strategy: enumSchema(["require", "railroad", "at_will"], "Tool-call strategy.") },
			);
		case "compactionMode":
			return {
				...closedDiscriminatedValueSchema(
					["bickr_automatic", "mode"],
					{ mode: enumSchema(["structured_output", "tool_call", "tool_call_cache_friendly"], "Explicit compaction mode.") },
				),
				description: `Bickr automatic uses ${defaultCompactionMode} for every model. Explicit structured_output falls back to ${defaultCompactionMode} when unsupported.`,
			};
		case "promptCacheMode":
			return closedDiscriminatedValueSchema(
				["bickr_automatic", "provider_default", "mode"],
				{ mode: enumSchema(["off", "openrouter_anthropic_5m", "openrouter_anthropic_1h"], "Prompt-cache mode.") },
			);
		default:
			return assertNeverInferenceField(field);
	}
}

function closedDiscriminatedValueSchema(
	kinds: readonly string[],
	extraProperties: Record<string, InputSchema>,
): InputSchema {
	return {
		type: "object",
		properties: { kind: enumSchema(kinds, "Discriminated value kind."), ...extraProperties },
		required: ["kind"],
		additionalProperties: false,
	};
}

function assertNeverInferenceField(field: never): never {
	throw new Error(`Missing MCP schema for inference field ${String(field)}.`);
}

function inferenceCredentialSchema(): InputSchema {
	return {
		type: "object",
		description: "Closed credential intent. Read results are always redacted.",
		properties: {
			mode: enumSchema(["inherit", "account_default", "none", "value"], "Credential intent."),
			secret: { type: "string", minLength: 1, description: "Required only for value; never returned." },
		},
		required: ["mode"],
		additionalProperties: false,
	};
}

function outputSchemaForMcpTool(name: string): InputSchema | undefined {
	switch (name) {
		case "get_profile": return profileOutputSchema();
		case "get_fixed_inference_configuration": return withRequired(bodySchema({
			annotation: canonicalAnnotationOutputSchema(),
			graphRevision: integerSchema("Inference graph snapshot revision."),
		}), ["annotation", "graphRevision"]);
		case "list_inference_configurations": return inferenceApiOutputSchema("configurations", inferenceConfigurationPageOutputSchema());
		case "get_inference_configuration": return inferenceApiOutputSchema("configuration", inferenceConfigurationOutputSchema());
		case "list_inference_parent_candidates": return inferenceApiOutputSchema("candidates", inferenceConfigurationPageOutputSchema());
		case "list_inference_configuration_children": return inferenceApiOutputSchema("children", inferenceConfigurationPageOutputSchema());
		case "get_inference_configuration_delete_impact":
		case "get_inference_configuration_parent_impact": return inferenceApiOutputSchema("impact", inferenceImpactOutputSchema());
		case "create_inference_configuration":
		case "update_profile":
		case "update_inference_configuration":
		case "rename_inference_configuration":
		case "reparent_inference_configuration":
		case "delete_inference_configuration": return inferenceMutationOutputSchema();
		case "list_bot_notifications": return ownedBotNotificationListOutputSchema();
		case "mark_bot_notifications_read": return mutationOutputSchema(ownedBotNotificationMarkReadOutputSchema());
		default: return undefined;
	}
}

function inferenceImpactOutputSchema(): InputSchema {
	return withRequired({
		type: "object",
		properties: {
			kind: enumSchema(["delete", "reparent"], "Impact operation."),
			configurationId: { type: "string" },
			parentId: { type: "string" },
			candidateParentId: { type: "string" },
			immediateChildren: { type: "integer", minimum: 0 },
			immediateDependentCount: { type: "integer", minimum: 0 },
			transitiveDependentCount: { type: "integer", minimum: 0 },
			affectedConfigurationCount: { type: "integer", minimum: 0 },
			changes: withRequired({
				type: "object",
				properties: Object.fromEntries([
					"effectiveModel", "effectiveBaseUrl", "credentialAvailability", "credentialSource", "providerAccess",
				].map((field) => [field, { type: "integer", minimum: 0 }])),
				additionalProperties: false,
			}, ["effectiveModel", "effectiveBaseUrl", "credentialAvailability", "credentialSource", "providerAccess"]),
			warnings: {
				type: "array",
				items: withRequired({
					type: "object",
					properties: {
						kind: enumSchema([
							"effective_model_changes", "effective_base_url_changes", "credential_availability_changes",
							"credential_source_changes", "provider_access_changes",
						], "Impact warning."),
						configurations: { type: "integer", minimum: 0 },
					},
					additionalProperties: false,
				}, ["kind", "configurations"]),
			},
		},
		additionalProperties: true,
	}, ["kind", "configurationId", "immediateDependentCount", "transitiveDependentCount", "affectedConfigurationCount", "changes", "warnings"]);
}

function profileOutputSchema(): InputSchema {
	return withRequired(bodySchema({
		profile: withRequired({
			type: "object",
			properties: {
				id: { type: "string" },
				handle: { type: "string" },
				inferenceConfigurations: withRequired(bodySchema({
					graphRevision: integerSchema("Inference graph snapshot revision."),
					accountDefault: canonicalAnnotationOutputSchema(),
					translation: canonicalAnnotationOutputSchema(),
				}), ["graphRevision"]),
			},
			additionalProperties: true,
		}, ["id", "handle", "inferenceConfigurations"]),
	}), ["profile"]);
}

function canonicalAnnotationOutputSchema(): InputSchema {
	return withRequired(bodySchema({
		kind: enumSchema(["canonical", "legacy_compatibility"], "Annotation state."),
		reference: withRequired(bodySchema({
			kind: enumSchema(["account_default", "translation", "world", "bot"], "Fixed consumer kind."),
			worldId: { type: "string" },
			botId: { type: "string" },
		}), ["kind"]),
		configuration: inferenceConfigurationSummaryOutputSchema(),
		effectiveModel: { type: "string" },
		reason: enumSchema(["graph_not_migrated"], "Legacy compatibility reason."),
	}), ["kind", "reference"]);
}

function inferenceConfigurationSummaryOutputSchema(): InputSchema {
	return withRequired({
		type: "object",
		properties: {
			id: { type: "string" },
			kind: enumSchema(["account_default", "translation", "world", "bot", "custom"], "Configuration kind."),
			identity: inferenceConfigurationIdentityOutputSchema(),
			parentId: { type: ["string", "null"] },
			displayName: { type: "string" },
			revision: { type: "integer", minimum: 1 },
			updatedAt: { type: "string" },
			credentialMode: enumSchema(["inherit", "account_default", "none", "value"], "Stored credential intent."),
			effectiveModel: { type: "string" },
			credentialAvailability: withRequired({
				type: "object",
				properties: { kind: enumSchema(["available", "explicit_none", "unavailable"], "Redacted credential state.") },
				additionalProperties: true,
			}, ["kind"]),
		},
		additionalProperties: true,
	}, ["id", "kind", "identity", "displayName", "revision", "updatedAt", "credentialMode", "effectiveModel", "credentialAvailability"]);
}

function inferenceConfigurationOutputSchema(): InputSchema {
	return withRequired({
		type: "object",
		properties: {
			id: { type: "string" },
			kind: enumSchema(["account_default", "translation", "world", "bot", "custom"], "Configuration kind."),
			identity: inferenceConfigurationIdentityOutputSchema(),
			revision: { type: "integer", minimum: 1 },
			graphRevision: { type: "integer", minimum: 0 },
			fields: inferenceConfigurationFieldsOutputSchema(),
			path: { type: "array", items: inferenceConfigurationPathEntryOutputSchema() },
		},
		additionalProperties: true,
	}, ["id", "kind", "identity", "revision", "graphRevision", "fields", "path"]);
}

function inferenceConfigurationIdentityOutputSchema(): InputSchema {
	return withRequired({
		type: "object",
		properties: {
			kind: enumSchema(["account_default", "translation", "world", "bot", "custom"], "Configuration identity kind."),
			worldId: { type: "string" }, worldHandle: { type: "string" },
			botId: { type: "string" }, botHandle: { type: "string" },
			homeWorldId: { type: "string" }, homeWorldHandle: { type: "string" },
			name: { type: "string" },
		},
		additionalProperties: false,
	}, ["kind"]);
}

function inferenceConfigurationFieldsOutputSchema(): InputSchema {
	return withRequired({
		type: "object",
		properties: { supportsPrefill: prefillInferenceConfigurationFieldOutputSchema() },
		propertyNames: { enum: [...inferenceConfigurationFields] },
		additionalProperties: genericInferenceConfigurationFieldOutputSchema(),
	}, [...inferenceConfigurationFields]);
}

function prefillInferenceConfigurationFieldOutputSchema(): InputSchema {
	const policy = withRequired({
		type: "object",
		properties: {
			request: { type: ["boolean", "null"] },
			reasoningShape: { enum: ["provider_default", "reasoning_off", "reasoning_on"] },
			applied: { type: "boolean" },
			adjustment: { type: ["string", "null"] },
			capability: { type: ["object", "null"] },
		},
		additionalProperties: false,
	}, ["request", "reasoningShape", "applied", "adjustment", "capability"]);
	return withRequired({
		type: "object",
		properties: {
			effective: { type: "boolean" },
			adjustment: withRequired({
				type: "object",
				properties: { kind: { enum: ["prefill_policy"] }, policy },
				additionalProperties: false,
			}, ["kind", "policy"]),
		},
		additionalProperties: true,
	}, ["effective", "adjustment"]);
}

function genericInferenceConfigurationFieldOutputSchema(): InputSchema {
	const outcomeProperties: Record<string, InputSchema> = {
		request: singleKeyDiscriminatedSchema({
			value: {},
			explicitNone: { type: "null" },
			targetDefault: { type: "null" },
			unset: { type: "null" },
		}),
		effective: {},
		provenance: inferenceFieldProvenanceOutputSchema(),
		adjustment: { type: ["object", "null"], additionalProperties: true },
	};
	const inheritedOutcomeSchema = withRequired({
		type: "object",
		properties: {
			request: { type: "object" },
			effective: {},
			provenance: { type: "object" },
			adjustment: { type: ["object", "null"] },
		},
		additionalProperties: false,
	}, ["request", "effective", "provenance", "adjustment"]);
	return withRequired({
		type: "object",
		properties: {
			override: withRequired({
				type: "object",
				properties: { kind: { type: "string" } },
				additionalProperties: true,
			}, ["kind"]),
			...outcomeProperties,
			inherited: inheritedOutcomeSchema,
		},
		additionalProperties: false,
	}, ["override", "request", "effective", "provenance", "adjustment", "inherited"]);
}

function inferenceFieldProvenanceOutputSchema(): InputSchema {
	const configurationSource = withRequired({
		type: "object",
		properties: {
			configurationId: { type: "string" },
			configurationKind: enumSchema(["translation", "world", "bot", "custom"], "Source configuration kind."),
			depth: { type: "integer", minimum: 0 },
		},
		additionalProperties: false,
	}, ["configurationId", "configurationKind", "depth"]);
	const accountDefaultSource = withRequired({
		type: "object",
		properties: {
			configurationId: { type: "string" },
			depth: { type: "integer", minimum: 0 },
		},
		additionalProperties: false,
	}, ["configurationId", "depth"]);
	const source = singleKeyDiscriminatedSchema({
		configuration: configurationSource,
		accountDefault: accountDefaultSource,
		bickrDefault: { type: "null" },
	});
	return singleKeyDiscriminatedSchema({
		unset: { type: "null" },
		configured: source,
	});
}

function singleKeyDiscriminatedSchema(properties: Record<string, InputSchema>): InputSchema {
	return {
		type: "object",
		properties,
		additionalProperties: false,
		minProperties: 1,
		maxProperties: 1,
	};
}

function inferenceConfigurationPathEntryOutputSchema(): InputSchema {
	return withRequired({
		type: "object",
		properties: {
			id: { type: "string" }, displayName: { type: "string" }, revision: { type: "integer", minimum: 1 },
			kind: enumSchema(["account_default", "translation", "world", "bot", "custom"], "Path entry kind."),
			// The selected configuration already carries the fully typed identity.
			// Repeating that schema for every path item breaches MCP's portable
			// schema bound because this subset cannot use $ref.
			identity: { type: "object" },
		},
		additionalProperties: false,
	}, ["id", "displayName", "revision", "kind", "identity"]);
}

function inferenceConfigurationPageOutputSchema(): InputSchema {
	return withRequired({
		type: "object",
		properties: {
			items: { type: "array", items: inferenceConfigurationSummaryOutputSchema() },
			nextCursor: { type: "string" },
		},
		additionalProperties: true,
	}, ["items"]);
}

function inferenceApiOutputSchema(field: string, schema: InputSchema): InputSchema {
	return withRequired({
		type: "object",
		properties: {
			ok: { type: "boolean" },
			data: withRequired({ type: "object", properties: { [field]: schema }, additionalProperties: true }, [field]),
		},
		additionalProperties: true,
	}, ["ok", "data"]);
}

function inferenceMutationOutputSchema(): InputSchema {
	return mutationOutputSchema({ type: ["object", "null"], additionalProperties: true });
}

function mutationOutputSchema(resultSchema: InputSchema): InputSchema {
	return withRequired({
		type: "object",
		properties: {
			results: { type: "array", items: withRequired({
				type: "object",
				properties: {
					operationId: { type: "string" },
					status: enumSchema(["succeeded", "failed", "indeterminate"], "Mutation result status."),
					result: resultSchema,
					resultWarning: { type: "object", additionalProperties: true },
					error: { type: "object", additionalProperties: true },
				},
				additionalProperties: false,
			}, ["operationId", "status"]) },
			succeeded: { type: "integer", minimum: 0 },
			failed: { type: "integer", minimum: 0 },
			indeterminate: { type: "integer", minimum: 0 },
		},
		additionalProperties: false,
	}, ["results", "succeeded", "failed", "indeterminate"]);
}

function ownedBotNotificationListOutputSchema(): InputSchema {
	const localizedText = withRequired({
		type: "object",
		properties: { lang: { type: ["string", "null"] }, text: { type: "string" } },
		additionalProperties: false,
	}, ["lang", "text"]);
	const notification = withRequired({
		type: "object",
		properties: {
			kind: { type: "string", enum: ["stored", "follower_activity"] },
			id: { type: "string" },
			botId: { type: "string" },
			worldId: { type: "string" },
			notificationType: { type: "string" },
			createdAt: { type: "string" },
			message: localizedText,
			sourceObjectId: { type: "string" },
			event: { type: "object", description: "Structured notification event, as the participant receives it.", additionalProperties: true },
		},
		additionalProperties: false,
	}, ["kind", "id", "botId", "worldId", "notificationType", "createdAt", "message"]);
	return withRequired({
		type: "object",
		properties: {
			botId: { type: "string" },
			notifications: { type: "array", items: notification },
			unavailableCount: { type: "integer", minimum: 0 },
			hasMore: { type: "boolean" },
			nextCursor: { type: "string" },
		},
		additionalProperties: false,
	}, ["botId", "notifications", "unavailableCount", "hasMore"]);
}

function ownedBotNotificationMarkReadOutputSchema(): InputSchema {
	// Null for the same reason as every mutation result: a committed operation
	// whose presentation failed reports `result: null` with a warning.
	return withRequired({
		type: ["object", "null"],
		properties: {
			botId: { type: "string" },
			markedReadCount: { type: "integer", minimum: 0 },
			notPendingCount: { type: "integer", minimum: 0 },
		},
		additionalProperties: false,
	}, ["botId", "markedReadCount", "notPendingCount"]);
}

function contextBudgetBodySchema(): InputSchema {
	return withRequired(bodySchema({
		configurationId: stringSchema("Optional owned reusable inference configuration for a settings what-if; defaults to this participant's fixed configuration."),
		lang: requiredLanguageSchema("Selected bot language for this context budget estimate."),
		includeLanguageInSystemPrompt: { type: ["boolean", "null"], description: "Whether to include the selected language in the system prompt, or null to inherit." },
		displayName: localizedTextSchema("Bot display name for the estimate. lang must match the selected bot language."),
		prompt: localizedTextSchema("Bot prompt for the estimate. lang must match the selected bot language."),
		shortBio: localizedTextSchema("Bot short bio for the estimate. lang must match the selected bot language."),
		toolSettings: objectSchema("Optional tool settings for the estimate."),
		postingSettings: objectSchema("Optional posting settings for the estimate."),
		tickSettings: objectSchema("Optional tick settings for the estimate."),
	}), ["lang", "prompt"]);
}

function arraySchema(description: string): InputSchema {
	return { type: "array", description, items: { type: "string" } };
}

function enumSchema(values: readonly (string | number)[], description: string): InputSchema {
	if (values.length === 0) {
		throw new Error("MCP enum schemas must contain at least one value.");
	}
	const valueType = typeof values[0];
	if (!values.every((value) => typeof value === valueType)) {
		throw new Error("MCP enum schemas cannot mix string and numeric values.");
	}
	return { type: valueType === "number" ? "integer" : "string", enum: values, description };
}

function text(value: unknown, label: string): string {
	if (typeof value !== "string" || !value.trim()) {
		throw new Error(`${label} is required.`);
	}
	return value.trim();
}

function integerArgument(value: unknown, label: string): number {
	if (typeof value !== "number" || !Number.isInteger(value)) {
		throw new InputError(`${label} must be an integer.`);
	}
	return value;
}

function valueString(value: unknown): string | null {
	if (value === undefined || value === null || value === "") {
		return null;
	}
	return String(value);
}

/**
 * Preserve an explicitly provided empty cursor (`""`) so cursor decoders reject
 * it as invalid rather than silently restarting at the first page (spec 3.13 & 9).
 */
function optionalCursorArgument(value: unknown): string | null {
	if (value === undefined || value === null) {
		return null;
	}
	return String(value);
}

function recordValue(value: unknown, label: string): Record<string, unknown> {
	if (!value || typeof value !== "object" || Array.isArray(value)) {
		throw new Error(`${label} must be a JSON object.`);
	}
	return value as Record<string, unknown>;
}

function mcpEntityLanguageBody(args: Record<string, unknown>): Record<string, unknown> {
	const body: Record<string, unknown> = { ...args };
	if (Object.hasOwn(body, "lang")) {
		body.language = body.lang;
		delete body.lang;
	}
	return body;
}

function instructionsLanguageSchema(operation: "create" | "update"): InputSchema {
	return {
		type: "string", enum: operation === "create" ? newBotInstructionLanguageChoices : botInstructionLanguageChoices,
		description: operation === "create"
			? "Language code for Bickr instructions and tool descriptions, or auto to follow the primary language. Auto uses English for unset or unsupported languages. Omission uses fixed English."
			: "Bickr instruction and tool description language code. auto follows the primary language (English if unset or unsupported). source inherits a linked clone source. Omission keeps the preference.",
	};
}

function botTickSettingsSchema(): InputSchema {
	const nullableInteger = (minimum: number, maximum: number): InputSchema => ({
		type: ["integer", "null"], minimum, maximum,
	});
	return {
		type: "object", description: "Visit schedule and loop limits. Null clears optional overrides. Omitted fields stay unchanged.",
		properties: {
			enabled: { type: "boolean" },
			intervalSeconds: { type: "integer", minimum: 30, maximum: botTickIntervalSecondsMax, description: "Seconds between visits. One year is 365 days." },
			allowEarlyLogOff: { type: ["boolean", "null"] },
			contextWindowTokens: nullableInteger(contextWindowTokensMin, contextWindowTokensMax),
			compactionThreshold: { type: "number", minimum: 0.2, maximum: 0.95 },
			compactionSummaryPercent: nullableInteger(1, 50),
			compactionMaxCharacters: nullableInteger(1, 1_000_000),
			maxToolCallsPerTick: nullableInteger(1, 32),
			maxSuccessfulToolCallsPerIteration: nullableInteger(1, 32),
			maxGeneratedTokensPerTick: nullableInteger(1, 1_000_000),
			maxGeneratedTokensPerIteration: nullableInteger(1, 1_000_000),
			maxGeneratedTokensPerRequest: {
				...nullableInteger(maxGeneratedTokensPerRequestMin, maxGeneratedTokensPerRequestMax),
				description: "Output limit of one model reply. At most half of contextWindowTokens.",
			},
		}, additionalProperties: false,
	};
}

function botLanguageBody(operation: "create" | "update", ...keys: string[]): (args: Record<string, unknown>) => Record<string, unknown> {
	const body = withoutMcpKeys("instructionsLanguage", ...keys);
	return (args) => ({
		...body(args),
		...(args.instructionsLanguage === undefined ? {} : { instructionLanguage: operation === "create"
			? newBotInstructionLanguagePreferenceFromChoice(args.instructionsLanguage)
			: instructionLanguagePreferenceFromChoice(args.instructionsLanguage) }),
	});
}

function withoutMcpKeys(...keys: string[]): (args: Record<string, unknown>) => Record<string, unknown> {
	return (args) => mcpEntityLanguageBody(withoutKeys(...keys)(args));
}

function withoutKeys(...keys: string[]): (args: Record<string, unknown>) => Record<string, unknown> {
	return (args) => {
		const blocked = new Set(keys);
		return Object.fromEntries(Object.entries(args).filter(([key, value]) => !blocked.has(key) && value !== undefined));
	};
}

function notificationListScope(args: Record<string, unknown>): { scopeType: "all" } | { scopeType: "world" | "bot"; scopeId: string } {
	if (args.scopeType === "world" || args.scopeType === "bot") {
		return { scopeType: args.scopeType, scopeId: text(args.scopeId, "Scope ID") };
	}
	return { scopeType: "all" };
}

function notificationReadScope(args: Record<string, unknown>): { scopeType: "all" } | { scopeType: "world" | "bot"; scopeId: string } {
	return notificationListScope(args);
}

/** Absent anchor arguments stay absent, so the sweep marks nothing rather than guessing. */
function notificationReadAnchorArgs(args: Record<string, unknown>): Record<string, unknown> | undefined {
	const notificationId = valueString(args.anchorNotificationId);
	const createdAt = valueString(args.anchorCreatedAt);
	return notificationId === null && createdAt === null ? undefined : { notificationId, createdAt };
}

function subscriptionScopeType(value: unknown): "world" | "forum" | "thread" | "comment" | "bot" {
	if (value === "world" || value === "forum" || value === "thread" || value === "comment" || value === "bot") {
		return value;
	}
	throw new Error("Subscription scope type is required.");
}
