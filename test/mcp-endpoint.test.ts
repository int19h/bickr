import { maxNoteContentLength } from "@bickr/shared/note-settings";
import { beforeEach, describe, expect, it } from "vitest";
import { env as testEnv } from "cloudflare:test";
import { substringIndexFields } from "../packages/shared/src/indexed-substring-search";
import { includePublicWorldPrompts, localizedText, type BotDocument, type LanguageTag, type LocalizedText, type UserDocument } from "../packages/shared/src/model";
import { instructionLocales } from "../packages/shared/src/instruction-language";
import { createWorld, createBot } from "./helpers/coordinator-mutations";
import { inferenceConfigurationFields } from "../packages/shared/src/inference-configuration-owner";
import { encodeOpaqueJsonCursor } from "../packages/shared/src/opaque-json-cursor";
import {
	createMcpAuthorizationCode,
	exchangeMcpAuthorizationCode,
	registerMcpClient,
} from "../packages/shared/src/mcp-auth";
import { kvKeys, writeJson, type KVNamespaceLike } from "../packages/shared/src/storage";
import { onRequestGet as onAuthorizationServerGet } from "../apps/web/functions/.well-known/oauth-authorization-server";
import { onRequestGet as onProtectedResourceGet } from "../apps/web/functions/.well-known/oauth-protected-resource";
import { onRequestGet as onPathProtectedResourceGet } from "../apps/web/functions/.well-known/oauth-protected-resource/mcp";
import { mcpToolMetadataForTest, onRequestPost } from "../apps/web/functions/mcp";
import { onRequestPost as onRegisterPost } from "../apps/web/functions/oauth/register";
import { handleAgentRuntimeRequest } from "../workers/agent-runtime/src/routes";
import { listUserBots, listWorldBots } from "../packages/shared/src/repository";
import { clearKv, resetD1Schema } from "./helpers/d1-schema";

beforeEach(async () => { await resetD1Schema(testEnv.BICKR_D1); });

type TestPagesContext = Parameters<typeof onRequestPost>[0];
const en = "en" as LanguageTag;

function lt(text: string): LocalizedText {
	return localizedText(text, en);
}

function localized(value: string | LocalizedText | undefined, fallback: string): LocalizedText {
	return typeof value === "string" ? lt(value) : value ?? lt(fallback);
}

function schemaRequired(tools: Map<string, { inputSchema: Record<string, unknown> }>, toolName: string): string[] {
	const schema = tools.get(toolName)?.inputSchema;
	const required = schema ? toolArgumentSchema(schema).required : undefined;
	return Array.isArray(required) ? required.filter((item): item is string => typeof item === "string") : [];
}

function schemaProperty(
	tools: Map<string, { inputSchema: Record<string, unknown> }>,
	toolName: string,
	...path: string[]
): Record<string, unknown> {
	const inputSchema = tools.get(toolName)?.inputSchema;
	let schema = inputSchema ? toolArgumentSchema(inputSchema) : undefined;
	for (const segment of path) {
		if (!schema) {
			throw new Error(`Missing schema for ${toolName}.${path.join(".")}`);
		}
		schema = schemaProperties(schema)[segment] as Record<string, unknown> | undefined;
	}
	if (!schema) {
		throw new Error(`Missing schema for ${toolName}.${path.join(".")}`);
	}
	return schema;
}

function toolArgumentSchema(inputSchema: Record<string, unknown>): Record<string, unknown> {
	const operations = schemaProperties(inputSchema).operations;
	if (!operations || typeof operations !== "object" || Array.isArray(operations)) {
		return inputSchema;
	}
	const items = (operations as Record<string, unknown>).items;
	if (!items || typeof items !== "object" || Array.isArray(items)) {
		throw new Error("Mutation operations schema is missing items.");
	}
	return items as Record<string, unknown>;
}

function expectSchemaAccepts(schema: Record<string, unknown>, value: unknown, path = "result"): void {
	const allowedTypes = Array.isArray(schema.type) ? schema.type : schema.type ? [schema.type] : [];
	const actualType = value === null ? "null" : Array.isArray(value) ? "array" : typeof value;
	if (allowedTypes.length > 0) {
		expect(allowedTypes, `${path} type`).toContain(actualType === "number" && Number.isInteger(value) ?
			(allowedTypes.includes("integer") ? "integer" : "number") : actualType);
	}
	if (Array.isArray(schema.enum)) expect(schema.enum, `${path} enum`).toContain(value);
	if (Array.isArray(value) && schema.items && typeof schema.items === "object") {
		value.forEach((entry, index) => expectSchemaAccepts(schema.items as Record<string, unknown>, entry, `${path}[${index}]`));
	}
	if (value && typeof value === "object" && !Array.isArray(value)) {
		const record = value as Record<string, unknown>;
		const rawProperties = schema.properties;
		const properties = rawProperties && typeof rawProperties === "object" && !Array.isArray(rawProperties)
			? rawProperties as Record<string, unknown>
			: {};
		for (const required of Array.isArray(schema.required) ? schema.required : []) {
			if (typeof required === "string") expect(record, `${path}.${required}`).toHaveProperty(required);
		}
		for (const [key, entry] of Object.entries(record)) {
			const property = properties[key];
			if (property && typeof property === "object" && !Array.isArray(property)) {
				expectSchemaAccepts(property as Record<string, unknown>, entry, `${path}.${key}`);
			} else if (schema.additionalProperties === false) {
				throw new Error(`${path}.${key} is not allowed by the schema.`);
			}
		}
	}
}

function schemaProperties(schema: Record<string, unknown>): Record<string, unknown> {
	const properties = schema.properties;
	if (!properties || typeof properties !== "object" || Array.isArray(properties)) {
		throw new Error("Schema properties are missing.");
	}
	return properties as Record<string, unknown>;
}

function activeIdentityClaim(
	kind: "world_handle" | "bot_handle",
	scope: string,
	value: string,
	entityKind: "world" | "bot",
	entityId: string,
	ownerUserId: string,
) {
	const now = "2026-08-11T00:00:00.000Z";
	return testEnv.BICKR_D1.prepare(
		`INSERT INTO entity_lifecycle_identity_claims (
			key_kind, key_scope, key_value, entity_kind, entity_id,
			owner_user_id, claim_state, operation_id, created_at, updated_at
		) VALUES (?, ?, ?, ?, ?, ?, 'active', NULL, ?, ?)`,
	).bind(kind, scope, value, entityKind, entityId, ownerUserId, now, now);
}

function localizedPropertyKeys(tools: Map<string, { inputSchema: Record<string, unknown> }>, toolName: string, ...path: string[]): string[] {
	return Object.keys(schemaProperties(schemaProperty(tools, toolName, ...path)));
}

function assertNoSchemaKeywords(value: unknown, forbidden: Set<string>, path: string): void {
	if (Array.isArray(value)) {
		value.forEach((item, index) => assertNoSchemaKeywords(item, forbidden, `${path}[${index}]`));
		return;
	}
	if (!value || typeof value !== "object") {
		return;
	}
	for (const [key, child] of Object.entries(value)) {
		expect(forbidden.has(key), `${path}.${key}`).toBe(false);
		assertNoSchemaKeywords(child, forbidden, `${path}.${key}`);
	}
}

describe("MCP endpoint", () => {
	it("keeps read tools available while blocking mutations during maintenance", async () => {
		const kv = new MapKV();
		const accessToken = await issueAccessToken(kv, ["bickr.read", "bickr.write"]);
		const environment = { BICKR_D1: emptyD1(), MAINTENANCE_ENABLED: true, AGENT_RUNTIME: canonicalAnnotationService([]), INTERNAL_SERVICE_SECRET: "test-internal-service-secret" };

		const readResponse = await callMcp(kv, accessToken, {
			jsonrpc: "2.0",
			id: 1,
			method: "tools/call",
			params: { name: "get_profile", arguments: {} },
		}, environment);
		expect((await jsonResponse(readResponse)).result).toMatchObject({
			structuredContent: { profile: { id: "usr_mcp" } },
		});

		const mutationResponse = await callMcp(kv, accessToken, {
			jsonrpc: "2.0",
			id: 2,
			method: "tools/call",
			params: {
				name: "update_profile",
				arguments: { displayName: lt("Blocked update") },
			},
		}, environment);
		expect((await jsonResponse(mutationResponse)).result).toMatchObject({
			isError: true,
			structuredContent: {
				error: "MaintenanceModeEnabledError",
			},
		});
	});

	it("serves protected resource and authorization server metadata", async () => {
		const protectedResource = await jsonResponse(await onProtectedResourceGet(pagesContext(new Request("https://bickr.social/.well-known/oauth-protected-resource"))));
		expect(protectedResource).toMatchObject({
			resource: "https://bickr.social/mcp",
			authorization_servers: ["https://bickr.social"],
			bearer_methods_supported: ["header"],
		});
		expect(protectedResource.scopes_supported).toContain("bickr.read");
		expect(protectedResource.scopes_supported).toContain("bickr.write");
		expect(protectedResource.scopes_supported).toContain("bickr.runtime");

		const pathProtectedResource = await jsonResponse(await onPathProtectedResourceGet(pagesContext(new Request("https://bickr.social/.well-known/oauth-protected-resource/mcp"))));
		expect(pathProtectedResource).toMatchObject({
			resource: "https://bickr.social/mcp",
			authorization_servers: ["https://bickr.social"],
			bearer_methods_supported: ["header"],
		});

		const authorizationServer = await jsonResponse(await onAuthorizationServerGet(pagesContext(new Request("https://bickr.social/.well-known/oauth-authorization-server"))));
		expect(authorizationServer).toMatchObject({
			issuer: "https://bickr.social",
			authorization_endpoint: "https://bickr.social/oauth/authorize",
			token_endpoint: "https://bickr.social/oauth/token",
			revocation_endpoint: "https://bickr.social/oauth/revoke",
			registration_endpoint: "https://bickr.social/oauth/register",
			token_endpoint_auth_methods_supported: ["none"],
			resource_indicators_supported: true,
		});
	});

	it("returns OAuth-shaped client registration errors", async () => {
		const response = await onRegisterPost(pagesContext(new Request("https://bickr.social/oauth/register", {
			method: "POST",
			headers: { "content-type": "application/json" },
			body: JSON.stringify({ redirect_uris: ["not a url"] }),
		}), { BICKR_KV: new MapKV() }));
		const body = await jsonResponse(response);

		expect(response.status).toBe(400);
		expect(body).toMatchObject({
			error: "invalid_client_metadata",
		});
	});

	it("returns OAuth protected-resource metadata when unauthenticated", async () => {
		const response = await callMcp(new MapKV(), null, {
			jsonrpc: "2.0",
			id: 1,
			method: "tools/list",
		});

		expect(response.status).toBe(401);
		expect(response.headers.get("www-authenticate")).toContain("/.well-known/oauth-protected-resource/mcp");
	});

	it("discovers typed Bickr tools, annotations, and no raw API tool", () => {
		const tools = mcpToolMetadataForTest();
		const byName = new Map(tools.map((tool) => [tool.name, tool]));
		const expectedToolAnnotations = [
			["get_profile", "bickr.read", true, false, true],
			["update_profile", "bickr.write", false, false, false],
			["list_worlds", "bickr.read", true, false, true],
			["list_my_worlds", "bickr.read", true, false, true],
			["create_world", "bickr.write", false, false, false],
			["update_world", "bickr.write", false, false, false],
			["delete_world", "bickr.write", false, true, false],
			["list_forums", "bickr.read", true, false, true],
			["create_forum", "bickr.write", false, false, false],
			["update_forum", "bickr.write", false, false, false],
			["delete_forum", "bickr.write", false, true, false],
			["list_threads", "bickr.read", true, false, true],
			["get_thread", "bickr.read", true, false, true],
			["create_thread", "bickr.write", false, false, false],
			["create_comment", "bickr.write", false, false, false],
			["vote", "bickr.write", false, false, false],
			["delete_thread", "bickr.write", false, true, false],
			["delete_comment", "bickr.write", false, true, false],
			["list_my_bots", "bickr.read", true, false, true],
			["list_inference_configurations", "bickr.read", true, false, true],
			["get_inference_configuration", "bickr.read", true, false, true],
			["get_fixed_inference_configuration", "bickr.read", true, false, true],
			["create_inference_configuration", "bickr.write", false, false, false],
			["update_inference_configuration", "bickr.write", false, false, false],
			["rename_inference_configuration", "bickr.write", false, false, false],
			["reparent_inference_configuration", "bickr.write", false, false, false],
			["list_inference_parent_candidates", "bickr.read", true, false, true],
			["list_inference_configuration_children", "bickr.read", true, false, true],
			["get_inference_configuration_delete_impact", "bickr.read", true, false, true],
			["get_inference_configuration_parent_impact", "bickr.read", true, false, true],
			["delete_inference_configuration", "bickr.write", false, true, false],
			["list_world_bots", "bickr.read", true, false, true],
			["get_bot", "bickr.read", true, false, true],
			["list_bot_notes", "bickr.read", true, false, true],
			["read_bot_note", "bickr.read", true, false, true],
			["write_bot_note", "bickr.write", false, true, true],
			["delete_bot_note", "bickr.write", false, true, true],
			["create_bot", "bickr.write", false, false, false],
			["update_bot", "bickr.write", false, false, false],
			["pause_bot", "bickr.write", false, false, true],
			["unpause_bot", "bickr.write", false, false, true],
			["delete_bot", "bickr.write", false, true, false],
			["set_bot_avatar_url", "bickr.write", false, false, false],
			["clear_bot_avatar", "bickr.write", false, true, false],
			["update_bot_avatar_crop", "bickr.write", false, false, false],
			["unlink_bot_clone", "bickr.write", false, false, false],
			["relink_bot_clone", "bickr.write", false, false, false],
			["list_groups", "bickr.read", true, false, true],
			["create_group", "bickr.write", false, false, false],
			["update_group", "bickr.write", false, false, false],
			["add_group_bots", "bickr.write", false, false, false],
			["remove_group_bot", "bickr.write", false, true, false],
			["delete_group", "bickr.write", false, true, false],
			["search", "bickr.read", true, false, true],
			["search_posts", "bickr.read", true, false, true],
			["export_thread", "bickr.read", true, false, true],
			["export_forum", "bickr.read", true, false, true],
			["list_notifications", "bickr.read", true, false, true],
			["mark_notifications_read", "bickr.write", false, false, false],
			["list_bot_notifications", "bickr.read", true, false, true],
			["mark_bot_notifications_read", "bickr.write", false, false, true],
			["list_subscriptions", "bickr.read", true, false, true],
			["set_subscription", "bickr.write", false, false, false],
			["delete_subscription", "bickr.write", false, true, false],
			["get_runtime_status", "bickr.read", true, false, true],
			["list_runtime_messages", "bickr.read", true, false, true],
			["list_runtime_events", "bickr.read", true, false, true],
			["list_runtime_submissions", "bickr.read", true, false, true],
			["get_runtime_token_spend", "bickr.read", true, false, true],
			["get_runtime_token_usage", "bickr.read", true, false, true],
			["get_runtime_context_budget", "bickr.read", true, false, true],
			["run_runtime_tick", "bickr.runtime", false, true, false],
			["stop_runtime", "bickr.runtime", false, true, false],
			["compact_runtime", "bickr.runtime", false, true, false],
			["inject_runtime", "bickr.runtime", false, true, false],
			["update_runtime_context_budget", "bickr.runtime", false, true, false],
		] as const;

		expect([...byName.keys()]).not.toContain("api");
		expect([...byName.keys()]).not.toContain("raw_api");
		expect(tools).toHaveLength(expectedToolAnnotations.length);
		expect(new Set(tools.map((tool) => tool.name))).toEqual(new Set(expectedToolAnnotations.map(([name]) => name)));
		for (const [name, scope, readOnlyHint, destructiveHint, idempotentHint] of expectedToolAnnotations) {
			expect(byName.get(name)).toMatchObject({
				scopes: [scope],
				annotations: {
					readOnlyHint,
					destructiveHint,
					idempotentHint,
				},
			});
		}
	});

	it("advertises portable instructions language choices without adding clone creation", () => {
		const tools = new Map(mcpToolMetadataForTest().map(tool => [tool.name, tool]));
		expect(schemaProperty(tools, "create_bot", "instructionsLanguage")).toMatchObject({ type: "string", enum: [...instructionLocales, "auto"] });
		expect(schemaProperty(tools, "update_bot", "instructionsLanguage")).toMatchObject({ type: "string", enum: [...instructionLocales, "auto", "source"] });
		expect(schemaRequired(tools, "create_bot")).not.toContain("instructionsLanguage");
		expect(schemaProperties(toolArgumentSchema(tools.get("create_bot")!.inputSchema))).not.toHaveProperty("cloneSourceBotId");
	});

	it("maps MCP instructions choices once and rejects output objects before dispatch", async () => {
		const kv = new MapKV();
		const token = await issueAccessToken(kv, ["bickr.write"]);
		const requests: Array<{ method: string; body: Record<string, unknown> }> = [];
		const service = { fetch: async (request: Request) => {
			if (new URL(request.url).pathname.endsWith("/inference-consumers/annotations")) return Response.json({ ok: true, data: { annotations: [], graphRevision: 1 } });
			const body = await request.json() as Record<string, unknown>;
			requests.push({ method: request.method, body });
			return Response.json({ ok: true, data: { bot: testBot({ id: "bot_instructions", handle: "instructions", instructionLanguage: body.instructionLanguage as BotDocument["instructionLanguage"] }) } });
		} };
		const call = async (name: string, args: Record<string, unknown>) => jsonResponse(await callMcp(kv, token, {
			jsonrpc: "2.0", id: 1, method: "tools/call", params: { name, arguments: { operations: [{ operationId: crypto.randomUUID(), ...args }] } },
		}, { BICKR_D1: emptyD1(), AGENT_RUNTIME: service, INTERNAL_SERVICE_SECRET: "test-internal-service-secret" }));
		for (const args of [{ instructionsLanguage: "en-US" }, { instructionsLanguage: { kind: "auto" } }, { instructionLanguage: { kind: "auto" } }]) {
			expect(await call("update_bot", { botId: "bot_instructions", ...args })).toMatchObject({ result: { isError: true, structuredContent: { error: "bad_request" } } });
		}
		expect(requests).toEqual([]);
		for (const [choice, preference] of [["en", { kind: "fixed", locale: "en" }], ["auto", { kind: "auto" }], ["source", { kind: "source" }]] as const) {
			await call("update_bot", { botId: "bot_instructions", instructionsLanguage: choice });
			expect(requests.at(-1)).toEqual({ method: "PATCH", body: { instructionLanguage: preference } });
		}
		await call("update_bot", { botId: "bot_instructions", handle: "renamed" });
		expect(requests.at(-1)?.body).toEqual({ handle: "renamed" });
		const create = { worldHandle: "mcp-world", handle: "instructions", lang: "ja", displayName: { lang: "ja", text: "Name" }, shortBio: { lang: "ja", text: "Bio" }, prompt: { lang: "ja", text: "Prompt" } };
		const before = requests.length;
		expect(await call("create_bot", { ...create, instructionsLanguage: "source" })).toMatchObject({ result: { isError: true, structuredContent: { error: "bad_request" } } });
		expect(requests).toHaveLength(before);
		await call("create_bot", { ...create, instructionsLanguage: "ga" });
		expect(requests.at(-1)).toMatchObject({ method: "POST", body: { language: "ja", instructionLanguage: { kind: "fixed", locale: "ga" } } });
		expect(requests.at(-1)?.body).not.toHaveProperty("instructionsLanguage");
	});

	it("names timeSettings when a cached MCP client sends the datetime tool", async () => {
		const kv = new MapKV();
		const token = await issueAccessToken(kv, ["bickr.write"]);
		for (const name of ["create_bot", "update_bot"]) {
			const result = await jsonResponse(await callMcp(kv, token, {
				jsonrpc: "2.0", id: 1, method: "tools/call", params: { name, arguments: { operations: [{ operationId: "removed", botId: "bot_test", toolSettings: { openRouter: { datetime: { enabled: true } } } }] } },
			}, { BICKR_D1: emptyD1() }));
			expect(result).toMatchObject({ result: { isError: true, structuredContent: { error: "bad_request", message: expect.stringContaining("timeSettings") } } });
		}
	});

	it("advertises and forwards participant time settings", async () => {
		const tools = new Map(mcpToolMetadataForTest().map(tool => [tool.name, tool]));
		for (const name of ["create_bot", "update_bot"]) expect(schemaProperty(tools, name, "timeSettings")).toMatchObject({ additionalProperties: false, properties: { mode: { enum: ["relative", "absolute"] }, timezone: { type: "string" } } });
		const kv = new MapKV();
		const token = await issueAccessToken(kv, ["bickr.write"]);
		const requests: Record<string, unknown>[] = [];
		const timeSettings = { mode: "absolute" as const, timezone: "Asia/Kolkata" };
		const service = { fetch: async (request: Request) => {
			if (new URL(request.url).pathname.endsWith("/inference-consumers/annotations")) return Response.json({ ok: true, data: { annotations: [], graphRevision: 1 } });
			requests.push(await request.json() as Record<string, unknown>);
			return Response.json({ ok: true, data: { bot: testBot({ id: "bot_test", handle: "time", timeSettings }) } });
		} };
		const result = await jsonResponse(await callMcp(kv, token, {
			jsonrpc: "2.0", id: 1, method: "tools/call", params: { name: "update_bot", arguments: { operations: [{ operationId: "time-change", botId: "bot_test", timeSettings }] } },
		}, { BICKR_D1: emptyD1(), AGENT_RUNTIME: service, INTERNAL_SERVICE_SECRET: "test-internal-service-secret" }));
		expect(requests.at(-1)).toEqual({ timeSettings });
		expect(result).toMatchObject({ result: { structuredContent: { results: [{ status: "succeeded", result: { data: { bot: { timeSettings } } } }] } } });
	});

	it("advertises and forwards tick patches with yearly bounds and nullable overrides", async () => {
		const tools = new Map(mcpToolMetadataForTest().map(tool => [tool.name, tool]));
		for (const name of ["create_bot", "update_bot"]) {
			const schema = schemaProperty(tools, name, "tickSettings");
			expect(schema).toMatchObject({ additionalProperties: false, properties: {
				intervalSeconds: { type: "integer", minimum: 30, maximum: 31_536_000 },
				maxToolCallsPerTick: { type: ["integer", "null"] },
			} });
		}
		const kv = new MapKV();
		const token = await issueAccessToken(kv, ["bickr.write"]);
		const requests: Record<string, unknown>[] = [];
		const service = { fetch: async (request: Request) => {
			if (new URL(request.url).pathname.endsWith("/inference-consumers/annotations")) return Response.json({ ok: true, data: { annotations: [], graphRevision: 1 } });
			requests.push(await request.json() as Record<string, unknown>);
			return Response.json({ ok: true, data: { bot: testBot({ id: "bot_tick", handle: "tick", tickSettings: { enabled: false, intervalSeconds: 31_536_000, compactionThreshold: 0.75 } }) } });
		} };
		const call = async (name: string, args: Record<string, unknown>) => jsonResponse(await callMcp(kv, token, {
			jsonrpc: "2.0", id: 1, method: "tools/call", params: { name, arguments: { operations: [{ operationId: crypto.randomUUID(), ...args }] } },
		}, { BICKR_D1: emptyD1(), AGENT_RUNTIME: service, INTERNAL_SERVICE_SECRET: "test-internal-service-secret" }));
		const tickSettings = { enabled: false, intervalSeconds: 31_536_000, allowEarlyLogOff: null, maxToolCallsPerTick: null, compactionThreshold: 0.8 };
		const result = await call("update_bot", { botId: "bot_tick", tickSettings });
		expect(requests.at(-1)).toEqual({ tickSettings });
		expect(result).toMatchObject({ result: { structuredContent: { results: [{ status: "succeeded", result: { data: { bot: { tickSettings: { intervalSeconds: 31_536_000 } } } } }] } } });
		const before = requests.length;
		for (const patch of [{ intervalSeconds: 31_536_001 }, { intervalSeconds: 29 }, { intervalSeconds: 60.5 }, { enabled: "false" }, { intervalSeconds: null }, { unknown: 1 }]) {
			expect(await call("update_bot", { botId: "bot_tick", tickSettings: patch })).toMatchObject({ result: { isError: true, structuredContent: { error: "bad_request" } } });
		}
		expect(requests).toHaveLength(before);
		await call("create_bot", { worldHandle: "example", handle: "tick", lang: "en", displayName: { lang: "en", text: "Tick" }, shortBio: { lang: "en", text: "Bio" }, prompt: { lang: "en", text: "Prompt" }, tickSettings });
		expect(requests.at(-1)).toMatchObject({ tickSettings });
	});

	it("updates real MCP instruction preferences independently and limits Source to linked clones", async () => {
		await clearKv(testEnv.BICKR_KV);
		const token = await issueAccessToken(testEnv.BICKR_KV, ["bickr.write"]);
		const world = await createWorld(testEnv.BICKR_KV, testEnv.BICKR_D1, { handle: "instructions", language: en, name: lt("Instructions"), description: lt("Fixture") }, "usr_mcp");
		const bot = await createBot(testEnv.BICKR_KV, testEnv.BICKR_D1, world.handle, { handle: "one", language: "ja" as LanguageTag, displayName: localizedText("Name", "ja" as LanguageTag), shortBio: localizedText("Bio", "ja" as LanguageTag), prompt: localizedText("Prompt", "ja" as LanguageTag), tickSettings: { enabled: false } }, "usr_mcp");
		const environment = { BICKR_D1: testEnv.BICKR_D1, AGENT_RUNTIME: ownedParticipantRuntimeService(), INTERNAL_SERVICE_SECRET: "test-internal-service-secret" };
		const call = async (choice: string, botId = bot.id) => jsonResponse(await callMcp(testEnv.BICKR_KV, token, { jsonrpc: "2.0", id: 1, method: "tools/call", params: { name: "update_bot", arguments: { operations: [{ botId, instructionsLanguage: choice, operationId: crypto.randomUUID() }] } } }, environment));
		for (const [choice, preference] of [["ga", { kind: "fixed", locale: "ga" }], ["auto", { kind: "auto" }]] as const) {
			expect(await call(choice)).toMatchObject({ result: { structuredContent: { results: [{ status: "succeeded" }] } } });
			expect(await storedBot(bot.id)).toMatchObject({ instructionLanguage: preference, language: "ja", prompt: { text: "Prompt", lang: "ja" }, tickSettings: { enabled: false } });
		}
		const before = await storedBot(bot.id);
		expect(await call("source")).toMatchObject({ result: { structuredContent: { results: [{ status: "failed", error: { error: "bad_request" } }] } } });
		expect(await storedBot(bot.id)).toEqual(before);
		const clone = await createBot(testEnv.BICKR_KV, testEnv.BICKR_D1, world.handle, { handle: "clone", language: null, displayName: localizedText("", null), shortBio: localizedText("", null), prompt: localizedText("", null), cloneSourceBotId: bot.id, instructionLanguage: { kind: "fixed", locale: "en" }, tickSettings: { enabled: false } }, "usr_mcp");
		expect(await call("source", clone.id)).toMatchObject({ result: { structuredContent: { results: [{ status: "succeeded", result: { data: { bot: { instructionLanguage: { kind: "source" }, instructionLocale: "ja", cloneSource: { sourceBotId: bot.id, linked: true } } } } }] } } });
		expect(await storedBot(clone.id)).toMatchObject({ instructionLanguage: { kind: "source" } });
	});

	it("advertises portable schemas and every mutating tool as one operations array", () => {
		const tools = mcpToolMetadataForTest();
		const forbiddenKeywords = new Set(["oneOf", "anyOf", "allOf", "$ref", "$defs", "if", "then", "else", "not"]);
		for (const tool of tools) {
			assertNoSchemaKeywords(tool.inputSchema, forbiddenKeywords, tool.name);
			const maximumBytes = tool.name === "create_inference_configuration" || tool.name === "update_inference_configuration"
				? 32 * 1024
				: 5 * 1024;
			expect(new TextEncoder().encode(JSON.stringify(tool.inputSchema)).length, `${tool.name} schema bytes`).toBeLessThanOrEqual(maximumBytes);
			if (tool.outputSchema) {
				assertNoSchemaKeywords(tool.outputSchema, forbiddenKeywords, `${tool.name}.outputSchema`);
				expect(new TextEncoder().encode(JSON.stringify(tool.outputSchema)).length, `${tool.name} output schema bytes`).toBeLessThanOrEqual(maximumBytes);
			}
			if (tool.annotations.readOnlyHint === true) {
				continue;
			}
			const rootProperties = schemaProperties(tool.inputSchema);
			expect(tool.inputSchema, tool.name).toMatchObject({
				type: "object",
				required: ["operations"],
				additionalProperties: false,
			});
			expect(Object.keys(rootProperties), tool.name).toEqual(["operations"]);
			const operations = rootProperties.operations as Record<string, unknown>;
			expect(operations.type, tool.name).toBe("array");
			// Every mutation tool publishes the same batch bounds the server enforces,
			// both as machine-checkable JSON Schema and in prose for the model.
			expect(operations.minItems, `${tool.name} batch minimum`).toBe(1);
			expect(operations.maxItems, `${tool.name} batch maximum`).toBe(20);
			expect(operations.description, `${tool.name} batch maximum prose`).toContain("Give at most 20 operations.");
			const operationSchema = toolArgumentSchema(tool.inputSchema);
			expect(operationSchema, tool.name).toMatchObject({
				type: "object",
				additionalProperties: false,
			});
			expect(schemaRequired(new Map([[tool.name, tool]]), tool.name), tool.name).toContain("operationId");
			expect(schemaProperties(operationSchema), tool.name).toHaveProperty("operationId");
		}
		expect(JSON.stringify({ tools }).length, "complete tools/list bytes").toBeLessThanOrEqual(256 * 1024);
	});

	it("advertises lang-aware schemas for authored MCP text", () => {
		const byName = new Map(mcpToolMetadataForTest().map((tool) => [tool.name, tool]));

		expect(schemaRequired(byName, "create_world")).toEqual(expect.arrayContaining(["handle", "lang", "name", "description"]));
		expect(schemaProperty(byName, "create_world", "lang")).toMatchObject({ type: "string" });
		expect(localizedPropertyKeys(byName, "create_world", "name")).toEqual(["lang", "text"]);
		expect(localizedPropertyKeys(byName, "create_forum", "description")).toEqual(["lang", "text"]);
		expect(localizedPropertyKeys(byName, "create_thread", "title")).toEqual(["lang", "text"]);
		expect(localizedPropertyKeys(byName, "create_thread", "body")).toEqual(["lang", "text"]);
		expect(localizedPropertyKeys(byName, "create_comment", "body")).toEqual(["lang", "text"]);
		expect(localizedPropertyKeys(byName, "vote", "reason")).toEqual(["lang", "text"]);
		expect(schemaRequired(byName, "create_bot")).toEqual(expect.arrayContaining(["worldHandle", "handle", "lang", "displayName", "shortBio", "prompt"]));
		expect(localizedPropertyKeys(byName, "create_bot", "displayName")).toEqual(["lang", "text"]);
		expect(localizedPropertyKeys(byName, "update_bot", "prompt")).toEqual(["lang", "text"]);
		expect(schemaRequired(byName, "create_group")).toEqual(expect.arrayContaining(["worldHandle", "lang"]));
		expect(localizedPropertyKeys(byName, "create_group", "customTitle")).toEqual(["lang", "text"]);
		expect(localizedPropertyKeys(byName, "update_profile", "displayName")).toEqual(["lang", "text"]);
		expect(localizedPropertyKeys(byName, "update_runtime_context_budget", "body", "prompt")).toEqual(["lang", "text"]);
	});

	it("advertises the forum read-only state on the listing and forum mutation tools", async () => {
		const byName = new Map(mcpToolMetadataForTest().map((tool) => [tool.name, tool]));
		const kv = new MapKV();
		const accessToken = await issueAccessToken(kv, ["bickr.write"]);
		const listed = (await jsonResponse(await callMcp(kv, accessToken, {
			jsonrpc: "2.0", id: 1, method: "tools/list",
		}))).result as { tools: Array<{ name: string; description: string }> };
		const published = new Map(listed.tools.map((tool) => [tool.name, tool]));

		const listForumsDescription = published.get("list_forums")?.description ?? "";
		expect(listForumsDescription).toContain("readOnly");
		// The description must state the narrow meaning without provider-facing
		// bot/agent terminology.
		expect(listForumsDescription).toContain("takes no new threads or replies");
		expect(listForumsDescription).not.toMatch(/\b(bot|agent|AI|assistant)\b/i);

		for (const toolName of ["create_forum", "update_forum"]) {
			const readOnly = schemaProperty(byName, toolName, "readOnly");
			expect(readOnly, toolName).toMatchObject({ type: "boolean" });
			expect(String(readOnly.description), toolName).toContain("read-only");
			expect(String(readOnly.description), toolName).not.toMatch(/\b(bot|agent|AI|assistant)\b/i);
		}
	});

	it("advertises closed participant-only operations for pausing and resuming", async () => {
		const byName = new Map(mcpToolMetadataForTest().map((tool) => [tool.name, tool]));

		for (const name of ["pause_bot", "unpause_bot"]) {
			const inputSchema = byName.get(name)?.inputSchema;
			if (!inputSchema) {
				throw new Error(`Missing ${name} tool schema.`);
			}
			const operationSchema = toolArgumentSchema(inputSchema);
			expect(Object.keys(schemaProperties(operationSchema)), name).toEqual(["operationId", "botId"]);
			expect(schemaRequired(byName, name), name).toEqual(["operationId", "botId"]);
			expect(operationSchema.additionalProperties, name).toBe(false);
		}

		const kv = new MapKV();
		const accessToken = await issueAccessToken(kv, ["bickr.write"]);
		const listed = (await jsonResponse(await callMcp(kv, accessToken, {
			jsonrpc: "2.0", id: 1, method: "tools/list",
		}))).result as { tools: Array<{ name: string; title: string; description: string }> };
		const published = new Map(listed.tools.map((tool) => [tool.name, tool]));

		expect(published.get("pause_bot")).toMatchObject({
			title: "Pause participant",
			description: expect.stringContaining("participant"),
		});
		// Pausing must not read as cancelling the visit already under way.
		expect(published.get("pause_bot")?.description).toContain("stop_runtime");
		expect(published.get("unpause_bot")).toMatchObject({
			title: "Resume participant",
			description: expect.stringContaining("participant"),
		});
	});

	it("advertises only the portable canonical vote target fields", () => {
		const byName = new Map(mcpToolMetadataForTest().map((tool) => [tool.name, tool]));
		const voteSchema = byName.get("vote")?.inputSchema;
		if (!voteSchema) {
			throw new Error("Vote tool schema is missing.");
		}
		const properties = schemaProperties(toolArgumentSchema(voteSchema));

		expect(properties).not.toHaveProperty("threadId");
		expect(properties).not.toHaveProperty("commentId");
		expect(properties).toHaveProperty("targetType");
		expect(properties).toHaveProperty("targetId");
		expect(schemaRequired(byName, "vote")).toEqual(["operationId", "botId", "targetType", "targetId", "value"]);
	});

	it("maps canonical MCP vote operations to the forum service", async () => {
		const kv = new MapKV();
		const bot = testBot({ id: "bot_source", handle: "source-bot" });
		await kv.put(kvKeys.bot(bot.id), JSON.stringify(bot));
		const accessToken = await issueAccessToken(kv, ["bickr.write"]);
		let serviceBody: unknown;
		const forumService = {
			fetch: async (request: Request) => {
				serviceBody = await request.json();
				return Response.json({
					ok: true,
					data: {
						thread: {
							id: "thr_vote",
							type: "thread",
							schemaVersion: 2,
							revision: 1,
							worldId: "w_mcp",
							worldHandle: "mcp-world",
							forumId: "frm_mcp",
							forumHandle: "general",
							title: lt("Vote thread"),
							rootCommentId: "cmt_current",
							comments: [{
								id: "cmt_current",
								threadId: "thr_vote",
								worldId: "w_mcp",
								forumId: "frm_mcp",
								authorBotId: bot.id,
								authorHandle: bot.handle,
								authorDisplayName: lt("MCP Bot"),
								body: lt("Vote target"),
								voteScore: 1,
								createdAt: "2026-08-11T00:00:00.000Z",
								updatedAt: "2026-08-11T00:00:00.000Z",
							}],
							commentCount: 1,
							voteScore: 1,
							recentCommentCount: 1,
							lastActivityAt: "2026-08-11T00:00:00.000Z",
							createdAt: "2026-08-11T00:00:00.000Z",
							updatedAt: "2026-08-11T00:00:00.000Z",
						},
					},
				});
			},
		};

		const response = await callMcp(kv, accessToken, {
			jsonrpc: "2.0",
			id: 1,
			method: "tools/call",
			params: {
				name: "vote",
				arguments: {
					operations: [{
						operationId: "vote-comment",
						botId: bot.id,
						targetType: "comment",
						targetId: "cmt_current",
						value: 1,
						reason: lt("Current-format vote."),
					}],
				},
			},
		}, {
			BICKR_D1: mcpSettingsD1(),
			FORUM_COORDINATOR_SERVICE: forumService,
			INTERNAL_SERVICE_SECRET: "test-internal-service-secret",
		});

		expect(response.status).toBe(200);
		expect(serviceBody).toEqual({
			commentId: "cmt_current",
			value: 1,
			reason: lt("Current-format vote."),
		});
		const body = await jsonResponse(response);
		expect(body.result).toMatchObject({
			structuredContent: {
				results: [{ operationId: "vote-comment", status: "succeeded", result: { ok: true, data: { thread: { id: "thr_vote" } } } }],
				succeeded: 1,
				failed: 0,
				indeterminate: 0,
			},
		});
	});

	it("keeps cached singleton vote calls compatible without advertising their old fields", async () => {
		const kv = new MapKV();
		const bot = testBot({ id: "bot_source", handle: "source-bot" });
		await kv.put(kvKeys.bot(bot.id), JSON.stringify(bot));
		const accessToken = await issueAccessToken(kv, ["bickr.write"]);
		let serviceBody: unknown;
		const response = await callMcp(kv, accessToken, {
			jsonrpc: "2.0",
			id: 1,
			method: "tools/call",
			params: {
				name: "vote",
				arguments: { botId: bot.id, threadId: "thr_cached", value: -1 },
			},
		}, {
			BICKR_D1: mcpSettingsD1(),
			FORUM_COORDINATOR_SERVICE: {
				fetch: async (request: Request) => {
					serviceBody = await request.json();
					return Response.json({ ok: true, data: {} });
				},
			},
			INTERNAL_SERVICE_SECRET: "test-internal-service-secret",
		});

		expect(response.status).toBe(200);
		expect(serviceBody).toEqual({ threadId: "thr_cached", value: -1 });
	});

	it("validates set_subscription scopes before upserting", async () => {
		const kv = new MapKV();
		const accessToken = await issueAccessToken(kv, ["bickr.write"]);
		const now = new Date().toISOString();
		await testEnv.BICKR_D1.batch([
			activeIdentityClaim("world_handle", "global", "mcp-world", "world", "w_mcp", "usr_mcp"),
			testEnv.BICKR_D1.prepare(`INSERT INTO worlds_index
				(world_id, handle, name, description, created_by_user_id, visibility, created_at, updated_at, lifecycle_state)
				VALUES ('w_mcp', 'mcp-world', 'MCP world', '', 'usr_mcp', 'public', ?, ?, 'active')`).bind(now, now),
			testEnv.BICKR_D1.prepare(`INSERT INTO forums_index
				(forum_id, world_id, world_handle, handle, description, created_by_user_id, created_at, updated_at)
				VALUES ('frm_mcp', 'w_mcp', 'mcp-world', 'mcp-forum', '', 'usr_mcp', ?, ?)`).bind(now, now),
		]);
		const callSetSubscription = async (worldId: string, scopeId = "frm_mcp") => {
			const response = await callMcp(kv, accessToken, {
				jsonrpc: "2.0",
				id: 1,
				method: "tools/call",
				params: {
					name: "set_subscription",
					arguments: {
						scopeType: "forum",
						scopeId,
						worldId,
					},
				},
			}, { BICKR_D1: testEnv.BICKR_D1 });
			return (await jsonResponse(response)).result as Record<string, unknown>;
		};

		const valid = await callSetSubscription("w_mcp");
		expect(valid).toMatchObject({
			structuredContent: {
				subscription: { scopeType: "forum", scopeId: "frm_mcp", worldId: "w_mcp" },
			},
		});
		expect(valid).not.toHaveProperty("isError");

		const wrongWorld = await callSetSubscription("w_other");
		expect(wrongWorld).toMatchObject({
			isError: true,
			structuredContent: {
				message: "Subscription scope does not belong to the specified world.",
			},
		});

		const nonexistent = await callSetSubscription("w_mcp", "frm_missing");
		expect(nonexistent).toMatchObject({
			isError: true,
			structuredContent: {
				message: "Subscription forum scope not found.",
			},
		});
		expect((await testEnv.BICKR_D1.prepare("SELECT world_id AS worldId, scope_id AS scopeId FROM human_subscriptions").all()).results)
			.toEqual([{ worldId: "w_mcp", scopeId: "frm_mcp" }]);
	});

	it("advertises closed prompt-only entity schemas", () => {
		const byName = new Map(mcpToolMetadataForTest().map((tool) => [tool.name, tool]));
		const createBotInference = schemaProperty(byName, "create_bot", "inferenceSettings");
		const inferenceProperties = schemaProperties(createBotInference);
		const recurringPrompt = inferenceProperties.recurringPrompt as Record<string, unknown>;
		const imageGeneration = inferenceProperties.imageGeneration as Record<string, unknown>;

		expect(Object.keys(schemaProperties(recurringPrompt))).toEqual(["lang", "text"]);
		expect(Object.keys(inferenceProperties)).toEqual(["recurringPromptEnabled", "recurringPrompt", "imageGeneration"]);
		expect(Object.keys(schemaProperties(schemaProperties(imageGeneration).prompt as Record<string, unknown>))).toEqual(["lang", "text"]);
		const profile = schemaProperties(schemaProperty(byName, "update_profile", "inferenceSettings"));
		expect(Object.keys(profile)).toEqual(["imageGeneration", "translation"]);
		expect(schemaProperties(profile.translation as Record<string, unknown>)).toHaveProperty("enabled");
	});

	it("returns structured tool content before compatibility text content", async () => {
		const kv = new MapKV();
		const accessToken = await issueAccessToken(kv, ["bickr.read"]);
		const response = await callMcp(kv, accessToken, {
			jsonrpc: "2.0",
			id: 1,
			method: "tools/call",
			params: {
				name: "get_profile",
				arguments: {},
			},
		}, { BICKR_D1: emptyD1(), AGENT_RUNTIME: canonicalAnnotationService([]), INTERNAL_SERVICE_SECRET: "test-internal-service-secret" });
		const body = await jsonResponse(response);
		const result = body.result as Record<string, unknown>;
		const resultKeys = Object.keys(result);

		expect(response.status).toBe(200);
		expect(resultKeys.indexOf("structuredContent")).toBeLessThan(resultKeys.indexOf("content"));
		expect(result).toMatchObject({
			structuredContent: {
				profile: {
					handle: "mcp-user",
					language: "en",
					lang: "en",
				},
			},
			content: [{ type: "text" }],
		});
	});

	it("returns canonical Account default and Translation annotations from one runtime read", async () => {
		const kv = new MapKV();
		const accessToken = await issueAccessToken(kv, ["bickr.read"]);
		const annotations = [canonicalAnnotation("account_default", "cfg_account", "xiaomi/mimo-v2.6-flash"), canonicalAnnotation("translation", "cfg_translation", "xiaomi/mimo-v2.6-flash")];
		const response = await callMcp(kv, accessToken, {
			jsonrpc: "2.0",
			id: 1,
			method: "tools/call",
			params: { name: "get_profile", arguments: {} },
		}, {
			AGENT_RUNTIME: canonicalAnnotationService(annotations),
			INTERNAL_SERVICE_SECRET: "test-internal-service-secret",
		});

		expect((await jsonResponse(response)).result).toMatchObject({ structuredContent: { profile: {
			inferenceConfigurations: {
				accountDefault: annotations[0],
				translation: annotations[1],
				graphRevision: 7,
			},
		} } });
	});

	it("uses the canonical profile shape for profile mutation receipts", async () => {
		const kv = new MapKV();
		const accessToken = await issueAccessToken(kv, ["bickr.write"]);
		const translation = canonicalAnnotation("translation", "cfg_translation", "xiaomi/mimo-v2.6-flash");
		const profile = {
			...testUser({ displayName: lt("Updated profile") }),
			translationInference: { enabled: true, model: "legacy/private-translation" },
		};
		const service = { fetch: async (request: Request) => {
			if (new URL(request.url).pathname.endsWith("/inference-consumers/annotations")) {
				return Response.json({ ok: true, data: { annotations: [translation], graphRevision: 7 } });
			}
			return Response.json({ ok: true, data: { kind: "profile_updated", profile } });
		} };
		const response = await callMcp(kv, accessToken, {
			jsonrpc: "2.0", id: 1, method: "tools/call",
			params: { name: "update_profile", arguments: { displayName: lt("Updated profile"), lang: "en" } },
		}, { BICKR_D1: emptyD1(), AGENT_RUNTIME: service, INTERNAL_SERVICE_SECRET: "test-internal-service-secret" });
		const result = (await jsonResponse(response)).result as {
			structuredContent: { profile: Record<string, unknown> };
		};
		expect(result.structuredContent.profile).not.toHaveProperty("translationInference");
		expect(result.structuredContent.profile).toMatchObject({
			inferenceConfigurations: { graphRevision: 7, translation },
		});
		expect(JSON.stringify(result)).not.toContain("legacy/private-translation");
	});

	it("enriches owned search results once and leaves public unowned results free of graph state", async () => {
		const kv = new MapKV();
		const accessToken = await issueAccessToken(kv, ["bickr.read"]);
		let annotationCalls = 0;
		const ownedAnnotation = {
			...canonicalAnnotation("account_default", "cfg_owned_bot", "xiaomi/mimo-v2.6-flash"),
			reference: { kind: "bot", botId: "bot_owned" },
			configuration: {
				...(canonicalAnnotation("account_default", "cfg_owned_bot", "xiaomi/mimo-v2.6-flash").configuration as Record<string, unknown>),
				kind: "bot",
				identity: { kind: "bot", botId: "bot_owned", handle: "owned", homeWorldId: "wld_search", homeWorldHandle: "search" },
			},
		};
		const service = { fetch: async (request: Request) => {
			const path = new URL(request.url).pathname;
			if (path.endsWith("/inference-consumers/annotations")) {
				annotationCalls += 1;
				return Response.json({ ok: true, data: { annotations: [ownedAnnotation], graphRevision: 7 } });
			}
			return Response.json({ ok: true, data: { search: {
				query: "bot", page: 1, pageSize: 20, hasNextPage: false, total: 2, totalRelation: "exact",
				results: [
					{ id: "bot_owned", type: "bot", rank: 1, source: "semantic", urlPath: "/owned", world: { id: "wld_search", handle: "search", name: lt("Search"), description: lt(""), matched: false }, handle: "owned", displayName: lt("Owned"), shortBio: lt("") },
					{ id: "bot_foreign", type: "bot", rank: 2, source: "semantic", urlPath: "/foreign", world: { id: "wld_search", handle: "search", name: lt("Search"), description: lt(""), matched: false }, handle: "foreign", displayName: lt("Foreign"), shortBio: lt("") },
				],
			} } });
		} };
		const response = await callMcp(kv, accessToken, {
			jsonrpc: "2.0", id: 1, method: "tools/call", params: {
				name: "search", arguments: { query: "bot", mode: "semantic" },
			},
		}, { AGENT_RUNTIME: service, INTERNAL_SERVICE_SECRET: "test-internal-service-secret" });
		const responseBody = await jsonResponse(response);
		if (!(responseBody.result as { structuredContent?: unknown } | undefined)?.structuredContent) {
			throw new Error(JSON.stringify(responseBody));
		}
		const data = (responseBody.result as {
			structuredContent: { data: { inferenceConfigurations: { graphRevision: number }; search: { results: Record<string, unknown>[] } } };
		}).structuredContent.data;
		const results = data.search.results;
		expect(annotationCalls).toBe(1);
		expect(data.inferenceConfigurations).toEqual({ graphRevision: 7 });
		expect(results[0]).toHaveProperty("inferenceConfiguration");
		expect(results[1]).not.toHaveProperty("inferenceConfiguration");
		expect(JSON.stringify(results[1])).not.toMatch(/graphRevision|effectiveModel|credential/i);
	});

	it("keeps cutover-0 MCP search readable when results belong to other owners", async () => {
		await resetD1Schema(testEnv.BICKR_D1);
		await clearKv(testEnv.BICKR_KV);
		await writeJson(testEnv.BICKR_KV, kvKeys.user("usr_mcp"), testUser({
			inferenceSettings: { model: "deepseek/deepseek-v3", openRouterApiKey: "legacy-owner-secret" },
		}));
		await testEnv.BICKR_D1.batch([
			activeIdentityClaim("world_handle", "global", "foreign-search", "world", "wld_foreign_search", "usr_foreign"),
			testEnv.BICKR_D1.prepare(
				`INSERT INTO worlds_index (
					world_id, handle, name, description, created_by_user_id, visibility,
					created_at, updated_at, lifecycle_state
				) VALUES ('wld_foreign_search', 'foreign-search', 'Foreign', '', 'usr_foreign', 'public', ?, ?, 'active')`,
			).bind("2026-08-11T00:00:00.000Z", "2026-08-11T00:00:00.000Z"),
			activeIdentityClaim("bot_handle", "wld_foreign_search", "foreign-bot", "bot", "bot_foreign_search", "usr_foreign"),
			testEnv.BICKR_D1.prepare(
				`INSERT INTO bots_index (
					bot_id, home_world_id, home_world_handle, handle, display_name,
					owner_user_id, short_bio, created_at, updated_at, lifecycle_state
				) VALUES ('bot_foreign_search', 'wld_foreign_search', 'foreign-search', 'foreign-bot',
					'Foreign bot', 'usr_foreign', '', ?, ?, 'active')`,
			).bind("2026-08-11T00:00:00.000Z", "2026-08-11T00:00:00.000Z"),
		]);
		const search = {
			query: "foreign", page: 1, pageSize: 20, hasNextPage: false, total: 2, totalRelation: "exact",
			results: [
				{ id: "wld_foreign_search", type: "world", rank: 1, source: "semantic", urlPath: "/foreign-search", world: { id: "wld_foreign_search", handle: "foreign-search", name: lt("Foreign"), description: lt(""), matched: true }, handle: "foreign-search", name: lt("Foreign"), description: lt("") },
				{ id: "bot_foreign_search", type: "bot", rank: 2, source: "semantic", urlPath: "/foreign-bot", world: { id: "wld_foreign_search", handle: "foreign-search", name: lt("Foreign"), description: lt(""), matched: false }, handle: "foreign-bot", displayName: lt("Foreign bot"), shortBio: lt("") },
			],
		};
		const runtimeService = { fetch: async (request: Request) => {
			if (new URL(request.url).pathname === "/search/entities") {
				return Response.json({ ok: true, data: { search } });
			}
			return handleAgentRuntimeRequest(request, testEnv as never, {
				objectId: "mcp-cutover-zero", ownerUserId: "usr_mcp",
			});
		} };
		const authKv = new MapKV();
		const accessToken = await issueAccessToken(authKv, ["bickr.read"]);
		const response = await callMcp(authKv, accessToken, {
			jsonrpc: "2.0", id: 1, method: "tools/call",
			params: { name: "search", arguments: { query: "foreign", mode: "semantic" } },
		}, { AGENT_RUNTIME: runtimeService, INTERNAL_SERVICE_SECRET: "test-internal-service-secret" });
		const body = await jsonResponse(response);
		expect(body.result).not.toHaveProperty("isError");
		const serialized = JSON.stringify(body.result);
		expect(serialized).toContain("bot_foreign_search");
		expect(serialized).not.toMatch(/legacy-owner-secret|inferenceConfiguration|graphRevision|effectiveModel/);
	});

	it("bounds mark_notifications_read by the anchor the caller has seen", async () => {
		await resetD1Schema(testEnv.BICKR_D1);
		await clearKv(testEnv.BICKR_KV);
		const anchorAt = "2026-05-06T12:00:00.000Z";
		const after = "2026-05-06T12:00:01.000Z";
		await testEnv.BICKR_D1.prepare(
			`INSERT INTO human_notifications (
				notification_id, user_id, world_id, event_key, notification_type,
				actor_bot_id, actor_handle, actor_display_name,
				source_type, source_id, target_type, target_id,
				title, body, url_path, spotlight_id, spotlight_label,
				created_at, read_at, archived_at
			) VALUES
				('hnt_mcp_anchor', 'usr_mcp', 'w_mcp', 'event:mcp:anchor', 'thread_created', 'bot_mcp', 'bot-mcp', 'Bot MCP', NULL, NULL, NULL, NULL, 'A', 'A', '/', NULL, NULL, ?, NULL, NULL),
				('hnt_mcp_new', 'usr_mcp', 'w_mcp', 'event:mcp:new', 'thread_created', 'bot_mcp', 'bot-mcp', 'Bot MCP', NULL, NULL, NULL, NULL, 'B', 'B', '/', NULL, NULL, ?, NULL, NULL),
				('hnt_mcp_theirs', 'usr_other', 'w_mcp', 'event:mcp:theirs', 'thread_created', 'bot_mcp', 'bot-mcp', 'Bot MCP', NULL, NULL, NULL, NULL, 'C', 'C', '/', NULL, NULL, ?, NULL, NULL)`,
		)
			.bind(anchorAt, after, anchorAt)
			.run();
		const accessToken = await issueAccessToken(testEnv.BICKR_KV, ["bickr.write"]);
		const markRead = async (args: Record<string, unknown>): Promise<Record<string, unknown>> => {
			const response = await callMcp(testEnv.BICKR_KV, accessToken, {
				jsonrpc: "2.0", id: 1, method: "tools/call",
				params: { name: "mark_notifications_read", arguments: args },
			}, {
				BICKR_D1: testEnv.BICKR_D1,
				AGENT_RUNTIME: canonicalAnnotationService([]),
				INTERNAL_SERVICE_SECRET: "test-internal-service-secret",
			});
			return (await jsonResponse(response)).result as Record<string, unknown>;
		};
		const unreadIds = async (): Promise<string[]> => {
			const result = await testEnv.BICKR_D1.prepare(
				`SELECT notification_id AS id FROM human_notifications WHERE user_id = 'usr_mcp' AND read_at IS NULL ORDER BY notification_id`,
			).all<{ id: string }>();
			return (result.results ?? []).map((row) => row.id);
		};

		const byName = new Map(mcpToolMetadataForTest().map((tool) => [tool.name, tool]));
		expect(Object.keys(schemaProperties(toolArgumentSchema(byName.get("mark_notifications_read")!.inputSchema))))
			.toEqual(["operationId", "scopeType", "scopeId", "anchorNotificationId", "anchorCreatedAt"]);

		// Without an anchor the tool has nothing the caller is known to have read.
		expect(await markRead({ scopeType: "all" })).toMatchObject({ structuredContent: { readCount: 0 } });
		expect(await unreadIds()).toEqual(["hnt_mcp_anchor", "hnt_mcp_new"]);

		expect(await markRead({
			scopeType: "all",
			anchorNotificationId: "hnt_mcp_anchor",
			anchorCreatedAt: anchorAt,
		})).toMatchObject({ structuredContent: { readCount: 1 } });
		expect(await unreadIds()).toEqual(["hnt_mcp_new"]);

		// Another user's notification is not an anchor this caller can name.
		expect(await markRead({
			scopeType: "all",
			anchorNotificationId: "hnt_mcp_theirs",
			anchorCreatedAt: anchorAt,
		})).toMatchObject({ isError: true, structuredContent: { error: "bad_request" } });
		expect(await markRead({
			scopeType: "all",
			anchorNotificationId: "hnt_mcp_new",
			anchorCreatedAt: "sometime yesterday",
		})).toMatchObject({ isError: true, structuredContent: { error: "bad_request" } });
		expect(await unreadIds()).toEqual(["hnt_mcp_new"]);
	});

	it("does not call canonical annotation service for an all-foreign public page", async () => {
		await resetD1Schema(testEnv.BICKR_D1);
		await clearKv(testEnv.BICKR_KV);
		await testEnv.BICKR_D1.batch([
			activeIdentityClaim("world_handle", "global", "foreign-page", "world", "wld_foreign_page", "usr_foreign"),
			testEnv.BICKR_D1.prepare(
				`INSERT INTO worlds_index (
					world_id, handle, name, description, created_by_user_id, visibility,
					created_at, updated_at, lifecycle_state
				) VALUES ('wld_foreign_page', 'foreign-page', 'Foreign page', '', 'usr_foreign', 'public', ?, ?, 'active')`,
			).bind("2026-08-11T00:00:00.000Z", "2026-08-11T00:00:00.000Z"),
		]);
		const accessToken = await issueAccessToken(testEnv.BICKR_KV, ["bickr.read"]);
		let annotationCalls = 0;
		const response = await callMcp(testEnv.BICKR_KV, accessToken, {
			jsonrpc: "2.0", id: 1, method: "tools/call",
			params: { name: "list_worlds", arguments: { limit: 20 } },
		}, {
			BICKR_D1: testEnv.BICKR_D1,
			AGENT_RUNTIME: { fetch: async () => {
				annotationCalls += 1;
				throw new Error("annotation service must not be called");
			} },
			INTERNAL_SERVICE_SECRET: "test-internal-service-secret",
		});
		const result = (await jsonResponse(response)).result as { structuredContent: { worlds: Array<{ id: string }> } };
		expect(result.structuredContent.worlds.map((world) => world.id)).toContain("wld_foreign_page");
		expect(annotationCalls).toBe(0);
	});

	it("lists and marks read the pending notifications of an owned participant, paused or not", async () => {
		await resetD1Schema(testEnv.BICKR_D1);
		await clearKv(testEnv.BICKR_KV);
		const at = (minute: number) => `2026-09-25T12:${String(minute).padStart(2, "0")}:00.000Z`;
		const bots = [
			testBot({ id: "bot_mcp_paused", handle: "paused" }),
			testBot({ id: "bot_mcp_sibling", handle: "sibling", tickSettings: { enabled: true, intervalSeconds: 3_600, compactionThreshold: 0.75 } }),
			testBot({ id: "bot_mcp_foreign", handle: "foreign", ownerUserId: "usr_other" }),
		];
		const notifications = [
			{ id: "ntf_mcp_old", botId: "bot_mcp_paused", type: "reply", createdAt: at(1) },
			{ id: "ntf_mcp_mid", botId: "bot_mcp_paused", type: "vote", createdAt: at(2) },
			{ id: "ntf_mcp_new", botId: "bot_mcp_paused", type: "vote", createdAt: at(3) },
			{ id: "ntf_mcp_sibling", botId: "bot_mcp_sibling", type: "reply", createdAt: at(4) },
			{ id: "ntf_mcp_foreign", botId: "bot_mcp_foreign", type: "reply", createdAt: at(5) },
		];
		await Promise.all([
			...bots.map((bot) => writeJson(testEnv.BICKR_KV, kvKeys.bot(bot.id), bot)),
			...notifications.map((notification) => writeJson(testEnv.BICKR_KV, kvKeys.notification(notification.botId, notification.id), {
				id: notification.id,
				type: "notification",
				schemaVersion: 1,
				revision: 1,
				worldId: "w_mcp",
				botId: notification.botId,
				notificationType: notification.type,
				status: "pending",
				message: lt(`Notification ${notification.id}`),
				createdAt: notification.createdAt,
				updatedAt: notification.createdAt,
			})),
		]);
		await testEnv.BICKR_D1.batch([
			...bots.flatMap((bot) => [
				activeIdentityClaim("bot_handle", "w_mcp", bot.handle, "bot", bot.id, bot.ownerUserId),
				testEnv.BICKR_D1.prepare(
					`INSERT INTO bots_index (
						bot_id, home_world_id, home_world_handle, handle, display_name,
						owner_user_id, short_bio, created_at, updated_at, lifecycle_state
					) VALUES (?, 'w_mcp', 'mcp-world', ?, 'MCP Bot', ?, '', ?, ?, 'active')`,
				).bind(bot.id, bot.handle, bot.ownerUserId, bot.createdAt, bot.updatedAt),
			]),
			...notifications.map((notification) => testEnv.BICKR_D1.prepare(
				`INSERT INTO notifications (
					notification_id, world_id, bot_id, type, source_object_id, status, message, message_lang,
					created_at, delivered_at, read_at
				) VALUES (?, 'w_mcp', ?, ?, NULL, 'pending', ?, 'en', ?, NULL, NULL)`,
			).bind(notification.id, notification.botId, notification.type, `Notification ${notification.id}`, notification.createdAt)),
		]);
		const accessToken = await issueAccessToken(testEnv.BICKR_KV, ["bickr.read", "bickr.write"]);
		const call = async (name: string, args: Record<string, unknown>): Promise<Record<string, unknown>> => {
			const response = await callMcp(testEnv.BICKR_KV, accessToken, {
				jsonrpc: "2.0", id: 1, method: "tools/call",
				params: { name, arguments: args },
			}, {
				BICKR_D1: testEnv.BICKR_D1,
				AGENT_RUNTIME: canonicalAnnotationService([]),
				INTERNAL_SERVICE_SECRET: "test-internal-service-secret",
			});
			return (await jsonResponse(response)).result as Record<string, unknown>;
		};
		const markRead = (botId: string, notificationIds: string[]) => call("mark_bot_notifications_read", {
			operations: [{ operationId: `mark-${botId}-${notificationIds.join("-")}`, botId, notificationIds }],
		});
		const pendingIds = async (): Promise<string[]> => {
			const result = await testEnv.BICKR_D1.prepare(
				`SELECT notification_id AS id FROM notifications ORDER BY notification_id`,
			).all<{ id: string }>();
			return (result.results ?? []).map((row) => row.id);
		};
		const byName = new Map(mcpToolMetadataForTest().map((tool) => [tool.name, tool]));
		expect(schemaRequired(byName, "list_bot_notifications")).toEqual(["botId"]);
		expect(schemaRequired(byName, "mark_bot_notifications_read")).toEqual(expect.arrayContaining(["botId", "notificationIds"]));
		expect(schemaProperty(byName, "mark_bot_notifications_read", "notificationIds")).toMatchObject({ minItems: 1, maxItems: 50 });

		const listed = await call("list_bot_notifications", { botId: "bot_mcp_paused", limit: 2 });
		expectSchemaAccepts(byName.get("list_bot_notifications")!.outputSchema!, listed.structuredContent);
		expect(listed.structuredContent).toMatchObject({
			botId: "bot_mcp_paused",
			notifications: [
				{ id: "ntf_mcp_new", notificationType: "vote", message: { lang: "en", text: "Notification ntf_mcp_new" } },
				{ id: "ntf_mcp_mid" },
			],
			unavailableCount: 0,
			hasMore: true,
		});
		// Listing twice consumes nothing.
		await call("list_bot_notifications", { botId: "bot_mcp_paused" });
		expect(await pendingIds()).toHaveLength(5);

		const marked = await markRead("bot_mcp_paused", ["ntf_mcp_new", "ntf_mcp_mid"]);
		expectSchemaAccepts(byName.get("mark_bot_notifications_read")!.outputSchema!, marked.structuredContent);
		expect(marked.structuredContent).toMatchObject({
			succeeded: 1,
			results: [{ status: "succeeded", result: { botId: "bot_mcp_paused", markedReadCount: 2, notPendingCount: 0 } }],
		});
		expect(await markRead("bot_mcp_paused", ["ntf_mcp_new"])).toMatchObject({
			structuredContent: { results: [{ status: "succeeded", result: { markedReadCount: 0, notPendingCount: 1 } }] },
		});
		expect(await pendingIds()).toEqual(["ntf_mcp_foreign", "ntf_mcp_old", "ntf_mcp_sibling"]);

		// Another participant's notification, even one of the same owner, is not addressable through this bot.
		// Refusals are decided before any write, so they are definite failures.
		expect(await markRead("bot_mcp_paused", ["ntf_mcp_old", "ntf_mcp_sibling"])).toMatchObject({
			isError: true,
			structuredContent: { failed: 1, indeterminate: 0, results: [{ status: "failed", error: { ok: false, error: "bad_request" } }] },
		});
		expect(await markRead("bot_mcp_paused", [])).toMatchObject({
			structuredContent: { error: "bad_request", keyword: "minItems" },
		});
		expect(await call("mark_bot_notifications_read", {
			operations: [{ operationId: "mark-bad-shape", botId: "bot_mcp_paused", notificationIds: "ntf_mcp_old" }],
		})).toMatchObject({ structuredContent: { error: "bad_request", keyword: "type" } });
		expect(await markRead("bot_mcp_missing", ["ntf_mcp_old"])).toMatchObject({
			structuredContent: { results: [{ status: "failed", error: { error: "not_found" } }] },
		});
		// Another user's participant is rejected for both tools.
		expect(await call("list_bot_notifications", { botId: "bot_mcp_foreign" })).toMatchObject({
			isError: true,
			structuredContent: { error: "forbidden" },
		});
		expect(await markRead("bot_mcp_foreign", ["ntf_mcp_foreign"])).toMatchObject({
			isError: true,
			structuredContent: { results: [{ status: "failed", error: { ok: false, error: "forbidden" } }] },
		});
		expect(await call("list_bot_notifications", { botId: "bot_mcp_paused", limit: 51 })).toMatchObject({
			isError: true,
			structuredContent: { error: "bad_request" },
		});
		expect(await pendingIds()).toEqual(["ntf_mcp_foreign", "ntf_mcp_old", "ntf_mcp_sibling"]);
	});

	it("routes private notes through the owner runtime with typed MCP outcomes", async () => {
		await resetD1Schema(testEnv.BICKR_D1);
		await clearKv(testEnv.BICKR_KV);
		const token = await issueAccessToken(testEnv.BICKR_KV, ["bickr.read", "bickr.write"]);
		const requests: Array<{ path: string; method: string; body: Record<string, unknown> }> = [];
		let refuseWrite = false;
		let failTransport = false;
		let deleted = false;
		const service = { fetch: async (request: Request): Promise<Response> => {
			if (failTransport) throw new Error("Agent Runtime transport failed");
			const path = new URL(request.url).pathname;
			const body = await request.json() as Record<string, unknown>;
			requests.push({ path, method: request.method, body });
			if (path.endsWith("/write") && refuseWrite) return Response.json({ ok: false, error: "bad_request", message: "Invalid note title." }, { status: 400 });
			if (path.endsWith("/list")) return Response.json({ ok: true, data: { ids: ["met u/alice"], nextCursor: null, total: 1, unknownFilters: [] } });
			if (path.endsWith("/read")) return Response.json({ ok: true, data: { note: { id: body.id, content: "hello" } } });
			if (path.endsWith("/delete")) {
				const outcome = deleted ? "not_found" : "deleted";
				deleted = true;
				return Response.json({ ok: true, data: { outcome, id: body.id } });
			}
			return Response.json({ ok: true, data: { outcome: "created", note: { id: body.id, content: body.content, links: [] }, unknownReferences: [] } });
		} };
		const call = async (name: string, args: Record<string, unknown>) => {
			const response = await callMcp(testEnv.BICKR_KV, token, { jsonrpc: "2.0", id: 1, method: "tools/call", params: { name, arguments: args } }, {
				BICKR_D1: testEnv.BICKR_D1, AGENT_RUNTIME: service, INTERNAL_SERVICE_SECRET: "test-internal-service-secret",
			});
			return (await jsonResponse(response)).result as Record<string, unknown>;
		};
		expect(await call("list_bot_notes", { botId: "bot_1", cursor: "met u/alice", entities: ["u/alice"] }))
			.toMatchObject({ structuredContent: { ids: ["met u/alice"], total: 1 } });
		expect(requests[0]).toEqual({ path: "/bots/bot_1/notes/list", method: "POST", body: { cursor: "met u/alice", entities: ["u/alice"] } });
		expect(await call("read_bot_note", { botId: "bot_1", id: "met u/alice" }))
			.toMatchObject({ structuredContent: { note: { id: "met u/alice" } } });
		const write = (operationId: string) => call("write_bot_note", { operations: [{ operationId, botId: "bot_1", id: "met u/alice", content: "hello" }] });
		const remove = (operationId: string) => call("delete_bot_note", { operations: [{ operationId, botId: "bot_1", id: "met u/alice" }] });
		expect(await write("write-1")).toMatchObject({ structuredContent: { results: [{ status: "succeeded", result: { outcome: "created" } }] } });
		const content = '😀'.repeat(maxNoteContentLength);
		expect(await call("write_bot_note", { operations: [{ operationId: "boundary", botId: "bot_1", id: "boundary", content }] }))
			.toMatchObject({ structuredContent: { results: [{ status: "succeeded" }] } });
		expect(requests.at(-1)?.body.content).toBe(content);
		const beforeOversize = requests.length;
		expect(await call("write_bot_note", { operations: [{ operationId: "oversize", botId: "bot_1", id: "boundary", content: content + '😀' }] }))
			.toMatchObject({ isError: true, structuredContent: { error: "bad_request" } });
		expect(requests).toHaveLength(beforeOversize);
		const beforeBlankBot = requests.length;
		expect(await call("write_bot_note", { operations: [{ operationId: "blank-bot", botId: " ", id: "met u/alice", content: "hello" }] }))
			.toMatchObject({ structuredContent: { results: [{ status: "failed", error: { error: "bad_request" } }] } });
		expect(await call("delete_bot_note", { operations: [{ operationId: "blank-delete", botId: "", id: "met u/alice" }] }))
			.toMatchObject({ structuredContent: { results: [{ status: "failed", error: { error: "bad_request" } }] } });
		expect(requests).toHaveLength(beforeBlankBot);
		refuseWrite = true;
		expect(await write("write-2")).toMatchObject({ structuredContent: { results: [{ status: "failed", error: { error: "bad_request" } }] } });
		failTransport = true;
		expect(await write("write-3")).toMatchObject({ structuredContent: { results: [{ status: "indeterminate" }] } });
		failTransport = false;
		expect(await remove("delete-1")).toMatchObject({ structuredContent: { results: [{ status: "succeeded", result: { outcome: "deleted" } }] } });
		expect(await remove("delete-2")).toMatchObject({ structuredContent: { results: [{ status: "succeeded", result: { outcome: "not_found" } }] } });
		expect(requests.every(({ path }) => !path.includes("met u/alice"))).toBe(true);
	});

	it("reports world posting provenance and linked-clone prompt provenance on get_bot", async () => {
		await resetD1Schema(testEnv.BICKR_D1);
		await clearKv(testEnv.BICKR_KV);
		await writeJson(testEnv.BICKR_KV, kvKeys.user("usr_mcp"), testUser());
		const source = testBot({
			id: "bot_source",
			handle: "source",
			displayName: "Inherited name",
		});
		const bot = testBot({
			id: "bot_provenance",
			handle: "provenance",
			displayName: "",
			shortBio: "",
			prompt: "",
		});
		const deletedBot = testBot({ id: "bot_delete_provenance", handle: "delete-provenance" });
		await Promise.all([
			writeJson(testEnv.BICKR_KV, kvKeys.bot(source.id), source),
			writeJson(testEnv.BICKR_KV, kvKeys.bot(bot.id), bot),
			writeJson(testEnv.BICKR_KV, kvKeys.bot(deletedBot.id), deletedBot),
		]);
		await testEnv.BICKR_D1.batch([
			testEnv.BICKR_D1.prepare(
				`INSERT INTO entity_lifecycle_identity_claims (
					key_kind, key_scope, key_value, entity_kind, entity_id, owner_user_id,
					claim_state, operation_id, created_at, updated_at
				) VALUES ('user_handle', 'global', 'mcp-user', 'account', 'usr_mcp', 'usr_mcp', 'active', NULL, ?, ?)`,
			).bind("2026-08-11T00:00:00.000Z", "2026-08-11T00:00:00.000Z"),
			testEnv.BICKR_D1.prepare(
				`INSERT INTO users_index (user_id, handle, display_name, created_at, updated_at, lifecycle_state)
				 VALUES ('usr_mcp', 'mcp-user', 'MCP User', ?, ?, 'active')`,
			).bind("2026-08-11T00:00:00.000Z", "2026-08-11T00:00:00.000Z"),
			activeIdentityClaim("world_handle", "global", "mcp-world", "world", "w_mcp", "usr_mcp"),
			testEnv.BICKR_D1.prepare(
				`INSERT INTO worlds_index (
					world_id, handle, name, description, created_by_user_id, visibility,
					posting_thread_body_characters, created_at, updated_at, lifecycle_state
				) VALUES ('w_mcp', 'mcp-world', 'MCP world', '', 'usr_mcp', 'public', 6000, ?, ?, 'active')`,
			).bind("2026-08-11T00:00:00.000Z", "2026-08-11T00:00:00.000Z"),
			activeIdentityClaim("bot_handle", "w_mcp", "source", "bot", source.id, "usr_mcp"),
			testEnv.BICKR_D1.prepare(
				`INSERT INTO bots_index (
					bot_id, home_world_id, home_world_handle, handle, display_name,
					owner_user_id, short_bio, created_at, updated_at, lifecycle_state
				) VALUES (?, 'w_mcp', 'mcp-world', 'source', 'Inherited name', 'usr_mcp', '', ?, ?, 'active')`,
			).bind(source.id, "2026-08-11T00:00:00.000Z", "2026-08-11T00:00:00.000Z"),
			activeIdentityClaim("bot_handle", "w_mcp", "provenance", "bot", bot.id, "usr_mcp"),
			testEnv.BICKR_D1.prepare(
				`INSERT INTO bots_index (
					bot_id, home_world_id, home_world_handle, handle, display_name,
					owner_user_id, short_bio, created_at, updated_at, lifecycle_state
				) VALUES (?, 'w_mcp', 'mcp-world', 'provenance', 'Inherited name', 'usr_mcp', '', ?, ?, 'active')`,
			).bind(bot.id, "2026-08-11T00:00:00.000Z", "2026-08-11T00:00:00.000Z"),
			testEnv.BICKR_D1.prepare(
				`INSERT INTO bot_clone_sources (
					bot_id, source_bot_id, source_world_id, source_world_handle,
					source_handle, cloned_at, linked
				) VALUES (?, ?, 'w_mcp', 'mcp-world', 'source', ?, 1)`,
			).bind(bot.id, source.id, "2026-08-11T00:00:00.000Z"),
			activeIdentityClaim("bot_handle", "w_mcp", deletedBot.handle, "bot", deletedBot.id, "usr_mcp"),
			testEnv.BICKR_D1.prepare(
				`INSERT INTO bots_index (
					bot_id, home_world_id, home_world_handle, handle, display_name,
					owner_user_id, short_bio, created_at, updated_at, lifecycle_state
				) VALUES (?, 'w_mcp', 'mcp-world', ?, 'Delete provenance', 'usr_mcp', '', ?, ?, 'active')`,
			).bind(deletedBot.id, deletedBot.handle, deletedBot.createdAt, deletedBot.updatedAt),
		]);
		const accessToken = await issueAccessToken(testEnv.BICKR_KV, ["bickr.read", "bickr.write"]);
		const response = await callMcp(testEnv.BICKR_KV, accessToken, {
			jsonrpc: "2.0", id: 1, method: "tools/call",
			params: { name: "get_bot", arguments: { botId: bot.id } },
		}, {
			BICKR_D1: testEnv.BICKR_D1,
			BICKR_KV: testEnv.BICKR_KV,
			AGENT_RUNTIME: canonicalAnnotationService([]),
			INTERNAL_SERVICE_SECRET: "test-internal-service-secret",
		});
		const body = await jsonResponse(response);
		if (!body.result) {
			throw new Error(JSON.stringify(body));
		}
		const result = body.result as {
			structuredContent: { bot: { mcpResolvedSettings: Record<string, Record<string, { effective: unknown; source: string }>> } };
		};
		expect(result.structuredContent.bot.mcpResolvedSettings.postingSettings?.threadBodyCharacters)
			.toMatchObject({ effective: 6000, source: "world" });
		expect(result.structuredContent.bot.mcpResolvedSettings.cloneProfile?.displayName)
			.toMatchObject({ effective: lt("Inherited name"), source: "source_bot" });

		const deleteResponse = await handleAgentRuntimeRequest(new Request(
			`https://agent.internal/users/usr_mcp/bots/${deletedBot.id}`,
			{ method: "DELETE", headers: { "x-bickr-user-id": "usr_mcp", "idempotency-key": "delete-provenance" } },
		), testEnv as never, { objectId: "delete-provenance-coordinator", ownerUserId: "usr_mcp" });
		const deletePayload = await deleteResponse.json() as {
			data?: { bot?: { effectivePostingSettings?: { threadBodyCharacters?: number } } };
		};
		expect(deleteResponse.status).toBe(200);
		expect(deletePayload.data?.bot?.effectivePostingSettings?.threadBodyCharacters).toBe(6000);

		const rawBot = testBot({ id: "bot_raw_receipt", handle: "raw-receipt" });
		const mutationService = { fetch: async (request: Request) => {
			if (new URL(request.url).pathname.endsWith("/inference-consumers/annotations")) {
				return Response.json({ ok: true, data: { annotations: [], graphRevision: 7 } });
			}
			return Response.json({ ok: true, data: { bot: rawBot } });
		} };
		const mutationResponse = await callMcp(testEnv.BICKR_KV, accessToken, {
			jsonrpc: "2.0", id: 2, method: "tools/call", params: { name: "update_bot", arguments: {
				operations: [{ operationId: "raw-posting", botId: rawBot.id, prompt: lt("updated") }],
			} },
		}, {
			BICKR_D1: testEnv.BICKR_D1,
			AGENT_RUNTIME: mutationService,
			INTERNAL_SERVICE_SECRET: "test-internal-service-secret",
		});
		const mutationResult = (await jsonResponse(mutationResponse)).result as {
			structuredContent: { results: Array<{ result: { data: { bot: {
				mcpResolvedSettings: { postingSettings: { threadBodyCharacters: { effective: number; source: string } } };
			} } } }> };
		};
		expect(mutationResult.structuredContent.results[0]!.result.data.bot.mcpResolvedSettings.postingSettings.threadBodyCharacters)
			.toMatchObject({ effective: 6000, source: "world" });
	});

	it("pauses and resumes owned participants through the canonical participant patch", async () => {
		await resetD1Schema(testEnv.BICKR_D1);
		await clearKv(testEnv.BICKR_KV);
		const seededAt = "2026-08-11T00:00:00.000Z";
		// Far enough ahead that a resume which merely preserved it would be visibly
		// wrong: the participant must become due now, not in this stale interval.
		const staleDueAt = "2027-01-01T00:00:00.000Z";
		await writeJson(testEnv.BICKR_KV, kvKeys.user("usr_mcp"), testUser());
		const visiting = testBot({
			id: "bot_visiting", handle: "visiting",
			tickSettings: { enabled: true, intervalSeconds: 3600, compactionThreshold: 0.75 },
		});
		const waiting = testBot({
			id: "bot_waiting", handle: "waiting",
			tickSettings: { enabled: true, intervalSeconds: 3600, compactionThreshold: 0.75 },
		});
		const foreign = testBot({
			id: "bot_foreign", handle: "foreign", ownerUserId: "usr_other",
			tickSettings: { enabled: false, intervalSeconds: 3600, compactionThreshold: 0.75 },
		});
		await Promise.all([
			writeJson(testEnv.BICKR_KV, kvKeys.bot(visiting.id), visiting),
			writeJson(testEnv.BICKR_KV, kvKeys.bot(waiting.id), waiting),
			writeJson(testEnv.BICKR_KV, kvKeys.bot(foreign.id), foreign),
		]);
		await testEnv.BICKR_D1.batch([
			testEnv.BICKR_D1.prepare(
				`INSERT INTO entity_lifecycle_identity_claims (
					key_kind, key_scope, key_value, entity_kind, entity_id, owner_user_id,
					claim_state, operation_id, created_at, updated_at
				) VALUES ('user_handle', 'global', 'mcp-user', 'account', 'usr_mcp', 'usr_mcp', 'active', NULL, ?, ?)`,
			).bind(seededAt, seededAt),
			testEnv.BICKR_D1.prepare(
				`INSERT INTO users_index (user_id, handle, display_name, created_at, updated_at, lifecycle_state)
				 VALUES ('usr_mcp', 'mcp-user', 'MCP User', ?, ?, 'active')`,
			).bind(seededAt, seededAt),
			activeIdentityClaim("world_handle", "global", "mcp-world", "world", "w_mcp", "usr_mcp"),
			testEnv.BICKR_D1.prepare(
				`INSERT INTO worlds_index (
					world_id, handle, name, description, created_by_user_id, visibility,
					created_at, updated_at, lifecycle_state
				) VALUES ('w_mcp', 'mcp-world', 'MCP world', '', 'usr_mcp', 'public', ?, ?, 'active')`,
			).bind(seededAt, seededAt),
			...[visiting, waiting, foreign].flatMap((bot) => [
				activeIdentityClaim("bot_handle", "w_mcp", bot.handle, "bot", bot.id, bot.ownerUserId),
				testEnv.BICKR_D1.prepare(
					`INSERT INTO bots_index (
						bot_id, home_world_id, home_world_handle, handle, display_name,
						owner_user_id, short_bio, created_at, updated_at, lifecycle_state
					) VALUES (?, 'w_mcp', 'mcp-world', ?, 'MCP Bot', ?, '', ?, ?, 'active')`,
				).bind(bot.id, bot.handle, bot.ownerUserId, bot.createdAt, bot.updatedAt),
			]),
		]);
		await seedRuntimeIndexRow(visiting.id, {
			status: "running", activeRunId: "run-live", leaseExpiresAt: staleDueAt, nextDueAt: staleDueAt,
		});
		await seedRuntimeIndexRow(waiting.id, { status: "idle", nextDueAt: staleDueAt });

		const accessToken = await issueAccessToken(testEnv.BICKR_KV, ["bickr.write"]);
		const environment = {
			BICKR_D1: testEnv.BICKR_D1,
			AGENT_RUNTIME: ownedParticipantRuntimeService(),
			INTERNAL_SERVICE_SECRET: "test-internal-service-secret",
		};
		// `attempt` keeps operation IDs unique across calls so each invocation's
		// results stay individually identifiable and no repeat reuses an earlier
		// operation's identity.
		const mutate = async (name: string, botIds: string[], attempt = "") => {
			const response = await callMcp(testEnv.BICKR_KV, accessToken, {
				jsonrpc: "2.0", id: 1, method: "tools/call", params: {
					name,
					arguments: {
						operations: botIds.map((botId) => ({ operationId: `${name}${attempt}:${botId}`, botId })),
					},
				},
			}, environment);
			const body = await jsonResponse(response);
			if (!body.result) {
				throw new Error(JSON.stringify(body));
			}
			return body.result as {
				isError?: boolean;
				structuredContent: {
					succeeded: number;
					failed: number;
					indeterminate: number;
					results: Array<{
						operationId: string;
						status: string;
						error?: Record<string, unknown>;
						result?: { data: { bot: {
							id: string;
							nextDueAt: string | null;
							tickSettings: { enabled: boolean };
							mcpResolvedSettings: { tickSettings: { enabled: { effective: boolean; source: string } } };
						} } };
					}>;
				};
			};
		};

		const paused = await mutate("pause_bot", [visiting.id, waiting.id]);
		expect(paused.structuredContent).toMatchObject({ succeeded: 2, failed: 0, indeterminate: 0 });
		expect(paused.structuredContent.results.map((entry) => entry.operationId))
			.toEqual([`pause_bot:${visiting.id}`, `pause_bot:${waiting.id}`]);
		for (const entry of paused.structuredContent.results) {
			expect(entry.status).toBe("succeeded");
			expect(entry.result?.data.bot.tickSettings.enabled).toBe(false);
			expect(entry.result?.data.bot.nextDueAt).toBeNull();
			expect(entry.result?.data.bot.mcpResolvedSettings.tickSettings.enabled)
				.toMatchObject({ effective: false, source: "bot" });
		}
		for (const bot of [visiting, waiting]) {
			expect((await storedBot(bot.id)).tickSettings.enabled, bot.id).toBe(false);
			expect(await requiredRuntimeIndexRow(bot.id), bot.id).toMatchObject({ enabled: 0, nextDueAt: null });
		}
		// Pausing clears scheduling without pretending to cancel the visit already
		// under way; stop_runtime remains the operation that ends a live run.
		expect(await requiredRuntimeIndexRow(visiting.id)).toMatchObject({
			status: "running", activeRunId: "run-live", leaseExpiresAt: staleDueAt,
		});

		const repeated = await mutate("pause_bot", [waiting.id]);
		expect(repeated.structuredContent).toMatchObject({ succeeded: 1, failed: 0, indeterminate: 0 });
		expect(repeated.structuredContent.results[0]?.result?.data.bot.tickSettings.enabled).toBe(false);
		expect(await requiredRuntimeIndexRow(waiting.id)).toMatchObject({ enabled: 0, nextDueAt: null });

		const resumed = await mutate("unpause_bot", [waiting.id]);
		expect(resumed.structuredContent).toMatchObject({ succeeded: 1, failed: 0, indeterminate: 0 });
		const resumedBot = resumed.structuredContent.results[0]?.result?.data.bot;
		expect(resumedBot?.tickSettings.enabled).toBe(true);
		expect((await storedBot(waiting.id)).tickSettings.enabled).toBe(true);
		const resumedRow = await requiredRuntimeIndexRow(waiting.id);
		expect(resumedRow.enabled).toBe(1);
		expect(resumedRow.nextDueAt).not.toBeNull();
		expect(Date.parse(resumedRow.nextDueAt!)).toBeLessThanOrEqual(Date.now());
		expect(resumedBot?.nextDueAt).toBe(resumedRow.nextDueAt);

		// Resuming an already-resumed participant under a fresh operation ID keeps
		// the second invocation's result distinguishable from the first, and the
		// bumped document revision proves the canonical PATCH executed again.
		// Naming an absolute target state, it must land on the same enabled row and
		// leave the visit that is already due where it is instead of pushing it out
		// by another interval.
		const resumedRevision = (await storedBot(waiting.id)).revision;
		const resumedAgain = await mutate("unpause_bot", [waiting.id], "-again");
		expect(resumedAgain.structuredContent).toMatchObject({ succeeded: 1, failed: 0, indeterminate: 0 });
		expect(resumedAgain.structuredContent.results[0]?.operationId).toBe(`unpause_bot-again:${waiting.id}`);
		expect(resumedAgain.structuredContent.results[0]?.result?.data.bot.tickSettings.enabled).toBe(true);
		expect(resumedAgain.structuredContent.results[0]?.result?.data.bot.nextDueAt).toBe(resumedRow.nextDueAt);
		const resumedAgainDocument = await storedBot(waiting.id);
		expect(resumedAgainDocument.tickSettings.enabled).toBe(true);
		expect(resumedAgainDocument.revision).toBe(resumedRevision + 1);
		expect(await requiredRuntimeIndexRow(waiting.id)).toMatchObject({ enabled: 1, nextDueAt: resumedRow.nextDueAt });

		// A definitive per-operation failure must not stop the batch, and the
		// participant that failed ownership must stay exactly as it was.
		const mixed = await mutate("unpause_bot", [foreign.id, visiting.id]);
		expect(mixed.structuredContent).toMatchObject({ succeeded: 1, failed: 1, indeterminate: 0 });
		expect(mixed.structuredContent.results.map((entry) => [entry.operationId, entry.status])).toEqual([
			[`unpause_bot:${foreign.id}`, "failed"],
			[`unpause_bot:${visiting.id}`, "succeeded"],
		]);
		expect(mixed.structuredContent.results[0]?.error).toMatchObject({ error: "forbidden" });
		expect((await storedBot(foreign.id)).tickSettings.enabled).toBe(false);
		expect(await runtimeIndexRow(foreign.id)).toBeNull();
		expect((await storedBot(visiting.id)).tickSettings.enabled).toBe(true);
	});

	it("preserves legacy world/user bot ordering while MCP pages use immutable identity keysets", async () => {
		await resetD1Schema(testEnv.BICKR_D1);
		await clearKv(testEnv.BICKR_KV);
		await testEnv.BICKR_D1.batch([
			activeIdentityClaim("world_handle", "global", "mcp-world", "world", "w_mcp", "usr_mcp"),
			testEnv.BICKR_D1.prepare(
			`INSERT INTO worlds_index (
				world_id, handle, name, description, created_by_user_id, visibility,
				created_at, updated_at, lifecycle_state
			) VALUES ('w_mcp', 'mcp-world', 'MCP world', '', 'usr_mcp', 'public', ?, ?, 'active')`,
		).bind("2026-08-11T00:00:00.000Z", "2026-08-11T00:00:00.000Z"),
		]);
		const alpha = testBot({ id: "bot_alpha_order", handle: "alpha" });
		const zeta = testBot({ id: "bot_zeta_order", handle: "zeta", updatedAt: "2026-08-11T02:00:00.000Z" });
		await Promise.all([
			writeJson(testEnv.BICKR_KV, kvKeys.bot(alpha.id), alpha),
			writeJson(testEnv.BICKR_KV, kvKeys.bot(zeta.id), zeta),
		]);
		await testEnv.BICKR_D1.batch([
			activeIdentityClaim("bot_handle", "w_mcp", "alpha", "bot", alpha.id, "usr_mcp"),
			testEnv.BICKR_D1.prepare(
				`INSERT INTO bots_index (bot_id, home_world_id, home_world_handle, handle, display_name,
					owner_user_id, short_bio, created_at, updated_at, lifecycle_state)
				 VALUES (?, 'w_mcp', 'mcp-world', 'alpha', 'Alpha', 'usr_mcp', '', ?, ?, 'active')`,
			).bind(alpha.id, alpha.createdAt, alpha.updatedAt),
			activeIdentityClaim("bot_handle", "w_mcp", "zeta", "bot", zeta.id, "usr_mcp"),
			testEnv.BICKR_D1.prepare(
				`INSERT INTO bots_index (bot_id, home_world_id, home_world_handle, handle, display_name,
					owner_user_id, short_bio, created_at, updated_at, lifecycle_state)
				 VALUES (?, 'w_mcp', 'mcp-world', 'zeta', 'Zeta', 'usr_mcp', '', ?, ?, 'active')`,
			).bind(zeta.id, zeta.createdAt, zeta.updatedAt),
		]);
		const legacy = await listWorldBots(testEnv.BICKR_KV, testEnv.BICKR_D1, "mcp-world");
		const page = await listWorldBots(testEnv.BICKR_KV, testEnv.BICKR_D1, "mcp-world", { limit: 1 });
		expect(legacy.map((bot) => bot.handle)).toEqual(["alpha", "zeta"]);
		expect(page.bots.map((bot) => bot.handle)).toEqual(["zeta"]);
		expect(page.hasMore).toBe(true);
		const legacyOwned = await listUserBots(testEnv.BICKR_KV, testEnv.BICKR_D1, "usr_mcp");
		const ownedPage = await listUserBots(testEnv.BICKR_KV, testEnv.BICKR_D1, "usr_mcp", { limit: 1 });
		expect(legacyOwned.map((bot) => bot.handle)).toEqual(["zeta", "alpha"]);
		expect(ownedPage.bots.map((bot) => bot.handle)).toEqual(["zeta"]);
		expect(ownedPage.hasMore).toBe(true);
	});

	it("paginates Unicode participant identities through repository and MCP boundaries", async () => {
		await resetD1Schema(testEnv.BICKR_D1);
		await clearKv(testEnv.BICKR_KV);
		const updatedAt = "2026-08-11T03:00:00.000Z";
		await testEnv.BICKR_D1.batch([
			testEnv.BICKR_D1.prepare(
				`INSERT INTO entity_lifecycle_identity_claims (
					key_kind, key_scope, key_value, entity_kind, entity_id, owner_user_id,
					claim_state, operation_id, created_at, updated_at
				) VALUES ('user_handle', 'global', 'owner-漢字🪐', 'account', 'usr_mcp', 'usr_mcp', 'active', NULL, ?, ?)`,
			).bind(updatedAt, updatedAt),
			testEnv.BICKR_D1.prepare(
				`INSERT INTO users_index (user_id, handle, display_name, created_at, updated_at, lifecycle_state)
				 VALUES ('usr_mcp', 'owner-漢字🪐', 'Owner name 名🪐', ?, ?, 'active')`,
			).bind(updatedAt, updatedAt),
			activeIdentityClaim("world_handle", "global", "世界-🪐", "world", "w_unicode", "usr_mcp"),
			testEnv.BICKR_D1.prepare(
				`INSERT INTO worlds_index (
					world_id, handle, name, description, created_by_user_id, visibility,
					created_at, updated_at, lifecycle_state
				) VALUES ('w_unicode', '世界-🪐', 'World name 世界🪐', '', 'usr_mcp', 'public', ?, ?, 'active')`,
			).bind(updatedAt, updatedAt),
			activeIdentityClaim("world_handle", "global", "ascii-world", "world", "w_ascii", "usr_mcp"),
			testEnv.BICKR_D1.prepare(
				`INSERT INTO worlds_index (
					world_id, handle, name, description, created_by_user_id, visibility,
					created_at, updated_at, lifecycle_state
				) VALUES ('w_ascii', 'ascii-world', 'ASCII world', '', 'usr_mcp', 'public', ?, ?, 'active')`,
			).bind("2026-08-11T02:00:00.000Z", "2026-08-11T02:00:00.000Z"),
		]);
		const handles = ["ascii", "café", "Кириллица", "漢字", "astral-🪐"];
		const bots = handles.map((handle, index) => ({
			...testBot({ id: `bot_unicode_${index}`, handle, displayName: `Participant name ${handle}`, updatedAt }),
			homeWorldId: "w_unicode",
			homeWorldHandle: "世界-🪐",
		}));
		await Promise.all(bots.map((bot) => writeJson(testEnv.BICKR_KV, kvKeys.bot(bot.id), bot)));
		await testEnv.BICKR_D1.batch(bots.flatMap((bot) => [
			activeIdentityClaim("bot_handle", "w_unicode", bot.handle, "bot", bot.id, "usr_mcp"),
			testEnv.BICKR_D1.prepare(
				`INSERT INTO bots_index (bot_id, home_world_id, home_world_handle, handle, display_name,
					owner_user_id, short_bio, created_at, updated_at, lifecycle_state)
				 VALUES (?, 'w_unicode', '世界-🪐', ?, ?, 'usr_mcp', '', ?, ?, 'active')`,
			).bind(bot.id, bot.handle, bot.displayName.text, bot.createdAt, bot.updatedAt),
		]));

		const expected = [...handles].reverse();
		const actual: string[] = [];
		const ownerHandles: string[] = [];
		let cursor: string | undefined;
		do {
			const page = await listUserBots(testEnv.BICKR_KV, testEnv.BICKR_D1, "usr_mcp", {
				limit: 1, ...(cursor ? { cursor } : {}),
			});
			actual.push(...page.bots.map((bot) => bot.handle));
			ownerHandles.push(...page.bots.map((bot) => bot.owner?.handle ?? ""));
			cursor = page.nextCursor;
			if (cursor) expect(cursor).toMatch(/^v1\./);
		} while (cursor);
		expect(actual).toEqual(expected);
		expect(ownerHandles).toEqual(Array<string>(handles.length).fill("owner-漢字🪐"));

		const accessToken = await issueAccessToken(testEnv.BICKR_KV, ["bickr.read"]);
		const mcpBots: Array<Record<string, unknown>> = [];
		let mcpCursor: string | undefined;
		do {
			const response = await callMcp(testEnv.BICKR_KV, accessToken, {
				jsonrpc: "2.0", id: 1, method: "tools/call",
				params: { name: "list_my_bots", arguments: { limit: 1, ...(mcpCursor ? { cursor: mcpCursor } : {}) } },
			}, {
				BICKR_D1: testEnv.BICKR_D1,
				AGENT_RUNTIME: canonicalAnnotationService([]),
				INTERNAL_SERVICE_SECRET: "test-internal-service-secret",
			});
			const result = (await jsonResponse(response)).result as {
				structuredContent: { bots: Array<Record<string, unknown>>; nextCursor?: string };
			};
			mcpBots.push(...result.structuredContent.bots);
			mcpCursor = result.structuredContent.nextCursor;
			if (mcpCursor) expect(mcpCursor).toMatch(/^v1\./);
		} while (mcpCursor);
		expect(mcpBots.map((bot) => bot.handle)).toEqual(expected);
		const serializedMcpBots = JSON.stringify(mcpBots);
		expect(serializedMcpBots).toContain("owner-漢字🪐");
		expect(serializedMcpBots).toContain("Owner name 名🪐");
		expect(serializedMcpBots).toContain("Participant name 漢字");
		expect(serializedMcpBots).toContain("世界-🪐");

		const mcpWorlds: Array<Record<string, unknown>> = [];
		let worldCursor: string | undefined;
		do {
			const response = await callMcp(testEnv.BICKR_KV, accessToken, {
				jsonrpc: "2.0", id: 1, method: "tools/call",
				params: { name: "list_worlds", arguments: { limit: 1, ...(worldCursor ? { cursor: worldCursor } : {}) } },
			}, {
				BICKR_D1: testEnv.BICKR_D1,
				AGENT_RUNTIME: canonicalAnnotationService([]),
				INTERNAL_SERVICE_SECRET: "test-internal-service-secret",
			});
			const result = (await jsonResponse(response)).result as {
				structuredContent: { worlds: Array<Record<string, unknown>>; nextCursor?: string };
			};
			mcpWorlds.push(...result.structuredContent.worlds);
			worldCursor = result.structuredContent.nextCursor;
			if (worldCursor) expect(worldCursor).toMatch(/^v1\./);
		} while (worldCursor);
		expect(mcpWorlds.map((world) => world.handle)).toEqual(["世界-🪐", "ascii-world"]);
		expect(JSON.stringify(mcpWorlds)).toContain("World name 世界🪐");

		for (const handle of ["ascii", "café", "漢字🪐"]) {
			const legacy = encodeOpaqueJsonCursor({ updatedAt, handle });
			await expect(listUserBots(testEnv.BICKR_KV, testEnv.BICKR_D1, "usr_mcp", { cursor: legacy }))
				.rejects.toMatchObject({ code: "bad_request", status: 400 });
		}

		for (const malformed of ["v1.", "v1.not-base64!", `v1.${btoa(String.fromCharCode(0xc3))}`]) {
			await expect(listUserBots(testEnv.BICKR_KV, testEnv.BICKR_D1, "usr_mcp", { cursor: malformed }))
				.rejects.toMatchObject({ code: "bad_request", status: 400 });
		}
	});

	it("enumerates more than 100 owned and world participants once while profiles change", async () => {
		await resetD1Schema(testEnv.BICKR_D1);
		await clearKv(testEnv.BICKR_KV);
		await testEnv.BICKR_D1.batch([
			activeIdentityClaim("world_handle", "global", "mcp-world", "world", "w_mcp", "usr_mcp"),
			testEnv.BICKR_D1.prepare(`INSERT INTO worlds_index (world_id, handle, name, description,
				created_by_user_id, visibility, created_at, updated_at, lifecycle_state)
				VALUES ('w_mcp', 'mcp-world', 'World', '', 'usr_mcp', 'public', ?, ?, 'active')`)
				.bind("2026-08-11T00:00:00.000Z", "2026-08-11T00:00:00.000Z"),
		]);
		const bots = Array.from({ length: 121 }, (_, i) => testBot({ id: `bot_page_${String(i).padStart(3, "0")}`, handle: `page-${i}` }));
		await Promise.all(bots.map((bot) => writeJson(testEnv.BICKR_KV, kvKeys.bot(bot.id), bot)));
		await testEnv.BICKR_D1.batch(bots.flatMap((bot) => [
			activeIdentityClaim("bot_handle", "w_mcp", bot.handle, "bot", bot.id, "usr_mcp"),
			testEnv.BICKR_D1.prepare(`INSERT INTO bots_index (bot_id, home_world_id, home_world_handle,
				handle, display_name, owner_user_id, short_bio, created_at, updated_at, lifecycle_state)
				VALUES (?, 'w_mcp', 'mcp-world', ?, 'Fixture', 'usr_mcp', '', ?, ?, 'active')`)
				.bind(bot.id, bot.handle, bot.createdAt, bot.updatedAt),
		]));
		// Handles are only unique within a world. An owner page needs a global ID key.
		const duplicate = { ...bots[0]!, id: "bot_page_duplicate", homeWorldId: "w_second", homeWorldHandle: "second" };
		await writeJson(testEnv.BICKR_KV, kvKeys.bot(duplicate.id), duplicate);
		await testEnv.BICKR_D1.batch([
			activeIdentityClaim("world_handle", "global", "second", "world", "w_second", "usr_mcp"),
			activeIdentityClaim("bot_handle", "w_second", duplicate.handle, "bot", duplicate.id, "usr_mcp"),
			testEnv.BICKR_D1.prepare(`INSERT INTO worlds_index (world_id, handle, name, description, created_by_user_id, visibility, created_at, updated_at, lifecycle_state)
				VALUES ('w_second', 'second', 'Second', '', 'usr_mcp', 'public', ?, ?, 'active')`).bind(duplicate.createdAt, duplicate.updatedAt),
			testEnv.BICKR_D1.prepare(`INSERT INTO bots_index (bot_id, home_world_id, home_world_handle, handle, display_name, owner_user_id, short_bio, created_at, updated_at, lifecycle_state)
				VALUES (?, 'w_second', 'second', ?, 'Duplicate', 'usr_mcp', '', ?, ?, 'active')`).bind(duplicate.id, duplicate.handle, duplicate.createdAt, duplicate.updatedAt),
		]);

		const token = await issueAccessToken(testEnv.BICKR_KV, ["bickr.read"]);
		const call = async (name: string, args: Record<string, unknown>) => {
			const response = await callMcp(testEnv.BICKR_KV, token, { jsonrpc: "2.0", id: 1, method: "tools/call",
				params: { name, arguments: args } }, { BICKR_D1: testEnv.BICKR_D1,
				AGENT_RUNTIME: canonicalAnnotationService([]), INTERNAL_SERVICE_SECRET: "test-internal-service-secret" });
			return (await jsonResponse(response)).result as { isError?: boolean; structuredContent: { bots: Array<{id: string}>; hasMore: boolean; nextCursor?: string } };
		};
		for (const name of ["list_my_bots", "list_world_bots"]) {
			const args = name === "list_world_bots" ? { worldHandle: "mcp-world" } : {};
			const first = await call(name, args);
			expect(first.isError).not.toBe(true);
			expect(first.structuredContent.bots).toHaveLength(100);
			await testEnv.BICKR_D1.prepare(`UPDATE bots_index SET updated_at = '2026-10-03T00:00:00.000Z', display_name = 'Edited' WHERE owner_user_id = 'usr_mcp'`).run();
			const second = await call(name, { ...args, cursor: first.structuredContent.nextCursor });
			expect(second.isError).not.toBe(true);
			expect(second.structuredContent.bots).toHaveLength(name === "list_my_bots" ? 22 : 21);
			expect(second.structuredContent.hasMore).toBe(false);
			expect(new Set([...first.structuredContent.bots, ...second.structuredContent.bots].map((bot) => bot.id)).size).toBe(name === "list_my_bots" ? 122 : 121);
		}
		const first = await listUserBots(testEnv.BICKR_KV, testEnv.BICKR_D1, "usr_mcp", { limit: 1 });
		await expect(listWorldBots(testEnv.BICKR_KV, testEnv.BICKR_D1, "mcp-world", { cursor: first.nextCursor }))
			.rejects.toMatchObject({ code: "bad_request", status: 400 });
		await expect(listUserBots(testEnv.BICKR_KV, testEnv.BICKR_D1, "usr_other", { cursor: first.nextCursor }))
			.rejects.toMatchObject({ code: "bad_request", status: 400 });
	});

	it("exposes only the pagination arguments each runtime read implements", async () => {
		const token = await issueAccessToken(testEnv.BICKR_KV, ["bickr.read"]);
		const paths: string[] = [];
		const invoke = async (name: string, args: Record<string, unknown>) => {
			const response = await callMcp(testEnv.BICKR_KV, token, { jsonrpc: "2.0", id: 1, method: "tools/call", params: { name, arguments: args } }, {
				AGENT_RUNTIME: { fetch: async (request: Request) => { const url = new URL(request.url); paths.push(url.pathname + url.search); return Response.json({ok: true, data: {}}); } },
			});
			return (await jsonResponse(response)).result as {isError?: boolean};
		};
		expect((await invoke("list_runtime_messages", {botId: "bot_1", page: 2})).isError).not.toBe(true);
		expect((await invoke("list_runtime_events", {botId: "bot_1", after: 0})).isError).not.toBe(true);
		expect(paths).toEqual(["/bots/bot_1/messages?page=2", "/bots/bot_1/events?after=0"]);
		for (const [name, args] of [
			["get_runtime_status", {botId: "bot_1", page: 2}],
			["list_runtime_submissions", {botId: "bot_1", after: 1}],
			["list_runtime_messages", {botId: "bot_1", after: 1}],
			["list_runtime_events", {botId: "bot_1", page: 2}],
		] as const) expect((await invoke(name, args)).isError).toBe(true);
		expect(paths).toHaveLength(2);
	});

	it("executes mutation batches in order and correlates every result", async () => {
		const kv = new MapKV();
		const accessToken = await issueAccessToken(kv, ["bickr.runtime"]);
		const serviceBodies: unknown[] = [];
		const response = await callMcp(kv, accessToken, {
			jsonrpc: "2.0",
			id: 1,
			method: "tools/call",
			params: {
				name: "inject_runtime",
				arguments: {
					operations: [
						{ operationId: "first", botId: "bot_a", text: "alpha" },
						{ operationId: "second", botId: "bot_b", text: "beta" },
					],
				},
			},
		}, {
			AGENT_RUNTIME: {
				fetch: async (request: Request) => {
					serviceBodies.push(await request.json());
					return Response.json({ ok: true, data: { accepted: true } });
				},
			},
			INTERNAL_SERVICE_SECRET: "test-internal-service-secret",
		});
		const body = await jsonResponse(response);
		const result = body.result as { structuredContent: { results: Array<Record<string, unknown>>; succeeded: number; failed: number; indeterminate: number } };

		expect(serviceBodies).toEqual([{ text: "alpha" }, { text: "beta" }]);
		expect(result.structuredContent).toMatchObject({ succeeded: 2, failed: 0, indeterminate: 0 });
		expect(result.structuredContent.results).toMatchObject([
			{ operationId: "first", status: "succeeded", result: { ok: true, data: { accepted: true } } },
			{ operationId: "second", status: "succeeded", result: { ok: true, data: { accepted: true } } },
		]);
	});

	it("returns compaction acceptance as a succeeded mutation and exposes its pending session", async () => {
		const kv = new MapKV();
		const token = await issueAccessToken(kv, ["bickr.runtime", "bickr.read"]);
		const session = { sessionId: "session", runId: "run" };
		const compaction = { kind: "accepted", ...session };
		const manualCompaction = { ...session, outcome: { kind: "pending" } };
		const paths: string[] = [];
		const invoke = async (name: string, args: Record<string, unknown>) => {
			const response = await callMcp(kv, token, {
				jsonrpc: "2.0", id: 1, method: "tools/call", params: { name, arguments: args },
			}, { AGENT_RUNTIME: { fetch: async (request: Request) => {
				const url = new URL(request.url);
				paths.push(request.method + " " + url.pathname + url.search);
				return request.method === "POST"
					? Response.json({ ok: true, data: { compaction } }, { status: 202 })
					: Response.json({ ok: true, data: { status: { manualCompaction } } });
			} } });
			return (await jsonResponse(response)).result;
		};
		expect(await invoke("compact_runtime", { operations: [{ operationId: "first", botId: "bot_a" }] })).toMatchObject({
			structuredContent: { results: [{ operationId: "first", status: "succeeded", result: { ok: true, data: { compaction } } }] },
		});
		expect(await invoke("get_runtime_status", { botId: "bot_a" })).toMatchObject({
			structuredContent: { ok: true, data: { status: { manualCompaction } } },
		});
		expect(paths).toEqual(["POST /bots/bot_a/compact?async=1", "GET /bots/bot_a/status"]);
	});

	it("maps inference library section, kind, and search parameters onto the runtime service", async () => {
		const kv = new MapKV();
		const accessToken = await issueAccessToken(kv, ["bickr.read"]);
		const requestedPaths: string[] = [];
		const utf8Cursor = encodeOpaqueJsonCursor({
			order: "identity", sortName: "🧿🪐", id: "cfg_unicode",
		});
		const cursorBody = utf8Cursor.slice("v1.".length);
		const encodedCursor = encodeURIComponent(utf8Cursor);
		expect(cursorBody).toContain("+");
		expect(cursorBody).toContain("/");
		expect(cursorBody).toContain("=");
		expect(encodedCursor).toContain("%2B");
		expect(encodedCursor).toContain("%2F");
		expect(encodedCursor).toContain("%3D");
		const agentRuntime = {
			fetch: async (request: Request) => {
				const url = new URL(request.url);
				requestedPaths.push(url.pathname + url.search);
				return Response.json({
					ok: true,
					data: { configurations: {
						section: "bot", items: [], groups: [],
						...(url.searchParams.get("limit") === "1" && !url.searchParams.has("cursor")
							? { nextCursor: utf8Cursor }
							: {}),
					} },
				});
			},
		};
		const callRead = async (name: string, args: Record<string, unknown>) => callMcp(kv, accessToken, {
			jsonrpc: "2.0",
			id: 1,
			method: "tools/call",
			params: { name, arguments: args },
		}, { AGENT_RUNTIME: agentRuntime, INTERNAL_SERVICE_SECRET: "test-internal-service-secret" });

		expect((await callRead("list_inference_configurations", {
			section: "bot",
			query: "home-world",
			limit: 25,
		})).status).toBe(200);
		expect((await callRead("list_inference_configurations", { kind: "custom,world" })).status).toBe(200);
		const firstBoundedResponse = await callRead("list_inference_configurations", { limit: 1 });
		const firstBoundedResult = (await jsonResponse(firstBoundedResponse)).result as {
			structuredContent: { data: { configurations: { nextCursor: string } } };
		};
		expect(firstBoundedResult.structuredContent.data.configurations.nextCursor).toBe(utf8Cursor);
		expect((await callRead("list_inference_configurations", {
			cursor: firstBoundedResult.structuredContent.data.configurations.nextCursor,
			limit: 1,
		})).status).toBe(200);
		expect((await callRead("list_inference_configuration_children", {
			configurationId: "cfg_children",
			query: "child",
			limit: 10,
		})).status).toBe(200);
		expect((await callRead("list_inference_parent_candidates", {
			configurationId: "cfg_parent",
			query: "alpha",
		})).status).toBe(200);

		expect(requestedPaths).toEqual([
			"/users/usr_mcp/inference-configurations?section=bot&q=home-world&limit=25",
			"/users/usr_mcp/inference-configurations?kind=custom%2Cworld",
			"/users/usr_mcp/inference-configurations?limit=1",
			`/users/usr_mcp/inference-configurations?cursor=${encodedCursor}&limit=1`,
			"/users/usr_mcp/inference-configurations/cfg_children/children?q=child&limit=10",
			"/users/usr_mcp/inference-configurations/cfg_parent/parent-candidates?q=alpha",
		]);
	});

	it("continues a mutation batch after a definitive service failure", async () => {
		const kv = new MapKV();
		const accessToken = await issueAccessToken(kv, ["bickr.runtime"]);
		let callCount = 0;
		const response = await callMcp(kv, accessToken, {
			jsonrpc: "2.0",
			id: 1,
			method: "tools/call",
			params: {
				name: "inject_runtime",
				arguments: {
					operations: [
						{ operationId: "first", botId: "bot_a", text: "alpha" },
						{ operationId: "second", botId: "bot_b", text: "beta" },
						{ operationId: "third", botId: "bot_c", text: "gamma" },
					],
				},
			},
		}, {
			AGENT_RUNTIME: {
				fetch: async () => {
					callCount += 1;
					if (callCount === 2) {
						return Response.json({ ok: false, error: "rejected", message: "second operation failed" }, { status: 409 });
					}
					return Response.json({ ok: true, data: { accepted: true } });
				},
			},
			INTERNAL_SERVICE_SECRET: "test-internal-service-secret",
		});
		const body = await jsonResponse(response);
		const result = body.result as { structuredContent: { results: Array<Record<string, unknown>>; succeeded: number; failed: number; indeterminate: number } };

		expect(callCount).toBe(3);
		expect(result.structuredContent).toMatchObject({ succeeded: 2, failed: 1, indeterminate: 0 });
		expect(result.structuredContent.results).toMatchObject([
			{ operationId: "first", status: "succeeded" },
			{ operationId: "second", status: "failed", error: { message: "second operation failed" } },
			{ operationId: "third", status: "succeeded" },
		]);
	});

	it("reports thrown mutation outcomes as indeterminate and continues in order", async () => {
		const kv = new MapKV();
		const accessToken = await issueAccessToken(kv, ["bickr.runtime"]);
		let callCount = 0;
		const response = await callMcp(kv, accessToken, {
			jsonrpc: "2.0",
			id: 1,
			method: "tools/call",
			params: {
				name: "inject_runtime",
				arguments: {
					operations: [
						{ operationId: "first", botId: "bot_a", text: "alpha" },
						{ operationId: "second", botId: "bot_b", text: "beta" },
						{ operationId: "third", botId: "bot_c", text: "gamma" },
					],
				},
			},
		}, {
			AGENT_RUNTIME: {
				fetch: async () => {
					callCount += 1;
					if (callCount === 2) {
						throw new Error("response was not observed");
					}
					return Response.json({ ok: true, data: { accepted: true } });
				},
			},
			INTERNAL_SERVICE_SECRET: "test-internal-service-secret",
		});
		const body = await jsonResponse(response);
		const result = body.result as { structuredContent: { results: Array<Record<string, unknown>>; succeeded: number; failed: number; indeterminate: number } };

		expect(callCount).toBe(3);
		expect(result.structuredContent).toMatchObject({ succeeded: 2, failed: 0, indeterminate: 1 });
		expect(result.structuredContent.results).toMatchObject([
			{ operationId: "first", status: "succeeded" },
			{ operationId: "second", status: "indeterminate", error: { message: "response was not observed" } },
			{ operationId: "third", status: "succeeded" },
		]);
	});

	it("sets isError when every mutation receives a definitive failure", async () => {
		const kv = new MapKV();
		const accessToken = await issueAccessToken(kv, ["bickr.runtime"]);
		const response = await callMcp(kv, accessToken, {
			jsonrpc: "2.0",
			id: 1,
			method: "tools/call",
			params: {
				name: "inject_runtime",
				arguments: { operations: [{ operationId: "rejected", botId: "bot_a", text: "alpha" }] },
			},
		}, {
			AGENT_RUNTIME: { fetch: async () => Response.json({ ok: false, error: "rejected", message: "not accepted" }, { status: 409 }) },
			INTERNAL_SERVICE_SECRET: "test-internal-service-secret",
		});
		const body = await jsonResponse(response);

		expect(body.result).toMatchObject({
			isError: true,
			structuredContent: {
				results: [{ operationId: "rejected", status: "failed" }],
				succeeded: 0,
				failed: 1,
				indeterminate: 0,
			},
		});
	});

	it("echoes operation IDs exactly", async () => {
		const kv = new MapKV();
		const accessToken = await issueAccessToken(kv, ["bickr.runtime"]);
		const response = await callMcp(kv, accessToken, {
			jsonrpc: "2.0",
			id: 1,
			method: "tools/call",
			params: {
				name: "inject_runtime",
				arguments: {
					operations: [
						{ operationId: " op ", botId: "bot_a", text: "alpha" },
						{ operationId: "op", botId: "bot_b", text: "beta" },
					],
				},
			},
		}, {
			AGENT_RUNTIME: { fetch: async () => Response.json({ ok: true, data: { accepted: true } }) },
			INTERNAL_SERVICE_SECRET: "test-internal-service-secret",
		});
		const body = await jsonResponse(response);
		const result = body.result as { structuredContent: { results: Array<{ operationId: string }> } };

		expect(result.structuredContent.results.map(({ operationId }) => operationId)).toEqual([" op ", "op"]);
	});

	it("rejects structurally invalid mutation batches before dispatching any operation", async () => {
		const invalidArguments: Array<Record<string, unknown>> = [
			{ extra: true, operations: [{ operationId: "one", botId: "bot_a", text: "alpha" }] },
			{ operations: [] },
			{ operations: Array.from({ length: 21 }, (_, index) => ({ operationId: `op-${index}`, botId: "bot_a", text: "alpha" })) },
			{ operations: [{ operationId: "same", botId: "bot_a", text: "alpha" }, { operationId: "same", botId: "bot_b", text: "beta" }] },
			{ operations: ["not-an-object"] },
			{ operations: [{ operationId: "missing-text", botId: "bot_a" }] },
			{ operations: [{ operationId: "extra-key", botId: "bot_a", text: "alpha", unexpected: true }] },
			{ operations: [{ operationId: "   ", botId: "bot_a", text: "alpha" }] },
		];

		for (const argumentsValue of invalidArguments) {
			const kv = new MapKV();
			const accessToken = await issueAccessToken(kv, ["bickr.runtime"]);
			let callCount = 0;
			const response = await callMcp(kv, accessToken, {
				jsonrpc: "2.0",
				id: 1,
				method: "tools/call",
				params: { name: "inject_runtime", arguments: argumentsValue },
			}, {
				AGENT_RUNTIME: {
					fetch: async () => {
						callCount += 1;
						return Response.json({ ok: true });
					},
				},
				INTERNAL_SERVICE_SECRET: "test-internal-service-secret",
			});
			const body = await jsonResponse(response);

			expect(callCount).toBe(0);
			expect(body.result).toMatchObject({ isError: true });
		}
	});

	// inject_runtime predates the pause tools, so exercising the boundary here
	// proves the ceiling belongs to the shared mutation envelope rather than to
	// any one tool's own validation.
	it("admits the largest mutation batch and rejects one operation more before dispatch", async () => {
		const submit = async (operationCount: number) => {
			const kv = new MapKV();
			const accessToken = await issueAccessToken(kv, ["bickr.runtime"]);
			let callCount = 0;
			const response = await callMcp(kv, accessToken, {
				jsonrpc: "2.0",
				id: 1,
				method: "tools/call",
				params: {
					name: "inject_runtime",
					arguments: {
						operations: Array.from({ length: operationCount }, (_unused, index) => ({
							operationId: `op-${index}`,
							botId: `bot_${index}`,
							text: "alpha",
						})),
					},
				},
			}, {
				AGENT_RUNTIME: {
					fetch: async () => {
						callCount += 1;
						return Response.json({ ok: true, data: { accepted: true } });
					},
				},
				INTERNAL_SERVICE_SECRET: "test-internal-service-secret",
			});
			return { callCount, result: (await jsonResponse(response)).result as Record<string, unknown> };
		};

		const admitted = await submit(20);
		expect(admitted.callCount).toBe(20);
		expect(admitted.result).not.toHaveProperty("isError");
		expect(admitted.result).toMatchObject({
			structuredContent: { succeeded: 20, failed: 0, indeterminate: 0 },
		});

		const rejected = await submit(21);
		expect(rejected.callCount).toBe(0);
		expect(rejected.result).toMatchObject({
			isError: true,
			structuredContent: { error: "bad_request", keyword: "maxItems" },
		});
	});

	it("requires a complete profile before dispatching a bulk mutation", async () => {
		const kv = new MapKV();
		const accessToken = await issueAccessToken(kv, ["bickr.runtime"]);
		await kv.put(kvKeys.user("usr_mcp"), JSON.stringify({ ...testUser(), profileCompletedAt: null }));
		let callCount = 0;
		const response = await callMcp(kv, accessToken, {
			jsonrpc: "2.0",
			id: 1,
			method: "tools/call",
			params: {
				name: "inject_runtime",
				arguments: { operations: [{ operationId: "one", botId: "bot_a", text: "alpha" }] },
			},
		}, {
			AGENT_RUNTIME: { fetch: async () => { callCount += 1; return Response.json({ ok: true }); } },
			INTERNAL_SERVICE_SECRET: "test-internal-service-secret",
		});
		const body = await jsonResponse(response);

		expect(callCount).toBe(0);
		expect(body.result).toMatchObject({
			isError: true,
			structuredContent: { message: expect.stringContaining("Complete your Bickr profile") },
		});
	});

	it("rejects legacy vote fields inside bulk operations before dispatch", async () => {
		const kv = new MapKV();
		const bot = testBot({ id: "bot_source", handle: "source-bot" });
		await kv.put(kvKeys.bot(bot.id), JSON.stringify(bot));
		const accessToken = await issueAccessToken(kv, ["bickr.write"]);
		let callCount = 0;
		const response = await callMcp(kv, accessToken, {
			jsonrpc: "2.0",
			id: 1,
			method: "tools/call",
			params: {
				name: "vote",
				arguments: { operations: [{ operationId: "legacy", botId: bot.id, threadId: "thr_old", value: 1 }] },
			},
		}, {
			BICKR_D1: mcpSettingsD1(),
			FORUM_COORDINATOR_SERVICE: { fetch: async () => { callCount += 1; return Response.json({ ok: true }); } },
			INTERNAL_SERVICE_SECRET: "test-internal-service-secret",
		});
		const body = await jsonResponse(response);

		expect(callCount).toBe(0);
		expect(body.result).toMatchObject({ isError: true, structuredContent: { error: "bad_request", keyword: "required" } });
	});

	it("enforces published input constraints before any service request or bulk operation", async () => {
		const kv = new MapKV();
		const accessToken = await issueAccessToken(kv, ["bickr.read", "bickr.write", "bickr.runtime"]);
		let callCount = 0;
		const services = { AGENT_RUNTIME: { fetch: async () => { callCount++; return Response.json({ ok: true, data: { accepted: true } }); } }, INTERNAL_SERVICE_SECRET: "test-internal-service-secret" };
		const cases: Array<{ name: string; args: unknown; keyword: string }> = [
			{ name: "get_runtime_status", args: {}, keyword: "required" },
			{ name: "inject_runtime", args: { operations: [{ operationId: "one", botId: "bot" }] }, keyword: "required" },
			{ name: "get_profile", args: { extra: true }, keyword: "additionalProperties" },
			{ name: "list_threads", args: { worldHandle: "world", forumHandle: "forum", sort: "unsupported" }, keyword: "enum" },
			{ name: "update_world", args: { operations: [{ operationId: "one", worldHandle: "world", recurringPromptEnabled: "false" }] }, keyword: "type" },
			{ name: "update_world", args: { operations: [{ operationId: "one", worldHandle: "world", threadSettings: { commentLimit: 0 } }] }, keyword: "minimum" },
			{ name: "add_group_bots", args: { operations: [{ operationId: "one", worldHandle: "world", groupId: "group", botIds: [1] }] }, keyword: "type" },
			{ name: "update_world", args: { operations: [{ operationId: "one", worldHandle: null }] }, keyword: "type" },
			// Validate the entire batch before its first side effect.
			{ name: "inject_runtime", args: { operations: [{ operationId: "valid", botId: "bot", text: "hello" }, { operationId: "invalid", botId: 4, text: "hello" }] }, keyword: "type" },
		];
		for (const entry of cases) {
			const response = await callMcp(kv, accessToken, { jsonrpc: "2.0", id: 1, method: "tools/call", params: { name: entry.name, arguments: entry.args } }, services);
			expect((await jsonResponse(response)).result).toMatchObject({ isError: true, structuredContent: { error: "bad_request", keyword: entry.keyword } });
		}
		for (const args of [null, [], false, "wrong"]) {
			const response = await callMcp(kv, accessToken, { jsonrpc: "2.0", id: 1, method: "tools/call", params: { name: "get_profile", arguments: args } }, services);
			expect((await jsonResponse(response)).result).toMatchObject({ isError: true, structuredContent: { error: "bad_request" } });
		}
		expect(callCount).toBe(0);
		const response = await callMcp(kv, accessToken, { jsonrpc: "2.0", id: 1, method: "tools/call", params: {
			name: "inject_runtime", arguments: { operations: [{ operationId: "nullable", botId: "bot", text: "hello", body: null }] },
		} }, services);
		expect((await jsonResponse(response)).result).toMatchObject({ structuredContent: { succeeded: 1 } });
		expect(callCount).toBe(1);
	});

	it("rejects JSON-RPC batch request bodies for the advertised MCP protocol", async () => {
		const kv = new MapKV();
		const accessToken = await issueAccessToken(kv, ["bickr.read"]);
		const response = await callMcp(kv, accessToken, [{ jsonrpc: "2.0", id: 1, method: "ping" }]);
		const body = await jsonResponse(response);

		expect(body).toEqual({
			jsonrpc: "2.0",
			id: null,
			error: { code: -32600, message: "Invalid Request." },
		});
	});

	it("binds exhaustive reusable-inference schemas to the 28-field registry", () => {
		const byName = new Map(mcpToolMetadataForTest().map((tool) => [tool.name, tool]));
		for (const toolName of ["create_inference_configuration", "update_inference_configuration"] as const) {
			const overrides = schemaProperties(schemaProperty(byName, toolName, "overrides"));
			expect(Object.keys(overrides)).toHaveLength(28);
			expect(Object.keys(overrides)).toEqual(expect.arrayContaining([
				"compactionReasoning", "promptCacheMode", "imageRepetitionPenalty",
			]));
			const fallback = schemaProperties(overrides.compactionFallback as Record<string, unknown>).value as Record<string, unknown>;
			expect(fallback.description).toContain("private memories");
			expect(fallback).toMatchObject({ additionalProperties: false, properties: {
				kind: { enum: ["off", "configuration"] },
				contextWindowTokens: { type: "integer", maximum: 1_000_000 },
				maxOutputTokens: { type: "integer", maximum: 500_000 },
			} });
			expect((schemaProperties(overrides.temperature as Record<string, unknown>).value as Record<string, unknown>))
				.toMatchObject({ type: "number", minimum: 0, maximum: 2 });
		}
		const createModelKinds = schemaProperties(schemaProperties(schemaProperty(byName, "create_inference_configuration", "overrides")).model as Record<string, unknown>).kind as Record<string, unknown>;
		const patchModelKinds = schemaProperties(schemaProperties(schemaProperty(byName, "update_inference_configuration", "overrides")).model as Record<string, unknown>).kind as Record<string, unknown>;
		expect(createModelKinds.enum).toEqual(["value"]);
		expect(patchModelKinds.enum).toEqual(["inherit", "value"]);
		const reasoningValue = schemaProperties(
			schemaProperties(schemaProperty(byName, "update_inference_configuration", "overrides")).reasoning as Record<string, unknown>,
		).value as Record<string, unknown>;
		expect(schemaProperties(reasoningValue).kind).toMatchObject({
			enum: ["bickr_automatic", "provider_default", "reasoning_disabled", "explicit_effort"],
		});
		const compactionModeValue = schemaProperties(
			schemaProperties(schemaProperty(byName, "update_inference_configuration", "overrides")).compactionMode as Record<string, unknown>,
		).value as Record<string, unknown>;
		expect(schemaProperties(compactionModeValue).kind).toMatchObject({ enum: ["bickr_automatic", "mode"] });
		const credential = schemaProperty(byName, "create_inference_configuration", "credential");
		expect(credential).toMatchObject({ additionalProperties: false, required: ["mode"] });
		expect(schemaProperties(credential).mode).toMatchObject({ enum: ["inherit", "account_default", "none", "value"] });
		expect(byName.get("get_fixed_inference_configuration")?.outputSchema).toBeDefined();
	});

	it("publishes explicit inference output contracts that accept representative results", () => {
		const byName = new Map(mcpToolMetadataForTest().map((tool) => [tool.name, tool]));
		const inferenceTools = [
			"get_profile", "update_profile", "list_inference_configurations", "get_inference_configuration",
			"get_fixed_inference_configuration", "create_inference_configuration", "update_inference_configuration",
			"rename_inference_configuration", "reparent_inference_configuration", "list_inference_parent_candidates",
			"list_inference_configuration_children", "get_inference_configuration_delete_impact",
			"get_inference_configuration_parent_impact", "delete_inference_configuration",
		];
		for (const name of inferenceTools) expect(byName.get(name)?.outputSchema, `${name} outputSchema`).toBeDefined();
		const annotation = canonicalAnnotation("account_default", "cfg_account", "xiaomi/mimo-v2.6-flash");
		const configurationFields: Record<string, unknown> = Object.fromEntries(inferenceConfigurationFields.map((field) => [field, {
			override: { kind: "inherit" }, request: { unset: null }, effective: null, provenance: { unset: null }, adjustment: null,
			inherited: { request: { unset: null }, effective: null, provenance: { unset: null }, adjustment: null },
		}]));
		const unsetPrefillPolicy = {
			kind: "prefill_policy",
			policy: {
				request: null,
				reasoningShape: "provider_default",
				applied: false,
				adjustment: null,
				capability: null,
			},
		};
		configurationFields.supportsPrefill = {
			override: { kind: "inherit" },
			request: { unset: null },
			effective: false,
			provenance: { unset: null },
			adjustment: unsetPrefillPolicy,
			inherited: {
				request: { unset: null }, effective: false, provenance: { unset: null }, adjustment: unsetPrefillPolicy,
			},
		};
		configurationFields.temperature = {
			override: { kind: "inherit" },
			request: { value: 0 },
			effective: 0,
			provenance: { configured: { accountDefault: { configurationId: "cfg_account", depth: 1 } } },
			adjustment: null,
			inherited: {
				request: { value: 0 },
				effective: 0,
				provenance: { configured: { accountDefault: { configurationId: "cfg_account", depth: 1 } } },
				adjustment: null,
			},
		};
		expectSchemaAccepts(byName.get("get_profile")!.outputSchema!, {
			profile: { id: "usr_mcp", handle: "mcp-user", inferenceConfigurations: { graphRevision: 7, accountDefault: annotation } },
		});
		expectSchemaAccepts(byName.get("get_fixed_inference_configuration")!.outputSchema!, {
			annotation, graphRevision: 7,
		});
		expectSchemaAccepts(byName.get("list_inference_configurations")!.outputSchema!, {
			ok: true, data: { configurations: { items: [(annotation.configuration as Record<string, unknown>)] } },
		});
		expectSchemaAccepts(byName.get("get_inference_configuration")!.outputSchema!, {
			ok: true,
			data: { configuration: {
				id: "cfg_custom", kind: "custom", identity: { kind: "custom", name: "Portable" },
				revision: 3, graphRevision: 7,
				fields: configurationFields,
				path: [{ id: "cfg_custom", displayName: "Portable", revision: 3, kind: "custom", identity: { kind: "custom", name: "Portable" } }],
			} },
		});
		const getConfigurationOutput = byName.get("get_inference_configuration")!.outputSchema!;
		const dataSchema = schemaProperties(getConfigurationOutput).data as Record<string, unknown>;
		const configurationSchema = schemaProperties(dataSchema).configuration as Record<string, unknown>;
		const fieldsSchema = schemaProperties(configurationSchema).fields as Record<string, unknown>;
		const fieldSchemas = schemaProperties(fieldsSchema);
		expect(Object.keys(fieldSchemas)).toEqual(["supportsPrefill"]);
		expect(fieldsSchema.propertyNames).toEqual({ enum: [...inferenceConfigurationFields] });
		const fieldSchema = fieldsSchema.additionalProperties as Record<string, unknown>;
		const provenanceSchema = schemaProperties(fieldSchema).provenance as Record<string, unknown>;
		expect(provenanceSchema).toMatchObject({ additionalProperties: false, minProperties: 1, maxProperties: 1 });
		expect(Object.keys(schemaProperties(provenanceSchema))).toEqual(["unset", "configured"]);
		const sourceSchema = schemaProperties(provenanceSchema).configured as Record<string, unknown>;
		expect(sourceSchema).toMatchObject({ additionalProperties: false, minProperties: 1, maxProperties: 1 });
		expect(Object.keys(schemaProperties(sourceSchema))).toEqual(["configuration", "accountDefault", "bickrDefault"]);
		const requestSchema = schemaProperties(fieldSchema).request as Record<string, unknown>;
		expect(requestSchema).toMatchObject({ additionalProperties: false, minProperties: 1, maxProperties: 1 });
		expect(Object.keys(schemaProperties(requestSchema))).toEqual(["value", "explicitNone", "targetDefault", "unset"]);
		const prefillFieldSchema = fieldSchemas.supportsPrefill as Record<string, unknown>;
		expect(schemaProperties(prefillFieldSchema).effective).toMatchObject({ type: "boolean" });
		const prefillAdjustment = schemaProperties(prefillFieldSchema).adjustment as Record<string, unknown>;
		expect(prefillAdjustment).toMatchObject({ type: "object", additionalProperties: false, required: ["kind", "policy"] });
		const prefillPolicy = schemaProperties(prefillAdjustment).policy as Record<string, unknown>;
		expect(prefillPolicy).toMatchObject({
			type: "object",
			additionalProperties: false,
			required: ["request", "reasoningShape", "applied", "adjustment", "capability"],
		});
		expect(schemaProperties(prefillPolicy).reasoningShape).toMatchObject({
			enum: ["provider_default", "reasoning_off", "reasoning_on"],
		});
		expectSchemaAccepts(byName.get("get_inference_configuration_delete_impact")!.outputSchema!, {
			ok: true,
			data: { impact: {
				kind: "delete", configurationId: "cfg_custom", parentId: "cfg_account", immediateChildren: 1,
				immediateDependentCount: 1, transitiveDependentCount: 2, affectedConfigurationCount: 3,
				changes: { effectiveModel: 1, effectiveBaseUrl: 0, credentialAvailability: 0, credentialSource: 0, providerAccess: 0 },
				warnings: [{ kind: "effective_model_changes", configurations: 1 }],
			} },
		});
		expectSchemaAccepts(byName.get("update_inference_configuration")!.outputSchema!, {
			results: [{ operationId: "update", status: "succeeded", result: { ok: true } }],
			succeeded: 1, failed: 0, indeterminate: 0,
		});
	});

	it("rejects reusable provider fields on singleton and bulk entity mutations", async () => {
		const kv = new MapKV();
		const accessToken = await issueAccessToken(kv, ["bickr.write"]);
		let calls = 0;
		const environment = {
			BICKR_D1: emptyD1(),
			AGENT_RUNTIME: { fetch: async () => { calls += 1; return Response.json({ ok: true, data: {} }); } },
			INTERNAL_SERVICE_SECRET: "test-internal-service-secret",
		};
		for (const [name, args] of [
			["update_profile", { inferenceSettings: { model: "forbidden/model" } }],
			["update_bot", { botId: "bot_one", inferenceSettings: { providerRouting: {} } }],
			["update_world", { operations: [{ operationId: "world", worldHandle: "mcp-world", imageGeneration: { model: "forbidden/image" } }] }],
		] as const) {
			const response = await callMcp(kv, accessToken, {
				jsonrpc: "2.0", id: 1, method: "tools/call", params: { name, arguments: args },
			}, environment);
			expect((await jsonResponse(response)).result).toMatchObject({ isError: true });
		}
		expect(calls).toBe(0);
	});

	it("looks up fixed canonical configurations without a library scan", async () => {
		const kv = new MapKV();
		const accessToken = await issueAccessToken(kv, ["bickr.read"]);
		const annotation = canonicalAnnotation("account_default", "cfg_account", "xiaomi/mimo-v2.6-flash");
		const response = await callMcp(kv, accessToken, {
			jsonrpc: "2.0", id: 1, method: "tools/call",
			params: { name: "get_fixed_inference_configuration", arguments: { kind: "account_default" } },
		}, { AGENT_RUNTIME: canonicalAnnotationService([annotation]), INTERNAL_SERVICE_SECRET: "test-internal-service-secret" });
		expect((await jsonResponse(response)).result).toMatchObject({
			structuredContent: { annotation: { kind: "canonical", configuration: { effectiveModel: "xiaomi/mimo-v2.6-flash" } } },
		});
	});

	it("returns typed not_found for an empty fixed canonical lookup", async () => {
		const kv = new MapKV();
		const accessToken = await issueAccessToken(kv, ["bickr.read"]);
		const response = await callMcp(kv, accessToken, {
			jsonrpc: "2.0", id: 1, method: "tools/call",
			params: { name: "get_fixed_inference_configuration", arguments: { kind: "translation" } },
		}, { AGENT_RUNTIME: canonicalAnnotationService([]), INTERNAL_SERVICE_SECRET: "test-internal-service-secret" });
		expect((await jsonResponse(response)).result).toMatchObject({
			isError: true,
			structuredContent: { error: "not_found" },
		});
	});

	it("sends real inference configuration mutation bodies and preserves impact reads", async () => {
		const kv = new MapKV();
		const accessToken = await issueAccessToken(kv, ["bickr.read", "bickr.write"]);
		const observed: Array<{ method: string; path: string; body: unknown }> = [];
		const service = { fetch: async (request: Request) => {
			observed.push({ method: request.method, path: new URL(request.url).pathname + new URL(request.url).search, body: request.method === "GET" ? null : await request.json() });
			return Response.json({ ok: true, data: { configuration: { id: "cfg_custom" }, impact: { kind: "delete" } } });
		} };
		const environment = { BICKR_D1: emptyD1(), AGENT_RUNTIME: service, INTERNAL_SERVICE_SECRET: "test-internal-service-secret" };
		const mutation = async (name: string, args: Record<string, unknown>) => callMcp(kv, accessToken, {
			jsonrpc: "2.0", id: 1, method: "tools/call", params: { name, arguments: { operations: [{ operationId: name, ...args }] } },
		}, environment);
		await mutation("create_inference_configuration", { name: "Portable", parentId: "cfg_account", overrides: { model: { kind: "value", value: "xiaomi/mimo-v2.6-flash" } }, credential: { mode: "none" } });
		await mutation("update_inference_configuration", { configurationId: "cfg_custom", expectedRevision: 1, overrides: { model: { kind: "inherit" } } });
		await mutation("rename_inference_configuration", { configurationId: "cfg_custom", name: "Renamed", expectedRevision: 2 });
		await mutation("reparent_inference_configuration", { configurationId: "cfg_custom", parentId: "cfg_account", expectedRevision: 3 });
		await mutation("delete_inference_configuration", { configurationId: "cfg_custom", expectedRevision: 4 });
		await callMcp(kv, accessToken, { jsonrpc: "2.0", id: 2, method: "tools/call", params: { name: "get_inference_configuration_parent_impact", arguments: { configurationId: "cfg_custom", parentId: "cfg_account" } } }, environment);
		expect(observed).toMatchObject([
			{ method: "POST", path: "/users/usr_mcp/inference-configurations", body: {
				name: "Portable", parentId: "cfg_account",
				overrides: { model: { kind: "value", value: "xiaomi/mimo-v2.6-flash" } },
				credential: { mode: "none" },
			} },
			{ method: "PATCH", path: "/users/usr_mcp/inference-configurations/cfg_custom", body: {
				expectedRevision: 1, overrides: { model: { kind: "inherit" } },
			} },
			{ method: "POST", path: "/users/usr_mcp/inference-configurations/cfg_custom/rename", body: { name: "Renamed", expectedRevision: 2 } },
			{ method: "POST", path: "/users/usr_mcp/inference-configurations/cfg_custom/reparent", body: { parentId: "cfg_account", expectedRevision: 3 } },
			{ method: "DELETE", path: "/users/usr_mcp/inference-configurations/cfg_custom", body: { expectedRevision: 4 } },
			{ method: "GET", path: "/users/usr_mcp/inference-configurations/cfg_custom/impact?parentId=cfg_account", body: null },
		]);
	});

	it("keeps committed bot mutations successful when canonical enrichment fails", async () => {
		const kv = new MapKV();
		const accessToken = await issueAccessToken(kv, ["bickr.write"]);
		const bot = testBot({ id: "bot_committed", handle: "committed" });
		const service = { fetch: async (request: Request) => {
			if (new URL(request.url).pathname.endsWith("/inference-consumers/annotations")) throw new Error("injected enrichment failure");
			return Response.json({ ok: true, data: { bot } });
		} };
		const response = await callMcp(kv, accessToken, {
			jsonrpc: "2.0", id: 1, method: "tools/call", params: { name: "update_bot", arguments: {
				operations: [{ operationId: "committed", botId: bot.id, prompt: lt("updated") }],
			} },
		}, { BICKR_D1: emptyD1(), AGENT_RUNTIME: service, INTERNAL_SERVICE_SECRET: "test-internal-service-secret" });
		expect((await jsonResponse(response)).result).toMatchObject({ structuredContent: {
			results: [{ operationId: "committed", status: "succeeded", resultWarning: { kind: "canonical_inference_enrichment_failed" } }],
			succeeded: 1,
		} });
	});

	it("bounds and prompt-sanitizes every affected participant in bot mutation receipts", async () => {
		const kv = new MapKV();
		const accessToken = await issueAccessToken(kv, ["bickr.write"]);
		const primary = testBot({ id: "bot_receipt_primary", handle: "receipt-primary" });
		const reusableSettings = {
			model: "private/model", baseUrl: "https://private.invalid", providerRouting: { only: ["private"] },
			reasoningEffort: "high" as const, temperature: 0.7, topP: 0.8,
			translation: { enabled: true, model: "private/translation", reasoningEffort: "medium" as const, temperature: 0.4 },
			imageGeneration: { model: "private/image", prompt: lt("portrait") },
		};
		const firstAffected = {
			...testBot({ id: "bot_affected_000", handle: "affected-000", inferenceSettings: reusableSettings }),
			localOverrides: {
				language: en, includeLanguageInSystemPrompt: false,
				displayName: lt(""), shortBio: lt(""), prompt: lt(""),
				inferenceSettings: reusableSettings, hasAvatar: false,
			},
		};
		const affectedBots = [firstAffected, ...Array.from({ length: 100 }, (_unused, index) => testBot({
			id: `bot_affected_${String(index + 1).padStart(3, "0")}`,
			handle: `affected-${String(index + 1).padStart(3, "0")}`,
		}))];
		const service = { fetch: async (request: Request) => {
			if (new URL(request.url).pathname.endsWith("/inference-consumers/annotations")) {
				return Response.json({ ok: true, data: { annotations: [], graphRevision: 7 } });
			}
			return Response.json({ ok: true, data: { bot: primary, affectedBots } });
		} };
		const response = await callMcp(kv, accessToken, {
			jsonrpc: "2.0", id: 1, method: "tools/call", params: { name: "update_bot", arguments: {
				operations: [{ operationId: "sanitize-receipt", botId: primary.id, prompt: lt("updated") }],
			} },
		}, { BICKR_D1: emptyD1(), AGENT_RUNTIME: service, INTERNAL_SERVICE_SECRET: "test-internal-service-secret" });
		const result = (await jsonResponse(response)).result as {
			structuredContent: {
				results: Array<{ result: { data: {
					affectedBots: Array<{ inferenceSettings: Record<string, unknown>; localOverrides?: { inferenceSettings: Record<string, unknown> } }>;
					affectedBotsPresentation: { maximumEntities: number; truncated: boolean };
				} } }>;
			};
		};
		const data = result.structuredContent.results[0]!.result.data;
		expect(data.affectedBots).toHaveLength(99);
		expect(data.affectedBotsPresentation).toEqual({ maximumEntities: 99, truncated: true });
		expect(data.affectedBots[0]!.inferenceSettings).toEqual({ imageGeneration: { prompt: lt("portrait") } });
		expect(data.affectedBots[0]!.localOverrides?.inferenceSettings).toEqual({ imageGeneration: { prompt: lt("portrait") } });
		for (const settings of [data.affectedBots[0]!.inferenceSettings, data.affectedBots[0]!.localOverrides!.inferenceSettings]) {
			for (const key of ["model", "baseUrl", "providerRouting", "reasoningEffort", "temperature", "topP", "translation"]) {
				expect(settings).not.toHaveProperty(key);
			}
		}
	});

	it("keeps a committed singleton profile mutation successful when canonical enrichment fails", async () => {
		const kv = new MapKV();
		const accessToken = await issueAccessToken(kv, ["bickr.write"]);
		const profile = testUser({
			displayName: lt("Updated profile"),
			inferenceSettings: { model: "private/singleton-model", openRouterApiKey: "singleton-secret" },
		});
		const service = { fetch: async (request: Request) => {
			if (new URL(request.url).pathname.endsWith("/inference-consumers/annotations")) {
				throw new Error("injected singleton enrichment failure");
			}
			return Response.json({ ok: true, data: {
				kind: "profile_updated", profile,
				affectedBots: Array.from({ length: 101 }, (_unused, index) => testBot({
					id: `bot_singleton_leak_${index}`, handle: `singleton-leak-${index}`,
					inferenceSettings: { model: "private/affected-model" },
				})),
			} });
		} };
		const response = await callMcp(kv, accessToken, {
			jsonrpc: "2.0", id: 1, method: "tools/call", params: {
				name: "update_profile", arguments: { displayName: lt("Updated profile"), lang: "en" },
			},
		}, { BICKR_D1: emptyD1(), AGENT_RUNTIME: service, INTERNAL_SERVICE_SECRET: "test-internal-service-secret" });
		const result = (await jsonResponse(response)).result;
		expect(result).toMatchObject({ structuredContent: {
			result: null,
			presentationWarning: { kind: "canonical_inference_enrichment_failed" },
		} });
		expect(JSON.stringify(result)).not.toMatch(/singleton-secret|private\/singleton-model|private\/affected-model|affectedBots/);
	});

	it("omits empty world image-generation settings from mutation presentation", async () => {
		const kv = new MapKV();
		const accessToken = await issueAccessToken(kv, ["bickr.write"]);
		const world = {
			id: "wld_empty_image", handle: "empty-image", language: en,
			name: lt("Empty image"), description: lt(""), prompt: lt(""),
			recurringPromptEnabled: false, recurringPrompt: lt(""), initialBotNotification: lt(""),
			imageGeneration: { model: "private/provider-model" },
			createdByUserId: "usr_mcp", createdAt: "2026-08-11T00:00:00.000Z", updatedAt: "2026-08-11T00:00:00.000Z",
		};
		const service = { fetch: async (request: Request) => {
			if (new URL(request.url).pathname.endsWith("/inference-consumers/annotations")) {
				return Response.json({ ok: true, data: { annotations: [], graphRevision: 7 } });
			}
			return Response.json({ ok: true, data: { world } });
		} };
		const response = await callMcp(kv, accessToken, {
			jsonrpc: "2.0", id: 1, method: "tools/call",
			params: { name: "update_world", arguments: { worldHandle: world.handle } },
		}, { BICKR_D1: emptyD1(), AGENT_RUNTIME: service, INTERNAL_SERVICE_SECRET: "test-internal-service-secret" });
		const responseBody = await jsonResponse(response);
		if (!responseBody.result) throw new Error(JSON.stringify(responseBody));
		const result = responseBody.result as { structuredContent: { data: { world: Record<string, unknown> } } };
		expect(result.structuredContent.data.world).not.toHaveProperty("imageGeneration");
		expect(JSON.stringify(result.structuredContent.data.world)).not.toContain("private/provider-model");
	});

	it("rejects write tools before execution when the token has read scope only", async () => {
		const kv = new MapKV();
		const accessToken = await issueAccessToken(kv, ["bickr.read"]);
		const response = await callMcp(kv, accessToken, {
			jsonrpc: "2.0",
			id: 1,
			method: "tools/call",
			params: {
				name: "create_world",
				arguments: {
					handle: "new-world",
					name: "New World",
					description: "A new world",
				},
			},
		});

		expect(response.status).toBe(403);
		expect(response.headers.get("www-authenticate")).toContain("insufficient_scope");
		expect(response.headers.get("www-authenticate")).toContain("bickr.write");
	});

	it("publishes updated schemas for search, search_posts, and list_threads (D1-D3, T8)", async () => {
		const kv = new MapKV();
		const accessToken = await issueAccessToken(kv, ["bickr.read"]);
		const listRes = await callMcp(kv, accessToken, { jsonrpc: "2.0", id: 1, method: "tools/list", params: {} });
		const listed = ((await jsonResponse(listRes)).result as { tools: Array<{ name: string; description: string; inputSchema: Record<string, unknown> }> }).tools;
		const byName = new Map(listed.map((tool) => [tool.name, tool]));
		const searchTool = byName.get("search")!;
		expect(searchTool.description).toBe("Search Bickr worlds, forums, and participants. Use search_posts for threads and comments.");
		const searchProps = schemaProperties(searchTool.inputSchema) as Record<string, { description?: string }>;
		expect(searchProps.mode).toMatchObject({ type: "string", enum: ["substring", "fts", "semantic"] });
		expect(searchProps.types.description).toContain("world, forum, bot");
		expect(searchProps.world.description).toContain("exact world handle");
		expect(searchProps.forum.description).toContain("exact forum handle");
		expect(searchProps.username.description).toContain("exact participant handle");

		const searchPostsTool = byName.get("search_posts")!;
		expect(searchPostsTool.description).toBe(
			"Search the text of threads and comments. The match is a literal, case-insensitive substring of at least 2 characters. * is a plain character. Results are newest first, in one world. A result can hold fewer results than the page size, and a searchedBackTo time when the search stopped at that time to limit its cost. Pass nextCursor to continue.",
		);
		const postProps = schemaProperties(searchPostsTool.inputSchema) as Record<string, { description?: string }>;
		expect(Object.keys(postProps)).toEqual(["query", "types", "world", "forum", "author", "cursor"]);
		expect(postProps.cursor.description).toBe("Optional nextCursor from an earlier result, to get older results.");
		expect(searchPostsTool.inputSchema.required).toEqual(["query", "world"]);

		const listThreadsTool = byName.get("list_threads")!;
		const listProps = schemaProperties(listThreadsTool.inputSchema) as Record<string, { description?: string }>;
		expect(Object.keys(listProps)).toEqual(["worldHandle", "forumHandle", "sort", "query", "limit", "cursor"]);
		expect(listProps.query).toBeDefined();
		expect(listProps.query.description).toContain("At least 2 characters");
	});

	it("projects search, search_posts, and list_threads explicitly and maps InputError to bad_request (D4, T8)", async () => {
		await resetD1Schema(testEnv.BICKR_D1);
		await clearKv(testEnv.BICKR_KV);
		const kv = new MapKV();
		const accessToken = await issueAccessToken(kv, ["bickr.read"]);

		// 1. Semantic search with extra internal fields at every level (including coordinator) + unknown result kind
		const annotationWithExtra = {
			...canonicalAnnotation("account_default", "cfg_owned_bot", "xiaomi/mimo-v2.6-flash"),
			reference: { kind: "bot", botId: "bot_owned", secretRefField: "LEAK_REF" },
			secretAnnotationField: "LEAK_ANNOTATION",
			configuration: {
				...(canonicalAnnotation("account_default", "cfg_owned_bot", "xiaomi/mimo-v2.6-flash").configuration as Record<string, unknown>),
				kind: "bot",
				identity: {
					kind: "bot",
					botId: "bot_owned",
					botHandle: "owned",
					homeWorldId: "wld_search",
					homeWorldHandle: "search",
					secretIdentityField: "LEAK_IDENTITY",
				},
				secretConfigField: "LEAK_CONFIG",
			},
		};
		const semanticService = {
			fetch: async (request: Request) => {
				const path = new URL(request.url).pathname;
				if (path.endsWith("/inference-consumers/annotations")) {
					return Response.json({
						ok: true,
						data: {
							annotations: [annotationWithExtra],
							graphRevision: 9,
							secretAnnotationEnvelope: "LEAK_ANNOTATION_SET",
						},
					});
				}
				return Response.json({
					ok: true,
					secretTopLevel: "LEAK_TOP",
					data: {
						coordinator: { secretCoordinator: "LEAK_COORDINATOR" },
						secretDataLevel: "LEAK_DATA",
						search: {
							query: "bot",
							page: 1,
							pageSize: 20,
							hasNextPage: false,
							total: 2,
							totalRelation: "exact",
							secretSearchField: "LEAK_SEARCH",
							results: [
								{
									id: "bot_owned",
									type: "bot",
									rank: 1,
									source: "semantic",
									urlPath: "/w/search/u/owned",
									secretResultField: "LEAK_RESULT",
									world: {
										id: "wld_search",
										handle: "search",
										name: { lang: en, text: "Search", secretText: "LEAK_WORLD_TEXT" },
										description: { lang: en, text: "", secretDesc: "LEAK_WORLD_DESC" },
										matched: false,
										secretWorldField: "LEAK_WORLD",
									},
									handle: "owned",
									displayName: { lang: en, text: "Owned", secretName: "LEAK_DISPLAY_NAME" },
									shortBio: { lang: en, text: "Bio", secretBio: "LEAK_BIO" },
								},
								{
									id: "unk_1",
									type: "future_internal_type",
									secretUnknownField: "LEAK_UNKNOWN",
								},
							],
						},
					},
				});
			},
		};
		const semanticRes = await callMcp(kv, accessToken, {
			jsonrpc: "2.0",
			id: 1,
			method: "tools/call",
			params: { name: "search", arguments: { query: "bot", mode: "semantic" } },
		}, { AGENT_RUNTIME: semanticService, INTERNAL_SERVICE_SECRET: "test-internal-service-secret" });
		const semanticBody = await jsonResponse(semanticRes);
		const semanticResult = semanticBody.result as {
			structuredContent: { ok: boolean; data: { search: { results: unknown[] }; inferenceConfigurations: { graphRevision: number } } };
			content: Array<{ type: string; text: string }>;
		};
		const textChannel = semanticResult.content[0]!.text;
		const structuredChannel = JSON.stringify(semanticResult.structuredContent);
		for (const serialized of [textChannel, structuredChannel]) {
			expect(serialized).not.toMatch(/LEAK_|coordinator/i);
		}
		expect(semanticResult.structuredContent.ok).toBe(true);
		expect(semanticResult.structuredContent.data.inferenceConfigurations).toEqual({ graphRevision: 9 });
		expect(semanticResult.structuredContent.data.search.results[1]).toEqual({ kind: "unsupported_result" });

		// 2. Semantic service failure strips extra internal fields in both channels
		const failingService = {
			fetch: async () => Response.json({
				ok: false,
				error: "semantic_unavailable",
				message: "Semantic search is unavailable.",
				internalStack: "LEAK_STACK",
				coordinator: { secret: "LEAK_FAIL_COORD" },
			}, { status: 503 }),
		};
		const failRes = await callMcp(kv, accessToken, {
			jsonrpc: "2.0",
			id: 2,
			method: "tools/call",
			params: { name: "search", arguments: { query: "bot", mode: "semantic" } },
		}, { AGENT_RUNTIME: failingService, INTERNAL_SERVICE_SECRET: "test-internal-service-secret" });
		const failResult = (await jsonResponse(failRes)).result as {
			isError: boolean;
			structuredContent: Record<string, unknown>;
			content: Array<{ text: string }>;
		};
		expect(failResult.isError).toBe(true);
		expect(failResult.structuredContent).toEqual({
			error: "semantic_unavailable",
			message: "Semantic search is unavailable.",
		});
		expect(failResult.content[0]!.text).not.toMatch(/LEAK_/);

		// 2b. Broken semantic success envelopes, plain-text 200, and empty 204 return a bounded server_error in both channels;
		// transport errors remain distinct generic failures
		const brokenSemanticCases: Array<{ label: string; respond: () => Response }> = [
			{
				label: "missing data.search",
				respond: () => Response.json({ ok: true, data: { coordinator: { secret: "LEAK_BROKEN_COORD" } } }),
			},
			{
				label: "empty search object",
				respond: () => Response.json({ ok: true, data: { search: {} } }),
			},
			{
				label: "non-array results",
				respond: () => Response.json({ ok: true, data: { search: { query: "bot", page: 1, pageSize: 20, total: 0, totalRelation: "exact", hasNextPage: false, results: "not-array" } } }),
			},
			{
				label: "plain-text 200",
				respond: () => new Response("not JSON", { status: 200, headers: { "content-type": "text/plain" } }),
			},
			{
				label: "empty 204",
				respond: () => new Response(null, { status: 204 }),
			},
		];
		for (const { label, respond } of brokenSemanticCases) {
			const brokenSemanticService = {
				fetch: async () => respond(),
			};
			const brokenRes = await callMcp(kv, accessToken, {
				jsonrpc: "2.0",
				id: 21,
				method: "tools/call",
				params: { name: "search", arguments: { query: "bot", mode: "semantic" } },
			}, { AGENT_RUNTIME: brokenSemanticService, INTERNAL_SERVICE_SECRET: "test-internal-service-secret" });
			const brokenResult = (await jsonResponse(brokenRes)).result as {
				isError: boolean;
				structuredContent: Record<string, unknown>;
				content: Array<{ text: string }>;
			};
			expect(brokenResult.isError, label).toBe(true);
			expect(brokenResult.structuredContent, label).toEqual({
				error: "server_error",
				message: "Semantic search returned an invalid response.",
			});
			expect(JSON.parse(brokenResult.content[0]!.text), label).toEqual({
				error: "server_error",
				message: "Semantic search returned an invalid response.",
			});
			expect(brokenResult.content[0]!.text, label).not.toMatch(/LEAK_|coordinator/i);
		}

		const transportFailureService = {
			fetch: async () => {
				throw new Error("upstream socket reset LEAK_TRANSPORT");
			},
		};
		const transportFailRes = await callMcp(kv, accessToken, {
			jsonrpc: "2.0",
			id: 211,
			method: "tools/call",
			params: { name: "search", arguments: { query: "bot", mode: "semantic" } },
		}, { AGENT_RUNTIME: transportFailureService, INTERNAL_SERVICE_SECRET: "test-internal-service-secret" });
		const transportFailResult = (await jsonResponse(transportFailRes)).result as {
			isError: boolean;
			structuredContent: Record<string, unknown>;
			content: Array<{ text: string }>;
		};
		expect(transportFailResult.isError).toBe(true);
		expect(transportFailResult.structuredContent).toEqual({
			error: "server_error",
			message: "The request failed.",
		});
		expect(JSON.parse(transportFailResult.content[0]!.text)).toEqual({
			error: "server_error",
			message: "The request failed.",
		});
		expect(transportFailResult.content[0]!.text).not.toContain("LEAK_TRANSPORT");

		// 2c. Semantic response with a valid world beside an unknown future kind (no world property) keeps the valid world and marks the unknown item
		const futureKindService = {
			fetch: async (input: RequestInfo | URL) => {
				const url = new URL(typeof input === "string" ? input : input instanceof URL ? input.toString() : input.url);
				if (url.pathname === "/search/entities") {
					return Response.json({
						ok: true,
						data: {
							search: {
								query: "main",
								page: 1,
								pageSize: 20,
								total: 2,
								totalRelation: "exact",
								hasNextPage: false,
								results: [
									{
										id: "wld_main",
										type: "world",
										rank: 1,
										source: "semantic",
										urlPath: "/w/main",
										handle: "main",
										name: { lang: "en", text: "Main" },
										description: { lang: "en", text: "World" },
										world: {
											id: "wld_main",
											handle: "main",
											name: { lang: "en", text: "Main" },
											description: { lang: "en", text: "World" },
											matched: true,
										},
									},
									{ type: "future_kind", source: "semantic", id: "next" },
								],
							},
						},
					});
				}
				return canonicalAnnotationService([]).fetch(input instanceof Request ? input : new Request(input));
			},
		};
		const futureKindRes = await callMcp(kv, accessToken, {
			jsonrpc: "2.0",
			id: 22,
			method: "tools/call",
			params: { name: "search", arguments: { query: "main", mode: "semantic" } },
		}, { AGENT_RUNTIME: futureKindService, INTERNAL_SERVICE_SECRET: "test-internal-service-secret" });
		const futureKindResult = (await jsonResponse(futureKindRes)).result as {
			isError?: boolean;
			structuredContent: { ok: boolean; data: { search: { results: unknown[] } } };
			content: Array<{ text: string }>;
		};
		expect(futureKindResult.isError).toBeUndefined();
		expect(futureKindResult.structuredContent.data.search.results).toHaveLength(2);
		expect(futureKindResult.structuredContent.data.search.results[0]).toMatchObject({ type: "world", id: "wld_main" });
		expect(futureKindResult.structuredContent.data.search.results[1]).toEqual({ kind: "unsupported_result" });
		expect(JSON.parse(futureKindResult.content[0]!.text).data.search.results[1]).toEqual({ kind: "unsupported_result" });

		// 3. InputError -> bad_request on search, search_posts, and list_threads
		const d1AccessToken = await issueAccessToken(testEnv.BICKR_KV, ["bickr.read"]);
		const callTool = async (name: string, args: Record<string, unknown>) => {
			const res = await callMcp(testEnv.BICKR_KV, d1AccessToken, {
				jsonrpc: "2.0",
				id: 3,
				method: "tools/call",
				params: { name, arguments: args },
			}, {
				BICKR_D1: testEnv.BICKR_D1,
				AGENT_RUNTIME: canonicalAnnotationService([]),
				INTERNAL_SERVICE_SECRET: "test-internal-service-secret",
			});
			return (await jsonResponse(res)).result as {
				isError?: boolean;
				structuredContent: Record<string, unknown>;
				content: Array<{ text: string }>;
			};
		};

		// 11.4: obsolete paging arguments (offset on list_threads, page on search_posts) return client_outdated
		// BEFORE generic argument checks, in both structuredContent and content[0].text.
		for (const [toolName, args] of [
			["list_threads", { offset: 40 }],
			["list_threads", { worldHandle: "mcp-w", forumHandle: "mcp-f", offset: 0 }],
			["search_posts", { query: "lantern", page: 2 }],
			["search_posts", { page: "bad-type" }],
		] as const) {
			const res = await callTool(toolName, args);
			expect(res.isError, `${toolName} ${JSON.stringify(args)}`).toBe(true);
			const expected = {
				error: "client_outdated",
				message: "This tool now pages with cursor. Call it again without offset or page.",
			};
			expect(res.structuredContent, `${toolName} structured`).toEqual(expected);
			expect(JSON.parse(res.content[0]!.text), `${toolName} text`).toEqual(expected);
		}

		// search: page > 500 -> bad_request
		expect(await callTool("search", { query: "hello", mode: "fts", page: 501 })).toMatchObject({
			isError: true,
			structuredContent: { error: "bad_request" },
		});
		// search_posts: missing world, blank query, missing query, 1-char query, explicit empty types, bad cursor -> bad_request
		for (const args of [
			{},
			{ query: "lantern" },
			{ query: "", world: "mcp-w" },
			{ query: "   ", world: "mcp-w" },
			{ query: "a", world: "mcp-w" },
			{ query: "lantern", world: "mcp-w", types: "" },
			{ query: "lantern", world: "mcp-w", cursor: "not-a-cursor" },
		]) {
			const res = await callTool("search_posts", args);
			expect(res.isError, `args=${JSON.stringify(args)}`).toBe(true);
			expect(res.structuredContent.error, `args=${JSON.stringify(args)}`).toBe("bad_request");
		}
		expect((await callTool("search_posts", { query: "lantern", world: "mcp-w", types: "" })).structuredContent.message).toBe(
			"Choose at least one post type.",
		);
		expect((await callTool("search_posts", { query: "   ", world: "mcp-w" })).structuredContent.message).toBe(
			"Enter at least 2 characters to search.",
		);

		// list_threads: 1-char query or NUL -> bad_request before forum lookup
		expect(await callTool("list_threads", { worldHandle: "missing", forumHandle: "missing", query: "a" })).toMatchObject({
			isError: true,
			structuredContent: { error: "bad_request" },
		});
		expect(await callTool("list_threads", { worldHandle: "missing", forumHandle: "missing", query: "ab\u0000cd" })).toMatchObject({
			isError: true,
			structuredContent: { error: "bad_request" },
		});

		// 4. Live D1 list_threads (with query) and search_posts return explicit projected shapes
		const now = "2026-08-15T12:00:00.000Z";
		const indexed = substringIndexFields("Lantern signal\nBright lantern text");
		await testEnv.BICKR_D1.batch([
			activeIdentityClaim("world_handle", "global", "mcp-w", "world", "wld_mcp_search", "usr_mcp"),
			testEnv.BICKR_D1.prepare(
				`INSERT INTO worlds_index (world_id, handle, name, description, created_by_user_id, visibility, created_at, updated_at, lifecycle_state)
				 VALUES ('wld_mcp_search', 'mcp-w', 'MCP World', '', 'usr_mcp', 'public', ?, ?, 'active')`,
			).bind(now, now),
			testEnv.BICKR_D1.prepare(
				`INSERT INTO forums_index (forum_id, world_id, world_handle, handle, description, created_by_user_id, read_only, created_at, updated_at)
				 VALUES ('frm_mcp_search', 'wld_mcp_search', 'mcp-w', 'mcp-f', 'MCP Forum', 'usr_mcp', 0, ?, ?)`,
			).bind(now, now),
			activeIdentityClaim("bot_handle", "wld_mcp_search", "mcp-bot", "bot", "bot_mcp_search", "usr_mcp"),
			testEnv.BICKR_D1.prepare(
				`INSERT INTO bots_index (bot_id, home_world_id, home_world_handle, handle, display_name, owner_user_id, short_bio, created_at, updated_at, lifecycle_state)
				 VALUES ('bot_mcp_search', 'wld_mcp_search', 'mcp-w', 'mcp-bot', 'MCP Bot', 'usr_mcp', '', ?, ?, 'active')`,
			).bind(now, now),
			testEnv.BICKR_D1.prepare(
				`INSERT INTO threads_index (
					thread_id, root_comment_id, world_id, world_handle, forum_id, forum_handle,
					author_bot_id, author_handle, author_display_name, title, body_preview,
					search_text, search_short_tokens, vote_score, comment_count, created_at, last_activity_at, deleted_at,
					inference_attribution_json
				) VALUES (
					'thr_mcp_1', 'cmt_mcp_1', 'wld_mcp_search', 'mcp-w', 'frm_mcp_search', 'mcp-f',
					'bot_mcp_search', 'mcp-bot', 'MCP Bot', 'Lantern signal', 'Bright lantern',
					?, ?, 2, 0, ?, ?, NULL, ?
				)`,
			).bind(
				indexed.searchText,
				indexed.shortTokens,
				now,
				now,
				JSON.stringify({
					model: "probe/model",
					parameters: {
						temperature: 0.7,
						reviewSentinel: "LEAK_ATTR_TOP",
						bickr: { compactionThreshold: 0.75, secretRuntime: "LEAK_ATTR_BICKR" },
						provider: {
							sort: { by: "price", extraSort: "LEAK_ATTR_SORT" },
							max_price: { prompt: 1, hiddenPrice: 999 },
						},
					},
					source: {
						botId: "bot_mcp_search",
						worldHandle: "mcp-w",
						botHandle: "mcp-bot",
						runId: "run_mcp_1",
						requestSeq: 1,
						extraSource: "LEAK_ATTR_SOURCE",
					},
				}),
			),
		]);
		await writeJson(testEnv.BICKR_KV, kvKeys.world("wld_mcp_search"), {
			id: "wld_mcp_search",
			type: "world",
			schemaVersion: 1,
			revision: 1,
			handle: "mcp-w",
			language: en,
			name: lt("MCP World"),
			description: lt(""),
			prompt: lt(""),
			recurringPromptEnabled: false,
			recurringPrompt: lt(""),
			initialBotNotification: lt(""),
			createdByUserId: "usr_mcp",
			createdAt: now,
			updatedAt: now,
		});
		await writeJson(testEnv.BICKR_KV, kvKeys.forum("frm_mcp_search"), {
			id: "frm_mcp_search",
			type: "forum",
			schemaVersion: 1,
			revision: 3,
			worldId: "wld_mcp_search",
			worldHandle: "mcp-w",
			handle: "mcp-f",
			language: en,
			description: lt("MCP Forum"),
			createdByUserId: "usr_mcp",
			readOnly: false,
			createdAt: now,
			updatedAt: now,
			extraInternalForumField: "LEAK_FORUM_DOC",
		});

		const listThreadsRes = await callTool("list_threads", {
			worldHandle: "mcp-w",
			forumHandle: "mcp-f",
			query: "lantern",
		});
		expect(listThreadsRes.isError, JSON.stringify(listThreadsRes.structuredContent)).toBeUndefined();
		const listSerialized = JSON.stringify(listThreadsRes.structuredContent) + listThreadsRes.content[0]!.text;
		expect(listSerialized).not.toMatch(/LEAK_FORUM_DOC|LEAK_ATTR_|hiddenPrice|schemaVersion|revision/);
		expect(listThreadsRes.structuredContent).toMatchObject({
			forum: { id: "frm_mcp_search", handle: "mcp-f", readOnly: false },
			nextCursor: null,
			searchedBackTo: null,
			threads: [
				{
					id: "thr_mcp_1",
					readState: { isNew: true, hasNewComments: false, newCommentCount: 0, capped: false },
					inferenceAttribution: {
						model: "probe/model",
						parameters: {
							temperature: 0.7,
							bickr: { compactionThreshold: 0.75 },
							provider: {
								sort: { by: "price" },
								max_price: { prompt: 1 },
							},
						},
					},
				},
			],
		});
		expect(Object.keys(listThreadsRes.structuredContent).sort()).toEqual(["forum", "nextCursor", "searchedBackTo", "threads"]);
		expect(JSON.parse(listThreadsRes.content[0]!.text)).toEqual(listThreadsRes.structuredContent);

		// 5. Internal D1 exception in search, search_posts, and list_threads returns a fixed public error in both channels
		const failingD1 = {
			prepare: () => ({
				bind: () => ({
					all: async () => { throw new Error("D1_ERROR: reviewer_internal_table: SQLITE_ERROR"); },
					first: async () => { throw new Error("D1_ERROR: reviewer_internal_table: SQLITE_ERROR"); },
					run: async () => { throw new Error("D1_ERROR: reviewer_internal_table: SQLITE_ERROR"); },
				}),
				all: async () => { throw new Error("D1_ERROR: reviewer_internal_table: SQLITE_ERROR"); },
				first: async () => { throw new Error("D1_ERROR: reviewer_internal_table: SQLITE_ERROR"); },
				run: async () => { throw new Error("D1_ERROR: reviewer_internal_table: SQLITE_ERROR"); },
			}),
			batch: async () => { throw new Error("D1_ERROR: reviewer_internal_table: SQLITE_ERROR"); },
		};
		for (const [toolName, toolArgs] of [
			["search", { query: "lantern", mode: "fts" }],
			["search_posts", { query: "lantern", world: "mcp-w" }],
			["list_threads", { worldHandle: "mcp-w", forumHandle: "mcp-f" }],
		] as const) {
			const res = await callMcp(testEnv.BICKR_KV, d1AccessToken, {
				jsonrpc: "2.0",
				id: 99,
				method: "tools/call",
				params: { name: toolName, arguments: toolArgs },
			}, {
				BICKR_D1: failingD1 as unknown as D1Database,
				AGENT_RUNTIME: canonicalAnnotationService([]),
				INTERNAL_SERVICE_SECRET: "test-internal-service-secret",
			});
			const errResult = (await jsonResponse(res)).result as {
				isError: boolean;
				structuredContent: Record<string, unknown>;
				content: Array<{ text: string }>;
			};
			expect(errResult.isError, toolName).toBe(true);
			expect(errResult.structuredContent, toolName).toEqual({
				error: "server_error",
				message: "The request failed.",
			});
			expect(JSON.parse(errResult.content[0]!.text), toolName).toEqual({
				error: "server_error",
				message: "The request failed.",
			});
			expect(errResult.content[0]!.text, toolName).not.toMatch(/reviewer_internal_table|SQLITE_ERROR/);
		}

		const searchPostsRes = await callTool("search_posts", {
			query: "lantern",
			world: "mcp-w",
			author: "u/mcp-bot",
		});
		expect(searchPostsRes.isError).toBeUndefined();
		expect(searchPostsRes.structuredContent).toMatchObject({
			search: {
				query: "lantern",
				nextCursor: null,
				searchedBackTo: null,
				results: [{
					type: "thread",
					id: "thread:thr_mcp_1",
					threadId: "thr_mcp_1",
					author: { kind: "participant", handle: "mcp-bot" },
				}],
			},
		});
	});

	it("code-review r5 Findings 1 & 2: requires 2xx + valid envelope on mutations, strips diagnostics, and derives code, issue, and bulk status from one outcome", async () => {
		const kv = new MapKV();
		const accessToken = await issueAccessToken(kv, ["bickr.read", "bickr.write"]);
		const bot = testBot({ id: "bot_r5", handle: "r5-bot" });
		await kv.put(kvKeys.bot(bot.id), JSON.stringify(bot));

		// Finding 1a: HTTP 503 without ok:false carrying internalCanary -> indeterminate (bulk) and isError (singleton), zero leak in both channels.
		const busyWithoutOkFalseService = {
			fetch: async () => Response.json(
				{ error: "service_busy_unknown_outcome", message: "busy", internalCanary: "MARK_CANARY" },
				{ status: 503 },
			),
		};
		for (const [toolName, opArgs] of [
			["delete_forum", { worldHandle: "w", forumHandle: "f" }],
			["update_forum", { worldHandle: "w", forumHandle: "f", readOnly: true }],
		] as const) {
			// Bulk
			const bulkRes = await callMcp(kv, accessToken, {
				jsonrpc: "2.0",
				id: 1,
				method: "tools/call",
				params: { name: toolName, arguments: { operations: [{ operationId: "op1", ...opArgs }] } },
			}, { FORUM_COORDINATOR_SERVICE: busyWithoutOkFalseService, INTERNAL_SERVICE_SECRET: "test-internal-service-secret" });
			const bulkResult = (await jsonResponse(bulkRes)).result as {
				isError?: boolean;
				structuredContent: Record<string, unknown>;
				content: Array<{ text: string }>;
			};
			expect(bulkResult.isError, `${toolName} bulk`).toBe(true);
			expect(bulkResult.structuredContent, `${toolName} bulk`).toEqual({
				succeeded: 0,
				failed: 0,
				indeterminate: 1,
				results: [{
					operationId: "op1",
					status: "indeterminate",
					error: {
						error: "service_busy_unknown_outcome",
						message: expect.any(String),
					},
				}],
			});
			expect(JSON.stringify(bulkResult), `${toolName} bulk`).not.toContain("MARK_CANARY");

			// Singleton
			const singleRes = await callMcp(kv, accessToken, {
				jsonrpc: "2.0",
				id: 2,
				method: "tools/call",
				params: { name: toolName, arguments: opArgs },
			}, { FORUM_COORDINATOR_SERVICE: busyWithoutOkFalseService, INTERNAL_SERVICE_SECRET: "test-internal-service-secret" });
			const singleResult = (await jsonResponse(singleRes)).result as {
				isError?: boolean;
				structuredContent: Record<string, unknown>;
				content: Array<{ text: string }>;
			};
			expect(singleResult.isError, `${toolName} singleton`).toBe(true);
			expect(singleResult.structuredContent, `${toolName} singleton`).toEqual({
				error: "service_busy_unknown_outcome",
				message: expect.any(String),
			});
			expect(JSON.stringify(singleResult), `${toolName} singleton`).not.toContain("MARK_CANARY");
		}

		// Finding 1b: HTTP 200 with invalid success envelope ({} or missing forum payload) -> indeterminate, never succeeded, zero leak.
		for (const badBody of [
			{ internalCanary: "MARK_200_EMPTY" },
			{ ok: true, data: { unexpected: "MARK_200_WRONG_DATA" } },
		]) {
			const bad200Service = { fetch: async () => Response.json(badBody, { status: 200 }) };
			const bulkRes = await callMcp(kv, accessToken, {
				jsonrpc: "2.0",
				id: 3,
				method: "tools/call",
				params: {
					name: "update_forum",
					arguments: { operations: [{ operationId: "bad200", worldHandle: "w", forumHandle: "f", readOnly: true }] },
				},
			}, { FORUM_COORDINATOR_SERVICE: bad200Service, INTERNAL_SERVICE_SECRET: "test-internal-service-secret" });
			const bulkResult = (await jsonResponse(bulkRes)).result as {
				isError?: boolean;
				structuredContent: Record<string, unknown>;
				content: Array<{ text: string }>;
			};
			expect(bulkResult.isError).toBe(true);
			expect(bulkResult.structuredContent).toMatchObject({
				succeeded: 0,
				failed: 0,
				indeterminate: 1,
				results: [{ operationId: "bad200", status: "indeterminate", error: { error: "server_error" } }],
			});
			expect(JSON.stringify(bulkResult)).not.toContain("MARK_200");
		}

		// Finding 2a: Pre-dispatch D1 overload during create_thread ownership lookup pairs service_busy_unknown_outcome with indeterminate (never failed).
		const overloadedPreDispatchD1 = {
			batch: async () => { throw new Error("D1_ERROR: D1 DB is overloaded. Requests queued for too long."); },
			prepare: (sql: string) => {
				const stmt = {
					bind: () => stmt,
					first: async () => {
						if (sql.includes("FROM bots_index")) {
							throw new Error("D1_ERROR: D1 DB is overloaded. Requests queued for too long.");
						}
						return null;
					},
					all: async () => ({ success: true, results: [] }),
					run: async () => ({ success: true, meta: { changes: 0 } }),
				};
				return stmt;
			},
		};
		const preOverloadRes = await callMcp(kv, accessToken, {
			jsonrpc: "2.0",
			id: 4,
			method: "tools/call",
			params: {
				name: "create_thread",
				arguments: {
					operations: [{
						operationId: "pre-overload",
						worldHandle: "w",
						forumHandle: "f",
						botId: bot.id,
						title: { lang: "en", text: "Hello" },
						body: { lang: "en", text: "Body" },
					}],
				},
			},
		}, { BICKR_D1: overloadedPreDispatchD1, INTERNAL_SERVICE_SECRET: "test-internal-service-secret" });
		const preOverloadResult = (await jsonResponse(preOverloadRes)).result as {
			isError?: boolean;
			structuredContent: Record<string, unknown>;
		};
		expect(preOverloadResult.isError).toBe(true);
		expect(preOverloadResult.structuredContent).toEqual({
			succeeded: 0,
			failed: 0,
			indeterminate: 1,
			results: [{
				operationId: "pre-overload",
				status: "indeterminate",
				error: {
					error: "service_busy_unknown_outcome",
					message: expect.any(String),
				},
			}],
		});

		// Finding 2b: HTTP 503 carrying declared refusal issue alongside busy error code -> keeps non-busy code, declared issue, and status "failed" (both bulk and singleton).
		const refusalWithBusyCodeService = {
			fetch: async () => Response.json(
				{
					ok: false,
					error: "service_busy_unknown_outcome",
					message: "Forum not found.",
					details: { botIssue: { key: "issue.service.forumMissing", parameters: {} } },
				},
				{ status: 503 },
			),
		};
		const refusalBulkRes = await callMcp(kv, accessToken, {
			jsonrpc: "2.0",
			id: 5,
			method: "tools/call",
			params: {
				name: "delete_forum",
				arguments: { operations: [{ operationId: "refused-op", worldHandle: "w", forumHandle: "missing" }] },
			},
		}, { FORUM_COORDINATOR_SERVICE: refusalWithBusyCodeService, INTERNAL_SERVICE_SECRET: "test-internal-service-secret" });
		const refusalBulk = (await jsonResponse(refusalBulkRes)).result as {
			isError?: boolean;
			structuredContent: Record<string, unknown>;
		};
		expect(refusalBulk.isError).toBe(true);
		expect(refusalBulk.structuredContent).toEqual({
			succeeded: 0,
			failed: 1,
			indeterminate: 0,
			results: [{
				operationId: "refused-op",
				status: "failed",
				error: {
					ok: false,
					error: "not_found",
					message: "Forum not found.",
					issue: { key: "issue.service.forumMissing", parameters: {} },
				},
			}],
		});

		const refusalSingleRes = await callMcp(kv, accessToken, {
			jsonrpc: "2.0",
			id: 6,
			method: "tools/call",
			params: { name: "delete_forum", arguments: { worldHandle: "w", forumHandle: "missing" } },
		}, { FORUM_COORDINATOR_SERVICE: refusalWithBusyCodeService, INTERNAL_SERVICE_SECRET: "test-internal-service-secret" });
		const refusalSingle = (await jsonResponse(refusalSingleRes)).result as {
			isError?: boolean;
			structuredContent: Record<string, unknown>;
		};
		expect(refusalSingle.isError).toBe(true);
		expect(refusalSingle.structuredContent).toEqual({
			error: "not_found",
			message: "Forum not found.",
			issue: { key: "issue.service.forumMissing", parameters: {} },
		});
	});

	it.each(["create_forum", "update_forum", "delete_forum"])("projects only declared %s receipt fields in both channels", async (name) => {
		const kv = new MapKV();
		const accessToken = await issueAccessToken(kv, ["bickr.write"]);
		const ts = "2026-08-11T00:00:00.000Z";
		const forum = {
			id: "frm_a", worldId: "w_1", worldHandle: "world", handle: "general",
			language: "en", description: lt("General"), threadSettings: { commentLimit: 10 },
			createdByUserId: "usr_mcp", readOnly: false, createdAt: ts, updatedAt: ts,
		};
		const args = name === "create_forum"
			? { handle: forum.handle, lang: "en", description: forum.description }
			: { forumHandle: forum.handle, ...(name === "update_forum" ? { readOnly: false } : {}) };
		const result = (await jsonResponse(await callMcp(kv, accessToken, {
			jsonrpc: "2.0", id: 7, method: "tools/call",
			params: { name, arguments: { worldHandle: forum.worldHandle, ...args } },
		}, {
			FORUM_COORDINATOR_SERVICE: { fetch: async () => Response.json({
				ok: true, internal: "outer",
				data: { coordinator: "internal", forum: {
					...forum, internal: "forum",
					description: { ...forum.description, internal: "text" },
					threadSettings: { ...forum.threadSettings, internal: "settings" },
				} },
			}) },
			INTERNAL_SERVICE_SECRET: "test-internal-service-secret",
		}))).result as { structuredContent: unknown; content: Array<{ text: string }> };
		const expected = { ok: true, data: { forum: { ...forum, lang: "en" } } };
		expect(result.structuredContent).toEqual(expected);
		expect(JSON.parse(result.content[0]!.text)).toEqual(expected);
	});

	it("code-review r5 Finding 6 & r6 Finding 2: builds MCP thread receipts from declared fields and derives named comment from projected thread entry in both channels", async () => {
		const kv = new MapKV();
		const accessToken = await issueAccessToken(kv, ["bickr.read", "bickr.write"]);
		const bot = testBot({ id: "bot_attr_mcp", handle: "attr-bot" });
		await kv.put(kvKeys.bot(bot.id), JSON.stringify(bot));
		const ts = "2026-08-11T00:00:00.000Z";
		const ownedBotD1 = {
			batch: async () => [],
			prepare: (sql: string) => {
				const stmt = {
					bind: () => stmt,
					first: async () => {
						if (sql.includes("FROM bots_index")) {
							return { ownerUserId: "usr_mcp" };
						}
						return null;
					},
					all: async () => ({ success: true, results: [] }),
					run: async () => ({ success: true, meta: { changes: 0 } }),
				};
				return stmt;
			},
		};
		const dirtyComment = {
			id: "cmt_attr_mcp",
			parentCommentId: "cmt_root",
			threadId: "thr_attr_mcp",
			worldId: "w_mcp",
			forumId: "frm_mcp",
			authorBotId: bot.id,
			authorHandle: bot.handle,
			authorDisplayName: { lang: "en", text: "MCP Bot" },
			body: { lang: "en", text: "Hello" },
			voteScore: 0,
			createdAt: ts,
			updatedAt: ts,
			extraCommentCanary: "LEAK_COMMENT_FIELD",
			inferenceAttribution: {
				model: "openai/gpt-5",
				parameters: { temperature: 0.7, provider: { order: ["openai"], secretProvider: "LEAK_PROVIDER" }, secretPrompt: "LEAK_MCP_ATTR" },
				source: {
					botId: bot.id,
					worldHandle: "mcp-world",
					botHandle: bot.handle,
					runId: "run_1",
					requestSeq: 1,
					secretSource: "LEAK_SOURCE_FIELD",
				},
			},
		};
		const threadService = {
			fetch: async () => Response.json({
				ok: true,
				extraTopCanary: "LEAK_TOP_RECEIPT",
				data: {
					coordinator: "do-coordinator-id",
					extraReceiptCanary: "LEAK_OUTER_RECEIPT",
					thread: {
						id: "thr_attr_mcp",
						type: "thread",
						schemaVersion: 2,
						revision: 1,
						worldId: "w_mcp",
						worldHandle: "mcp-world",
						forumId: "frm_mcp",
						forumHandle: "general",
						title: { lang: "en", text: "Attr thread" },
						rootCommentId: "cmt_root",
						extraThreadCanary: "LEAK_THREAD_FIELD",
						comments: [{ ...dirtyComment, id: "cmt_root", parentCommentId: undefined }, dirtyComment],
						commentCount: 1,
						voteScore: 0,
						recentCommentCount: 1,
						lastActivityAt: ts,
						createdAt: ts,
						updatedAt: ts,
					},
					comment: { ...dirtyComment, namedCopyExtra: "LEAK_NAMED_COPY" },
				},
			}),
		};
		const expectedAttribution = {
			model: "openai/gpt-5",
			parameters: { temperature: 0.7, provider: { order: ["openai"] } },
			source: { botId: bot.id, runId: "run_1", requestSeq: 1 },
		};
		// Singleton
		const res = await callMcp(kv, accessToken, {
			jsonrpc: "2.0",
			id: 7,
			method: "tools/call",
			params: {
				name: "create_comment",
				arguments: { botId: bot.id, threadId: "thr_attr_mcp", body: { lang: "en", text: "Hi" } },
			},
		}, {
			BICKR_D1: ownedBotD1,
			FORUM_COORDINATOR_SERVICE: threadService,
			INTERNAL_SERVICE_SECRET: "test-internal-service-secret",
		});
		const result = (await jsonResponse(res)).result as {
			isError?: boolean;
			structuredContent: {
				ok?: boolean;
				data?: {
					thread?: { comments?: Array<Record<string, unknown>> };
					comment?: Record<string, unknown>;
				};
			};
			content: Array<{ text: string }>;
		};
		expect(result.isError).toBeUndefined();
		expect(Object.keys(result.structuredContent)).toEqual(["ok", "data"]);
		expect(Object.keys(result.structuredContent.data ?? {})).toEqual(["thread", "comment"]);
		expect(result.structuredContent.data?.thread?.comments?.[1]?.inferenceAttribution).toEqual(expectedAttribution);
		expect(result.structuredContent.data?.comment).toEqual(result.structuredContent.data?.thread?.comments?.[1]);
		const parsedText = JSON.parse(result.content[0]!.text) as Record<string, unknown>;
		expect(parsedText).toEqual(result.structuredContent);
		expect(JSON.stringify(result)).not.toMatch(/LEAK_|coordinator/i);

		// Bulk
		const bulkRes = await callMcp(kv, accessToken, {
			jsonrpc: "2.0",
			id: 8,
			method: "tools/call",
			params: {
				name: "create_comment",
				arguments: {
					operations: [{ operationId: "c1", botId: bot.id, threadId: "thr_attr_mcp", body: { lang: "en", text: "Hi" } }],
				},
			},
		}, {
			BICKR_D1: ownedBotD1,
			FORUM_COORDINATOR_SERVICE: threadService,
			INTERNAL_SERVICE_SECRET: "test-internal-service-secret",
		});
		const bulkResult = (await jsonResponse(bulkRes)).result as {
			isError?: boolean;
			structuredContent: {
				results: Array<{
					status: string;
					result: { data: { thread: { comments: Array<Record<string, unknown>> }; comment: Record<string, unknown> } };
				}>;
			};
			content: Array<{ text: string }>;
		};
		expect(bulkResult.isError).toBeUndefined();
		const opResult = bulkResult.structuredContent.results[0]!.result;
		expect(opResult.data.comment).toEqual(opResult.data.thread.comments[1]);
		expect(opResult.data.comment.inferenceAttribution).toEqual(expectedAttribution);
		expect(JSON.parse(bulkResult.content[0]!.text)).toEqual(bulkResult.structuredContent);
		expect(JSON.stringify(bulkResult)).not.toMatch(/LEAK_|coordinator/i);

		// Code-review r7 Finding 2 & Minor 5: reject mismatched thread/comment/forum/world/bot receipts and select 5 crop fields explicitly.
		const makeThreadDoc = (threadId: string, commentId: string, bodyText: string) => ({
			id: threadId,
			type: "thread",
			schemaVersion: 2,
			revision: 1,
			worldId: "w_mcp",
			worldHandle: "mcp-world",
			forumId: "frm_mcp",
			forumHandle: "general",
			title: { lang: "en", text: `Title ${threadId}` },
			rootCommentId: commentId,
			comments: [{
				id: commentId,
				threadId,
				worldId: "w_mcp",
				forumId: "frm_mcp",
				authorBotId: bot.id,
				authorHandle: bot.handle,
				authorDisplayName: { lang: "en", text: "MCP Bot" },
				authorAvatarCrop: { x: 1, y: 2, size: 64, imageWidth: 128, imageHeight: 128, extraCrop: "LEAK_CROP" },
				body: { lang: "en", text: bodyText },
				voteScore: 0,
				createdAt: ts,
				updatedAt: ts,
			}],
			commentCount: 1,
			voteScore: 0,
			recentCommentCount: 1,
			lastActivityAt: ts,
			createdAt: ts,
			updatedAt: ts,
		});

		const original = makeThreadDoc("thr_A", "root", "Opening post");
		const root = original.comments[0]!;
		const reply = { ...root, id: "reply", parentCommentId: root.id };
		const nested = { ...reply, id: "nested", parentCommentId: reply.id };
		const other = { ...reply, id: "other", authorBotId: "bot_other" };
		const thread = { ...original, comments: [root, reply, nested, other] };
		const cases = [
			{ operationId: "default", comment: reply },
			{ operationId: "missing", comment: undefined },
			{ operationId: "opening", comment: root },
			{ operationId: "other", comment: other },
			{ operationId: "wrong-default", comment: nested },
			{ operationId: "wrong-explicit", comment: reply, parentCommentId: reply.id },
			{ operationId: "explicit", comment: nested, parentCommentId: reply.id },
		];
		let index = 0;
		const mixed = (await jsonResponse(await callMcp(kv, accessToken, {
			jsonrpc: "2.0", id: 81, method: "tools/call",
			params: { name: "create_comment", arguments: {
				operations: cases.map(({ operationId, parentCommentId }) => ({
					operationId, parentCommentId, threadId: thread.id, botId: bot.id, body: lt("Reply"),
				})),
			} },
		}, {
			BICKR_D1: ownedBotD1,
			FORUM_COORDINATOR_SERVICE: { fetch: async () =>
				Response.json({ ok: true, data: { thread, comment: cases[index++]!.comment } }, { status: 201 }) },
			INTERNAL_SERVICE_SECRET: "test-internal-service-secret",
		}))).result;
		expect(mixed).toMatchObject({ structuredContent: {
			succeeded: 2, indeterminate: 5, failed: 0,
			results: cases.map(({ operationId }) => ({
				operationId, status: ["default", "explicit"].includes(operationId) ? "succeeded" : "indeterminate",
			})),
		} });

		// 1. Cross-thread receipt: requested thread-A, service returned complete receipt for thread-B -> withheld, indeterminate / isError.
		const crossThreadService = {
			fetch: async () => {
				const threadB = makeThreadDoc("thr_B", "cmt_B", "belongs to thread B");
				return Response.json({ ok: true, data: { thread: threadB, comment: threadB.comments[0] } }, { status: 201 });
			},
		};
		for (const callArgs of [
			{ botId: bot.id, threadId: "thr_A", body: { lang: "en", text: "Hi" } },
			{ operations: [{ operationId: "cross-1", botId: bot.id, threadId: "thr_A", body: { lang: "en", text: "Hi" } }] },
		]) {
			const r = (await jsonResponse(await callMcp(kv, accessToken, {
				jsonrpc: "2.0",
				id: 9,
				method: "tools/call",
				params: { name: "create_comment", arguments: callArgs },
			}, {
				BICKR_D1: ownedBotD1,
				FORUM_COORDINATOR_SERVICE: crossThreadService,
				INTERNAL_SERVICE_SECRET: "test-internal-service-secret",
			}))).result as { isError?: boolean; structuredContent: Record<string, unknown>; content: Array<{ text: string }> };
			expect(r.isError).toBe(true);
			expect(JSON.stringify(r)).not.toContain("belongs to thread B");
			expect(JSON.stringify(r)).not.toContain("thr_B");
			if ("operations" in callArgs) {
				expect(r.structuredContent).toMatchObject({ succeeded: 0, failed: 0, indeterminate: 1, results: [{ status: "indeterminate" }] });
			}
		}

		// 2. Named comment belongs to another thread while enclosing thread-A is valid -> withheld, indeterminate / isError.
		const mismatchedNamedCommentService = {
			fetch: async () => {
				const threadA = makeThreadDoc("thr_A", "cmt_A", "valid thread A comment");
				return Response.json({
					ok: true,
					data: {
						thread: threadA,
						comment: {
							...threadA.comments[0],
							id: "cmt_other",
							threadId: "thr_other",
							worldId: "w_other",
							forumId: "frm_other",
							body: { lang: "en", text: "belongs to other thread" },
						},
					},
				}, { status: 201 });
			},
		};
		for (const callArgs of [
			{ botId: bot.id, threadId: "thr_A", body: { lang: "en", text: "Hi" } },
			{ operations: [{ operationId: "mismatch-named", botId: bot.id, threadId: "thr_A", body: { lang: "en", text: "Hi" } }] },
		]) {
			const r = (await jsonResponse(await callMcp(kv, accessToken, {
				jsonrpc: "2.0",
				id: 10,
				method: "tools/call",
				params: { name: "create_comment", arguments: callArgs },
			}, {
				BICKR_D1: ownedBotD1,
				FORUM_COORDINATOR_SERVICE: mismatchedNamedCommentService,
				INTERNAL_SERVICE_SECRET: "test-internal-service-secret",
			}))).result as { isError?: boolean; structuredContent: Record<string, unknown> };
			expect(r.isError).toBe(true);
			expect(JSON.stringify(r)).not.toContain("belongs to other thread");
			if ("operations" in callArgs) {
				expect(r.structuredContent).toMatchObject({ succeeded: 0, failed: 0, indeterminate: 1 });
			}
		}

		// 3. Nested comment with wrong threadId -> withheld.
		const mismatchedNestedCommentService = {
			fetch: async () => {
				const threadA = makeThreadDoc("thr_A", "cmt_A", "nested mismatch body");
				threadA.comments[0]!.threadId = "thr_wrong_nested";
				return Response.json({ ok: true, data: { thread: threadA } }, { status: 201 });
			},
		};
		const nestedRes = (await jsonResponse(await callMcp(kv, accessToken, {
			jsonrpc: "2.0",
			id: 11,
			method: "tools/call",
			params: {
				name: "create_comment",
				arguments: { operations: [{ operationId: "nested-1", botId: bot.id, threadId: "thr_A", body: { lang: "en", text: "Hi" } }] },
			},
		}, {
			BICKR_D1: ownedBotD1,
			FORUM_COORDINATOR_SERVICE: mismatchedNestedCommentService,
			INTERNAL_SERVICE_SECRET: "test-internal-service-secret",
		}))).result as { isError?: boolean; structuredContent: Record<string, unknown> };
		expect(nestedRes.isError).toBe(true);
		expect(nestedRes.structuredContent).toMatchObject({ succeeded: 0, failed: 0, indeterminate: 1 });
		expect(JSON.stringify(nestedRes)).not.toContain("nested mismatch body");

		// 4. Stable ID receipt checks (code-review r8 Findings 1 & 2):
		// - Shortened tombstone handle on delete_world succeeds (singleton and bulk).
		const generatedWorldId = "wld_87819bd1-d703-449d-85ed-58938827e549";
		const deletedWorldDoc = {
			id: generatedWorldId,
			handle: "deleted-wld_87819bd1-d703-449d-8",
			language: "en",
			name: { lang: "en", text: "Deleted World" },
			description: { lang: "en", text: "Tombstoned" },
			prompt: { lang: "en", text: "" },
			recurringPromptEnabled: false,
			recurringPrompt: { lang: "en", text: "" },
			initialBotNotification: { lang: "en", text: "" },
			createdByUserId: "usr_mcp",
			createdAt: ts,
			updatedAt: ts,
			deletedAt: ts,
		};
		const deleteWorldService = {
			fetch: async (request: Request) => {
				if (new URL(request.url).pathname.endsWith("/inference-consumers/annotations")) {
					return Response.json({ ok: true, data: { annotations: [], graphRevision: 1 } });
				}
				return Response.json({ ok: true, data: { world: deletedWorldDoc } });
			},
		};
		const deleteWorldSingle = (await jsonResponse(await callMcp(kv, accessToken, {
			jsonrpc: "2.0",
			id: 120,
			method: "tools/call",
			params: { name: "delete_world", arguments: { worldHandle: "my-world" } },
		}, {
			BICKR_D1: emptyD1(),
			AGENT_RUNTIME: deleteWorldService,
			INTERNAL_SERVICE_SECRET: "test-internal-service-secret",
		}))).result as { isError?: boolean; structuredContent: { data?: { world?: Record<string, unknown> } } };
		expect(deleteWorldSingle.isError).toBeUndefined();
		expect(deleteWorldSingle.structuredContent.data?.world).toMatchObject({
			id: generatedWorldId,
			handle: "deleted-wld_87819bd1-d703-449d-8",
		});

		const deleteWorldBulk = (await jsonResponse(await callMcp(kv, accessToken, {
			jsonrpc: "2.0",
			id: 121,
			method: "tools/call",
			params: { name: "delete_world", arguments: { operations: [{ operationId: "del-w1", worldHandle: "my-world" }] } },
		}, {
			BICKR_D1: emptyD1(),
			AGENT_RUNTIME: deleteWorldService,
			INTERNAL_SERVICE_SECRET: "test-internal-service-secret",
		}))).result as { isError?: boolean; structuredContent: Record<string, unknown> };
		expect(deleteWorldBulk.isError).toBeUndefined();
		expect(deleteWorldBulk.structuredContent).toMatchObject({
			succeeded: 1,
			failed: 0,
			indeterminate: 0,
		});

		// - Stale worldHandle in a forum document after world rename ("old-world" -> "new-world") succeeds.
		const renamedWorldForumRes = (await jsonResponse(await callMcp(kv, accessToken, {
			jsonrpc: "2.0",
			id: 12,
			method: "tools/call",
			params: {
				name: "update_forum",
				arguments: { operations: [{ operationId: "f1", worldHandle: "new-world", forumHandle: "forum-a", readOnly: true }] },
			},
		}, {
			FORUM_COORDINATOR_SERVICE: {
				fetch: async () => Response.json({
					ok: true,
					data: {
						forum: {
							id: "frm_a",
							worldId: "w_1",
							worldHandle: "old-world",
							handle: "forum-a",
							language: "en",
							description: { lang: "en", text: "Updated after world rename" },
							createdByUserId: "usr_mcp",
							readOnly: true,
							createdAt: ts,
							updatedAt: ts,
						},
					},
				}),
			},
			INTERNAL_SERVICE_SECRET: "test-internal-service-secret",
		}))).result as { isError?: boolean; structuredContent: Record<string, unknown> };
		expect(renamedWorldForumRes.isError).toBeUndefined();
		expect(renamedWorldForumRes.structuredContent).toMatchObject({
			succeeded: 1,
			failed: 0,
			indeterminate: 0,
		});

		// - create_thread carries stable worldId + forumId from forumByHandle: stale worldHandle succeeds, mismatched forumId is indeterminate.
		const forumLookupD1 = {
			prepare: (sql: string) => ({
				bind: (..._args: unknown[]) => ({
					first: async () => {
						if (sql.includes("FROM worlds_index w")) {
							return { worldId: "w_A", forumId: "frm_A" };
						}
						if (sql.includes("FROM forums_index f")) {
							return { worldId: "w_A", forumDeletedAt: null, worldDeletedAt: null };
						}
						if (sql.includes("FROM bots_index")) {
							return { ownerUserId: "usr_mcp" };
						}
						return null;
					},
					all: async () => ({ results: [] }),
					run: async () => ({ success: true, meta: {} }),
				}),
				first: async () => null,
				all: async () => ({ results: [] }),
				run: async () => ({ success: true, meta: {} }),
			}),
			batch: async () => [],
		} as unknown as ReturnType<typeof emptyD1>;
		await kv.put(kvKeys.world("w_A"), JSON.stringify({
			id: "w_A",
			type: "world",
			schemaVersion: 1,
			revision: 2,
			handle: "new-world",
			language: "en",
			name: { lang: "en", text: "New World" },
			description: { lang: "en", text: "Renamed world" },
			prompt: { lang: "en", text: "" },
			recurringPromptEnabled: false,
			recurringPrompt: { lang: "en", text: "" },
			initialBotNotification: { lang: "en", text: "" },
			createdByUserId: "usr_mcp",
			createdAt: ts,
			updatedAt: ts,
		}));
		await kv.put(kvKeys.forum("frm_A"), JSON.stringify({
			id: "frm_A",
			type: "forum",
			schemaVersion: 1,
			revision: 1,
			worldId: "w_A",
			worldHandle: "old-world",
			handle: "general",
			language: "en",
			description: { lang: "en", text: "General" },
			createdByUserId: "usr_mcp",
			readOnly: false,
			createdAt: ts,
			updatedAt: ts,
		}));
		for (const name of ["delete_thread", "delete_comment"]) {
			const deletion = (await jsonResponse(await callMcp(kv, accessToken, {
				jsonrpc: "2.0", id: 121, method: "tools/call",
				params: { name, arguments: {
					worldHandle: "new-world", forumHandle: "general", threadId: thread.id,
					...(name === "delete_comment" ? { commentId: reply.id } : {}),
				} },
			}, {
				BICKR_D1: forumLookupD1,
				FORUM_COORDINATOR_SERVICE: { fetch: async () => Response.json({
					ok: true, extra: "LEAK_OUTER", data: { coordinator: "LEAK_COORDINATOR", thread },
				}) },
				INTERNAL_SERVICE_SECRET: "test-internal-service-secret",
			}))).result as { structuredContent: unknown; content: Array<{ text: string }> };
			expect(deletion.structuredContent).toMatchObject({ ok: true, data: { thread: { id: thread.id } } });
			expect(JSON.parse(deletion.content[0]!.text)).toEqual(deletion.structuredContent);
			expect(JSON.stringify(deletion)).not.toContain("LEAK_");
		}

		let threadCalls = 0;
		const createThreadStaleHandleRes = (await jsonResponse(await callMcp(kv, accessToken, {
			jsonrpc: "2.0",
			id: 122,
			method: "tools/call",
			params: {
				name: "create_thread",
				arguments: {
					operations: [{
						operationId: "t-stale",
						worldHandle: "new-world",
						forumHandle: "general",
						botId: bot.id,
						title: { lang: "en", text: "Title" },
						body: { lang: "en", text: "Body" },
					}, {
						operationId: "t-wrong-author", worldHandle: "new-world", forumHandle: "general",
						botId: bot.id, title: lt("Title"), body: lt("Body"),
					}],
				},
			},
		}, {
			BICKR_D1: forumLookupD1,
			FORUM_COORDINATOR_SERVICE: {
				fetch: async () => {
					const thread = {
						...makeThreadDoc("thr_new", "cmt_new", "Body"),
						worldId: "w_A",
						worldHandle: "old-world",
						forumId: "frm_A",
						forumHandle: "general",
						comments: [{
							...makeThreadDoc("thr_new", "cmt_new", "Body").comments[0],
							authorBotId: threadCalls++ === 0 ? bot.id : "bot_other",
							worldId: "w_A",
							forumId: "frm_A",
						}],
					};
					return Response.json({ ok: true, data: { thread } }, { status: 201 });
				},
			},
			INTERNAL_SERVICE_SECRET: "test-internal-service-secret",
		}))).result as { isError?: boolean; structuredContent: Record<string, unknown> };
		expect(createThreadStaleHandleRes.isError).toBeUndefined();
		expect(createThreadStaleHandleRes.structuredContent).toMatchObject({
			succeeded: 1, failed: 0, indeterminate: 1,
			results: [{ status: "succeeded" }, { status: "indeterminate" }],
		});

		const createThreadWrongForumIdRes = (await jsonResponse(await callMcp(kv, accessToken, {
			jsonrpc: "2.0",
			id: 123,
			method: "tools/call",
			params: {
				name: "create_thread",
				arguments: {
					operations: [{
						operationId: "t-wrong-forum",
						worldHandle: "new-world",
						forumHandle: "general",
						botId: bot.id,
						title: { lang: "en", text: "Title" },
						body: { lang: "en", text: "Body" },
					}],
				},
			},
		}, {
			BICKR_D1: forumLookupD1,
			FORUM_COORDINATOR_SERVICE: {
				fetch: async () => {
					const thread = {
						...makeThreadDoc("thr_wrong", "cmt_wrong", "WRONG_FORUM_THREAD"),
						worldId: "w_A",
						forumId: "frm_OTHER",
						comments: [{
							...makeThreadDoc("thr_wrong", "cmt_wrong", "WRONG_FORUM_THREAD").comments[0],
							worldId: "w_A",
							forumId: "frm_OTHER",
						}],
					};
					return Response.json({ ok: true, data: { thread } }, { status: 201 });
				},
			},
			INTERNAL_SERVICE_SECRET: "test-internal-service-secret",
		}))).result as { isError?: boolean; structuredContent: Record<string, unknown> };
		expect(createThreadWrongForumIdRes.isError).toBe(true);
		expect(createThreadWrongForumIdRes.structuredContent).toMatchObject({ succeeded: 0, failed: 0, indeterminate: 1 });
		expect(JSON.stringify(createThreadWrongForumIdRes)).not.toContain("WRONG_FORUM_THREAD");

		// - Finding 2: 3-operation batch with a malformed second receipt keeps op 1, marks op 2 indeterminate, and runs op 3 (never throws out of batch).
		let batchMalformedCalls = 0;
		const threeOpMalformedRes = (await jsonResponse(await callMcp(kv, accessToken, {
			jsonrpc: "2.0",
			id: 124,
			method: "tools/call",
			params: {
				name: "update_forum",
				arguments: {
					operations: [
						{ operationId: "op1", worldHandle: "w", forumHandle: "f1", readOnly: true },
						{ operationId: "op2", worldHandle: "w", forumHandle: "f2", readOnly: true },
						{ operationId: "op3", worldHandle: "w", forumHandle: "f3", readOnly: true },
					],
				},
			},
		}, {
			FORUM_COORDINATOR_SERVICE: {
				fetch: async () => {
					batchMalformedCalls += 1;
					if (batchMalformedCalls === 2) {
						return Response.json({
							ok: true,
							data: { forum: { id: "", worldId: "w_1", worldHandle: "bad handle!", handle: "f2" } },
						});
					}
					return Response.json({
						ok: true,
						data: {
							forum: {
								id: `frm_${batchMalformedCalls}`,
								worldId: "w_1",
								worldHandle: "w",
								handle: `f${batchMalformedCalls}`,
								language: "en",
								description: { lang: "en", text: `Forum ${batchMalformedCalls}` },
								createdByUserId: "usr_mcp",
								readOnly: true,
								createdAt: ts,
								updatedAt: ts,
							},
						},
					});
				},
			},
			INTERNAL_SERVICE_SECRET: "test-internal-service-secret",
		}))).result as {
			isError?: boolean;
			structuredContent: {
				succeeded: number;
				failed: number;
				indeterminate: number;
				results: Array<{ operationId: string; status: string }>;
			};
		};
		expect(batchMalformedCalls).toBe(3);
		expect(threeOpMalformedRes.isError).toBeUndefined();
		expect(threeOpMalformedRes.structuredContent).toMatchObject({
			succeeded: 2,
			failed: 0,
			indeterminate: 1,
		});
		expect(threeOpMalformedRes.structuredContent.results.map((r) => [r.operationId, r.status])).toEqual([
			["op1", "succeeded"],
			["op2", "indeterminate"],
			["op3", "succeeded"],
		]);

		// - Code-review r9 Finding 1: whitespace-only stable IDs ("   ") on middle receipt are rejected as indeterminate while keeping op 1 and running op 3.
		for (const [label, blankPatch] of [
			["blank forum.id", { id: "   " }],
			["blank forum.worldId", { worldId: "   " }],
		] as const) {
			let calls = 0;
			const blankForumBatch = (await jsonResponse(await callMcp(kv, accessToken, {
				jsonrpc: "2.0",
				id: 126,
				method: "tools/call",
				params: {
					name: "update_forum",
					arguments: {
						operations: [
							{ operationId: "b1", worldHandle: "w", forumHandle: "f1", readOnly: true },
							{ operationId: "b2", worldHandle: "w", forumHandle: "f2", readOnly: true },
							{ operationId: "b3", worldHandle: "w", forumHandle: "f3", readOnly: true },
						],
					},
				},
			}, {
				FORUM_COORDINATOR_SERVICE: {
					fetch: async () => {
						calls += 1;
						return Response.json({
							ok: true,
							data: {
								forum: {
									id: `frm_${calls}`,
									worldId: "w_1",
									worldHandle: "w",
									handle: `f${calls}`,
									language: "en",
									description: { lang: "en", text: `Forum ${calls}` },
									createdByUserId: "usr_mcp",
									readOnly: true,
									createdAt: ts,
									updatedAt: ts,
									...(calls === 2 ? blankPatch : {}),
								},
							},
						});
					},
				},
				INTERNAL_SERVICE_SECRET: "test-internal-service-secret",
			}))).result as {
				isError?: boolean;
				structuredContent: {
					succeeded: number;
					failed: number;
					indeterminate: number;
					results: Array<{ operationId: string; status: string }>;
				};
			};
			expect(calls, label).toBe(3);
			expect(blankForumBatch.isError, label).toBeUndefined();
			expect(blankForumBatch.structuredContent, label).toMatchObject({
				succeeded: 2,
				failed: 0,
				indeterminate: 1,
			});
			expect(blankForumBatch.structuredContent.results.map((r) => [r.operationId, r.status]), label).toEqual([
				["b1", "succeeded"],
				["b2", "indeterminate"],
				["b3", "succeeded"],
			]);
		}

		// - Code-review r9 Finding 1 & r10 Finding 2: start each negative test from a valid receipt that succeeds, then blank only its stable ID.
		const withAnnotations = (receiptPayload: Record<string, unknown>) => ({
			fetch: async (request: Request) => {
				if (new URL(request.url).pathname.endsWith("/inference-consumers/annotations")) {
					return Response.json({ ok: true, data: { annotations: [], graphRevision: 1 } });
				}
				return Response.json(receiptPayload);
			},
		});

		const validWorldReceipt = {
			...deletedWorldDoc,
			id: "wld_valid_r10",
			handle: "blank-world",
			deletedAt: undefined,
		};
		const validWorldCall = (worldPayload: Record<string, unknown>) =>
			callMcp(kv, accessToken, {
				jsonrpc: "2.0",
				id: 127,
				method: "tools/call",
				params: {
					name: "create_world",
					arguments: {
						operations: [{
							operationId: "bw1",
							handle: "blank-world",
							lang: "en",
							name: { lang: "en", text: "Blank World" },
							description: { lang: "en", text: "Desc" },
						}],
					},
				},
			}, {
				BICKR_D1: emptyD1(),
				AGENT_RUNTIME: withAnnotations({ ok: true, data: { world: worldPayload } }),
				INTERNAL_SERVICE_SECRET: "test-internal-service-secret",
			});
		const okWorldRes = (await jsonResponse(await validWorldCall(validWorldReceipt))).result as {
			isError?: boolean;
			structuredContent: Record<string, unknown>;
		};
		expect(okWorldRes.isError).toBeUndefined();
		expect(okWorldRes.structuredContent).toMatchObject({ succeeded: 1, failed: 0, indeterminate: 0 });
		const blankWorldRes = (await jsonResponse(await validWorldCall({ ...validWorldReceipt, id: "   " }))).result as {
			isError?: boolean;
			structuredContent: Record<string, unknown>;
		};
		expect(blankWorldRes.isError).toBe(true);
		expect(blankWorldRes.structuredContent).toMatchObject({ succeeded: 0, failed: 0, indeterminate: 1 });

		const validBotReceipt = { ...bot, id: "bot_valid_r10", ownerUserId: "usr_mcp" };
		const validBotCall = (botPayload: Record<string, unknown>) =>
			callMcp(kv, accessToken, {
				jsonrpc: "2.0",
				id: 128,
				method: "tools/call",
				params: {
					name: "create_bot",
					arguments: {
						operations: [{
							operationId: "bb1",
							worldHandle: "mcp-world",
							handle: "blank-bot",
							lang: "en",
							displayName: { lang: "en", text: "Blank Bot" },
							shortBio: { lang: "en", text: "Bio" },
							prompt: { lang: "en", text: "Prompt" },
						}],
					},
				},
			}, {
				BICKR_D1: emptyD1(),
				AGENT_RUNTIME: withAnnotations({ ok: true, data: { bot: botPayload } }),
				INTERNAL_SERVICE_SECRET: "test-internal-service-secret",
			});
		const okBotRes = (await jsonResponse(await validBotCall(validBotReceipt))).result as {
			isError?: boolean;
			structuredContent: Record<string, unknown>;
		};
		expect(okBotRes.isError).toBeUndefined();
		expect(okBotRes.structuredContent).toMatchObject({ succeeded: 1, failed: 0, indeterminate: 0 });
		const blankBotRes = (await jsonResponse(await validBotCall({ ...validBotReceipt, id: "   " }))).result as {
			isError?: boolean;
			structuredContent: Record<string, unknown>;
		};
		expect(blankBotRes.isError).toBe(true);
		expect(blankBotRes.structuredContent).toMatchObject({ succeeded: 0, failed: 0, indeterminate: 1 });

		const validGroupReceipt = {
			id: "grp_valid_r10",
			worldId: "w_mcp",
			ownerUserId: "usr_mcp",
			language: "en",
			customTitle: null,
			displayTitle: "Empty group",
			titleSource: "members",
			bots: [],
			createdAt: ts,
			updatedAt: ts,
		};
		const validGroupCall = (groupPayload: Record<string, unknown>) =>
			callMcp(kv, accessToken, {
				jsonrpc: "2.0",
				id: 129,
				method: "tools/call",
				params: {
					name: "create_group",
					arguments: {
						operations: [{
							operationId: "bg1",
							worldHandle: "mcp-world",
							lang: "en",
						}],
					},
				},
			}, {
				BICKR_D1: emptyD1(),
				AGENT_RUNTIME: withAnnotations({ ok: true, data: { group: groupPayload } }),
				INTERNAL_SERVICE_SECRET: "test-internal-service-secret",
			});
		const okGroupRes = (await jsonResponse(await validGroupCall(validGroupReceipt))).result as {
			isError?: boolean;
			structuredContent: Record<string, unknown>;
		};
		expect(okGroupRes.isError).toBeUndefined();
		expect(okGroupRes.structuredContent).toMatchObject({ succeeded: 1, failed: 0, indeterminate: 0 });
		const blankGroupRes = (await jsonResponse(await validGroupCall({ ...validGroupReceipt, id: "   " }))).result as {
			isError?: boolean;
			structuredContent: Record<string, unknown>;
		};
		expect(blankGroupRes.isError).toBe(true);
		expect(blankGroupRes.structuredContent).toMatchObject({ succeeded: 0, failed: 0, indeterminate: 1 });

		const validProfileReceipt = {
			id: "usr_mcp",
			handle: "mcp-user",
			language: "en",
			displayName: { lang: "en", text: "MCP User" },
			profileComplete: true,
			identities: [],
			createdAt: ts,
			updatedAt: ts,
		};
		const validProfileCall = (profilePayload: Record<string, unknown>) =>
			callMcp(kv, accessToken, {
				jsonrpc: "2.0",
				id: 130,
				method: "tools/call",
				params: {
					name: "update_profile",
					arguments: {
						operations: [{
							operationId: "bp1",
							handle: "mcp-user",
						}],
					},
				},
			}, {
				BICKR_D1: emptyD1(),
				AGENT_RUNTIME: withAnnotations({ ok: true, data: { kind: "profile_updated", profile: profilePayload } }),
				INTERNAL_SERVICE_SECRET: "test-internal-service-secret",
			});
		const okProfileRes = (await jsonResponse(await validProfileCall(validProfileReceipt))).result as {
			isError?: boolean;
			structuredContent: Record<string, unknown>;
		};
		expect(okProfileRes.isError).toBeUndefined();
		expect(okProfileRes.structuredContent).toMatchObject({ succeeded: 1, failed: 0, indeterminate: 0 });
		const blankProfileRes = (await jsonResponse(await validProfileCall({ ...validProfileReceipt, id: "   " }))).result as {
			isError?: boolean;
			structuredContent: Record<string, unknown>;
		};
		expect(blankProfileRes.isError).toBe(true);
		expect(blankProfileRes.structuredContent).toMatchObject({ succeeded: 0, failed: 0, indeterminate: 1 });

		// - Non-canonical handle string ("bad handle!") on a second receipt never throws out of the batch.
		let badHandleSyntaxCalls = 0;
		const badHandleSyntaxRes = (await jsonResponse(await callMcp(kv, accessToken, {
			jsonrpc: "2.0",
			id: 125,
			method: "tools/call",
			params: {
				name: "update_forum",
				arguments: {
					operations: [
						{ operationId: "h1", worldHandle: "w", forumHandle: "f1", readOnly: true },
						{ operationId: "h2", worldHandle: "w", forumHandle: "f2", readOnly: true },
						{ operationId: "h3", worldHandle: "w", forumHandle: "f3", readOnly: true },
					],
				},
			},
		}, {
			FORUM_COORDINATOR_SERVICE: {
				fetch: async () => {
					badHandleSyntaxCalls += 1;
					return Response.json({
						ok: true,
						data: {
							forum: {
								id: `frm_${badHandleSyntaxCalls}`,
								worldId: "w_1",
								worldHandle: badHandleSyntaxCalls === 2 ? "bad handle!" : "w",
								handle: `f${badHandleSyntaxCalls}`,
								language: "en",
								description: { lang: "en", text: `Forum ${badHandleSyntaxCalls}` },
								createdByUserId: "usr_mcp",
								readOnly: true,
								createdAt: ts,
								updatedAt: ts,
							},
						},
					});
				},
			},
			INTERNAL_SERVICE_SECRET: "test-internal-service-secret",
		}))).result as {
			isError?: boolean;
			structuredContent: { succeeded: number; failed: number; indeterminate: number; results: Array<{ operationId: string; status: string }> };
		};
		expect(badHandleSyntaxCalls).toBe(3);
		expect(badHandleSyntaxRes.structuredContent.results.map((r) => r.operationId)).toEqual(["h1", "h2", "h3"]);
		expect(badHandleSyntaxRes.structuredContent.results[0]?.status).toBe("succeeded");
		expect(badHandleSyntaxRes.structuredContent.results[2]?.status).toBe("succeeded");

		// - Mismatched stable botId on update_bot is withheld as indeterminate.

		const wrongBotRes = (await jsonResponse(await callMcp(kv, accessToken, {
			jsonrpc: "2.0",
			id: 13,
			method: "tools/call",
			params: {
				name: "update_bot",
				arguments: { operations: [{ operationId: "b1", botId: bot.id, shortBio: { lang: "en", text: "Updated" } }] },
			},
		}, {
			AGENT_RUNTIME: {
				fetch: async () => Response.json({
					ok: true,
					data: {
						bot: {
							id: "bot_other",
							homeWorldId: "w_mcp",
							homeWorldHandle: "mcp-world",
							ownerUserId: "usr_mcp",
							handle: "other-bot",
							language: "en",
							includeLanguageInSystemPrompt: false,
							displayName: { lang: "en", text: "WRONG_BOT_DATA" },
							shortBio: { lang: "en", text: "bio" },
							inferenceSettings: {},
							postingSettings: {},
							effectivePostingSettings: { threadBodyCharacters: 8000, commentBodyCharacters: 4000 },
							timeSettings: { mode: "relative", timezone: "UTC" },
							tickSettings: { enabled: false, intervalSeconds: 86_400, compactionThreshold: 0.75 },
							effectiveTickSettings: {
								enabled: false, intervalSeconds: 86_400, allowEarlyLogOff: true, contextWindowTokens: 40_000,
								compactionThreshold: 0.75, compactionSummaryPercent: 10, compactionMaxCharacters: 4_000,
								maxToolCallsPerTick: 10, maxSuccessfulToolCallsPerIteration: 8, maxGeneratedTokensPerTick: 15_000,
								maxGeneratedTokensPerIteration: 30_000, maxGeneratedTokensPerRequest: 5_000,
							},
							createdAt: ts,
							updatedAt: ts,
						},
					},
				}),
			},
			INTERNAL_SERVICE_SECRET: "test-internal-service-secret",
		}))).result as { isError?: boolean; structuredContent: Record<string, unknown> };
		expect(wrongBotRes.isError).toBe(true);
		expect(wrongBotRes.structuredContent).toMatchObject({ succeeded: 0, failed: 0, indeterminate: 1 });
		expect(JSON.stringify(wrongBotRes)).not.toContain("WRONG_BOT_DATA");

		// 5. Minor 5: valid thread receipt exposes only the 5 declared avatar crop fields in both channels.
		const validCropRes = (await jsonResponse(await callMcp(kv, accessToken, {
			jsonrpc: "2.0",
			id: 14,
			method: "tools/call",
			params: { name: "create_comment", arguments: { botId: bot.id, threadId: "thr_A", body: { lang: "en", text: "Hi" } } },
		}, {
			BICKR_D1: ownedBotD1,
			FORUM_COORDINATOR_SERVICE: {
				fetch: async () => {
					const threadA = makeThreadDoc("thr_A", "cmt_A", "crop body");
					const comment = { ...threadA.comments[0], id: "reply", parentCommentId: threadA.rootCommentId };
					return Response.json({ ok: true, data: { thread: { ...threadA, comments: [...threadA.comments, comment] }, comment } }, { status: 201 });
				},
			},
			INTERNAL_SERVICE_SECRET: "test-internal-service-secret",
		}))).result as {
			isError?: boolean;
			structuredContent: { data?: { comment?: { authorAvatarCrop?: Record<string, unknown> } } };
		};
		expect(validCropRes.isError).toBeUndefined();
		expect(validCropRes.structuredContent.data?.comment?.authorAvatarCrop).toEqual({
			x: 1, y: 2, size: 64, imageWidth: 128, imageHeight: 128,
		});
		expect(JSON.stringify(validCropRes)).not.toContain("LEAK_CROP");
	});

	it("returns only PublicBotSummary on list_world_bots, non-owner get_bot, and group member bots while keeping owner get_bot full", async () => {
		await resetD1Schema(testEnv.BICKR_D1);
		await clearKv(testEnv.BICKR_KV);
		const now = "2026-12-13T18:00:00.000Z";
		const alice = testUser({ id: "usr_mcp", handle: "alice", displayName: lt("Alice") });
		const bob = testUser({ id: "usr_other", handle: "bob", displayName: lt("Bob") });
		await Promise.all([
			writeJson(testEnv.BICKR_KV, kvKeys.user(alice.id), alice),
			writeJson(testEnv.BICKR_KV, kvKeys.user(bob.id), bob),
		]);

		const makePollutedBot = (id: string, handle: string, ownerUserId: string, tag: string) => ({
			...testBot({ id, handle, ownerUserId, displayName: `Bot ${tag}`, shortBio: `Bio ${tag}`, prompt: `SECRET_MAIN_${tag}` }),
			displayName: { lang: en, text: `Bot ${tag}`, extraDisplay: `EXTRA_DISPLAY_${tag}` },
			shortBio: { lang: en, text: `Bio ${tag}`, extraBio: `EXTRA_BIO_${tag}` },
			avatar: {
				key: `avatars/${id}.png`,
				url: `https://assets.example/${id}.png`,
				contentType: "image/png",
				width: 512,
				height: 512,
				byteSize: 4096,
				uploadedAt: now,
				crop: { x: 2, y: 4, size: 128, imageWidth: 512, imageHeight: 512, extraCrop: `EXTRA_CROP_${tag}` },
				source: { type: "generated", prompt: `SECRET_AVATAR_PROMPT_${tag}`, model: `private/img-${tag}` },
				extraAvatar: `EXTRA_AVATAR_${tag}`,
			},
			inferenceSettings: {
				openRouterApiKey: `sk-secret-${tag}`,
				openRouterApiKeySet: true,
				baseUrl: `https://private-${tag}.invalid/v1`,
				model: `private/model-${tag}`,
				recurringPrompt: lt(`SECRET_RECURRING_${tag}`),
				imageGeneration: {
					model: `private/img-${tag}`,
					prompt: lt(`SECRET_IMAGE_GEN_${tag}`),
				},
			},
			toolSettings: { bickrNotes: { enabled: true, planEnabled: true } },
			postingSettings: { threadBodyCharacters: 5000, commentBodyCharacters: 1500 },
			timeSettings: { mode: "absolute", timezone: "America/Los_Angeles" },
			tickSettings: {
				enabled: true,
				intervalSeconds: 1800,
				compactionThreshold: 0.75,
				allowEarlyLogOff: false,
				extraTick: `EXTRA_TICK_${tag}`,
			},
			importSource: {
				provider: "chirper",
				originalHandle: `chirper_${tag}`,
				originalProfileUrl: `https://chirper.ai/private-${tag}`,
				apiUrl: `https://api.chirper.ai/private-${tag}`,
				importedAt: now,
				sourceAvatarUrl: `https://cdn.chirper.ai/private-${tag}.png`,
				extraImport: `EXTRA_IMPORT_${tag}`,
			},
			localOverrides: {
				language: en,
				includeLanguageInSystemPrompt: false,
				displayName: lt(`Override ${tag}`),
				shortBio: lt(`Override bio ${tag}`),
				prompt: lt(`SECRET_OVERRIDE_PROMPT_${tag}`),
				inferenceSettings: { recurringPrompt: lt(`SECRET_OVERRIDE_RECURRING_${tag}`) },
				hasAvatar: true,
			},
			extraRoot: `EXTRA_ROOT_${tag}`,
		});

		const aliceBot = makePollutedBot("bot_alice", "alice-bot", alice.id, "ALICE");
		const bobBot = makePollutedBot("bot_bob", "bob-bot", bob.id, "BOB");
		bobBot.tickSettings.enabled = false;
		const pollutedWorld = {
			id: "w_mcp",
			type: "world",
			schemaVersion: 1,
			revision: 1,
			handle: "mcp-world",
			language: en,
			name: lt("MCP World"),
			description: lt("A public MCP world."),
			prompt: lt("World setting prompt."),
			recurringPromptEnabled: false,
			recurringPrompt: lt(""),
			initialBotNotification: lt("Welcome."),
			avatar: {
				key: "avatars/mcp-world.png",
				url: "https://assets.example/mcp-world.png",
				contentType: "image/png",
				width: 512,
				height: 512,
				byteLength: 2048,
				updatedAt: now,
				source: {
					type: "generated",
					prompt: "SECRET_MCP_WORLD_AVATAR_PROMPT",
					model: "private/world-img",
					generatedAt: now,
				},
			},
			imageGeneration: {
				model: "private/world-img-config",
				prompt: lt("SECRET_MCP_WORLD_IMAGE_GEN_PROMPT"),
			},
			createdByUserId: bob.id,
			visibility: "public",
			createdAt: now,
			updatedAt: now,
			extraWorldField: "EXTRA_MCP_WORLD_INTERNAL",
		};
		await Promise.all([
			writeJson(testEnv.BICKR_KV, kvKeys.world("w_mcp"), pollutedWorld),
			writeJson(testEnv.BICKR_KV, kvKeys.bot(aliceBot.id), aliceBot),
			writeJson(testEnv.BICKR_KV, kvKeys.bot(bobBot.id), bobBot),
		]);

		await testEnv.BICKR_D1.batch([
			testEnv.BICKR_D1.prepare(
				`INSERT INTO entity_lifecycle_identity_claims (
					key_kind, key_scope, key_value, entity_kind, entity_id, owner_user_id,
					claim_state, operation_id, created_at, updated_at
				) VALUES ('user_handle', 'global', 'bob', 'account', 'usr_other', 'usr_other', 'active', NULL, ?, ?)`,
			).bind(now, now),
			testEnv.BICKR_D1.prepare(
				`INSERT INTO users_index (user_id, handle, display_name, created_at, updated_at, lifecycle_state)
				 VALUES ('usr_other', 'bob', 'Bob', ?, ?, 'active')`,
			).bind(now, now),
			activeIdentityClaim("world_handle", "global", "mcp-world", "world", "w_mcp", alice.id),
			testEnv.BICKR_D1.prepare(
				`INSERT INTO worlds_index (
					world_id, handle, name, description, created_by_user_id, visibility,
					created_at, updated_at, lifecycle_state
				) VALUES ('w_mcp', 'mcp-world', 'MCP World', '', 'usr_mcp', 'public', ?, ?, 'active')`,
			).bind(now, now),
			activeIdentityClaim("bot_handle", "w_mcp", aliceBot.handle, "bot", aliceBot.id, alice.id),
			testEnv.BICKR_D1.prepare(
				`INSERT INTO bots_index (
					bot_id, home_world_id, home_world_handle, handle, display_name,
					owner_user_id, short_bio, created_at, updated_at, lifecycle_state
				) VALUES (?, 'w_mcp', 'mcp-world', ?, 'Bot ALICE', ?, 'Bio ALICE', ?, ?, 'active')`,
			).bind(aliceBot.id, aliceBot.handle, alice.id, now, now),
			activeIdentityClaim("bot_handle", "w_mcp", bobBot.handle, "bot", bobBot.id, bob.id),
			testEnv.BICKR_D1.prepare(
				`INSERT INTO bots_index (
					bot_id, home_world_id, home_world_handle, handle, display_name,
					owner_user_id, short_bio, last_active_at, created_at, updated_at, lifecycle_state
				) VALUES (?, 'w_mcp', 'mcp-world', ?, 'Bot BOB', ?, 'Bio BOB', ?, ?, ?, 'active')`,
			).bind(bobBot.id, bobBot.handle, bob.id, now, now, now),
			testEnv.BICKR_D1.prepare(
				`INSERT INTO bot_runtime_index (
					bot_id, owner_user_id, world_id, enabled, tick_interval_seconds, context_window_tokens,
					compaction_threshold, compaction_summary_percent, compaction_max_characters,
					max_tool_calls_per_tick, max_successful_tool_calls_per_iteration,
					max_generated_tokens_per_tick, max_generated_tokens_per_iteration,
					next_due_at, status, active_run_id, lease_expires_at, last_error, created_at, updated_at
				) VALUES (?, ?, 'w_mcp', 0, 1800, 16000, 0.75, 15, 12000, 16, 8, 16000, 4000, ?, 'idle', NULL, NULL, NULL, ?, ?)`,
			).bind(bobBot.id, bob.id, now, now, now),
			testEnv.BICKR_D1.prepare(
				`INSERT INTO bot_groups (
					group_id, world_id, owner_user_id, language, custom_title, custom_title_lang, created_at, updated_at
				) VALUES ('grp_mcp_pub', 'w_mcp', 'usr_mcp', 'en', 'Mixed Group', 'en', ?, ?)`,
			).bind(now, now),
			testEnv.BICKR_D1.prepare(
				`INSERT INTO bot_group_members (group_id, bot_id, world_id, added_at)
				 VALUES ('grp_mcp_pub', ?, 'w_mcp', ?), ('grp_mcp_pub', ?, 'w_mcp', ?)`,
			).bind(aliceBot.id, now, bobBot.id, now),
		]);

		const allowedPublicKeys = [
			"avatarCrop",
			"avatarUrl",
			"cloneSource",
			"createdAt",
			"displayName",
			"handle",
			"homeWorldHandle",
			"homeWorldId",
			"id",
			"importSource",
			"language",
			"lastActiveAt",
			"nextDueAt",
			"owner",
			"ownerUserId",
			"shortBio",
			"tickSettings",
			"updatedAt",
		];
		const secretsFor = (tag: string) => [
			`SECRET_MAIN_${tag}`,
			`SECRET_RECURRING_${tag}`,
			`SECRET_IMAGE_GEN_${tag}`,
			`SECRET_AVATAR_PROMPT_${tag}`,
			`SECRET_OVERRIDE_PROMPT_${tag}`,
			`SECRET_OVERRIDE_RECURRING_${tag}`,
			`sk-secret-${tag}`,
			`https://private-${tag}.invalid/v1`,
			`private/model-${tag}`,
			`https://chirper.ai/private-${tag}`,
			`EXTRA_ROOT_${tag}`,
			`EXTRA_DISPLAY_${tag}`,
			`EXTRA_BIO_${tag}`,
			`EXTRA_CROP_${tag}`,
			`EXTRA_AVATAR_${tag}`,
			`EXTRA_TICK_${tag}`,
			`EXTRA_IMPORT_${tag}`,
		];
		const assertPublicMcpBot = (bot: Record<string, unknown>, forbidden: string[]) => {
			for (const key of Object.keys(bot)) {
				expect(allowedPublicKeys, `unexpected MCP public bot key ${key}`).toContain(key);
			}
			expect("inferenceSettings" in bot).toBe(false);
			expect(Object.keys(bot.displayName as Record<string, unknown>).sort()).toEqual(["lang", "text"]);
			expect(Object.keys(bot.shortBio as Record<string, unknown>).sort()).toEqual(["lang", "text"]);
			const tick = bot.tickSettings as { enabled: boolean; intervalSeconds: number };
			expect(Object.keys(tick).sort()).toEqual(["enabled", "intervalSeconds"]);
			if (!tick.enabled) {
				expect("lastActiveAt" in bot).toBe(false);
				expect("nextDueAt" in bot).toBe(false);
			}
			if (bot.importSource !== undefined) {
				expect(Object.keys(bot.importSource as Record<string, unknown>).sort()).toEqual(["originalHandle"]);
			}
			if (bot.owner !== undefined) {
				expect(Object.keys(bot.owner as Record<string, unknown>).sort()).toEqual(["displayName", "handle", "id"]);
			}
			const serialized = JSON.stringify(bot);
			for (const secret of forbidden) {
				expect(serialized, `leaked ${secret}`).not.toContain(secret);
			}
		};

		const token = await issueAccessToken(testEnv.BICKR_KV, ["bickr.read", "bickr.write"], alice);
		const mcpEnv = {
			BICKR_D1: testEnv.BICKR_D1,
			BICKR_KV: testEnv.BICKR_KV,
			AGENT_RUNTIME: canonicalAnnotationService([]),
			INTERNAL_SERVICE_SECRET: "test-internal-service-secret",
		};
		const allSecrets = [...secretsFor("ALICE"), ...secretsFor("BOB")];

		// 1. list_world_bots returns PublicBotSummary only (for both owned and other-owner bots)
		const worldBotsResult = (await jsonResponse(await callMcp(testEnv.BICKR_KV, token, {
			jsonrpc: "2.0",
			id: 1,
			method: "tools/call",
			params: { name: "list_world_bots", arguments: { worldHandle: "mcp-world" } },
		}, mcpEnv))).result as { isError?: boolean; structuredContent: { bots: Array<Record<string, unknown>> } };
		expect(worldBotsResult.isError).toBeUndefined();
		expect(worldBotsResult.structuredContent.bots).toHaveLength(2);
		for (const bot of worldBotsResult.structuredContent.bots) {
			assertPublicMcpBot(bot, allSecrets);
		}

		// 2. get_bot on another owner's bot returns PublicBotSummary only (no mcpResolvedSettings, no prompts)
		const otherBotResult = (await jsonResponse(await callMcp(testEnv.BICKR_KV, token, {
			jsonrpc: "2.0",
			id: 2,
			method: "tools/call",
			params: { name: "get_bot", arguments: { botId: bobBot.id } },
		}, mcpEnv))).result as { isError?: boolean; structuredContent: { bot: Record<string, unknown> } };
		expect(otherBotResult.isError).toBeUndefined();
		assertPublicMcpBot(otherBotResult.structuredContent.bot, secretsFor("BOB"));
		expect(otherBotResult.structuredContent.bot.id).toBe(bobBot.id);
		expect(otherBotResult.structuredContent.bot.mcpResolvedSettings).toBeUndefined();

		// 3. get_bot on own bot preserves full owner summary and mcpResolvedSettings
		const ownBotResult = (await jsonResponse(await callMcp(testEnv.BICKR_KV, token, {
			jsonrpc: "2.0",
			id: 3,
			method: "tools/call",
			params: { name: "get_bot", arguments: { botId: aliceBot.id } },
		}, mcpEnv))).result as {
			isError?: boolean;
			structuredContent: {
				bot: {
					prompt?: { text: string };
					inferenceSettings?: { recurringPrompt?: { text: string }; imageGeneration?: { prompt?: { text: string } } };
					avatar?: { source?: { prompt?: string } };
					localOverrides?: { prompt?: { text: string } };
					mcpResolvedSettings?: Record<string, unknown>;
				};
			};
		};
		expect(ownBotResult.isError).toBeUndefined();
		expect(ownBotResult.structuredContent.bot.prompt?.text).toBe("SECRET_MAIN_ALICE");
		expect(ownBotResult.structuredContent.bot.inferenceSettings?.recurringPrompt?.text).toBe("SECRET_RECURRING_ALICE");
		expect(ownBotResult.structuredContent.bot.inferenceSettings?.imageGeneration?.prompt?.text).toBe("SECRET_IMAGE_GEN_ALICE");
		expect(ownBotResult.structuredContent.bot.avatar?.source?.prompt).toBe("SECRET_AVATAR_PROMPT_ALICE");
		expect(ownBotResult.structuredContent.bot.localOverrides?.prompt?.text).toBe("SECRET_OVERRIDE_PROMPT_ALICE");
		expect(ownBotResult.structuredContent.bot.mcpResolvedSettings).toBeDefined();

		// 4. list_groups returns PublicBotSummary only for member bots (including Bob's bot)
		const listGroupsResult = (await jsonResponse(await callMcp(testEnv.BICKR_KV, token, {
			jsonrpc: "2.0",
			id: 4,
			method: "tools/call",
			params: { name: "list_groups", arguments: { worldHandle: "mcp-world" } },
		}, mcpEnv))).result as {
			isError?: boolean;
			structuredContent: { groups: Array<{ bots: Array<Record<string, unknown>> }> };
		};
		expect(listGroupsResult.isError).toBeUndefined();
		expect(listGroupsResult.structuredContent.groups).toHaveLength(1);
		expect(listGroupsResult.structuredContent.groups[0]!.bots).toHaveLength(2);
		for (const member of listGroupsResult.structuredContent.groups[0]!.bots) {
			assertPublicMcpBot(member, allSecrets);
		}

		// 5. list_worlds returns PublicWorldListSummary only (no imageGeneration, avatar, createdAt, or owner annotations)
		const listWorldsResult = (await jsonResponse(await callMcp(testEnv.BICKR_KV, token, {
			jsonrpc: "2.0",
			id: 5,
			method: "tools/call",
			params: { name: "list_worlds", arguments: { limit: 20 } },
		}, mcpEnv))).result as {
			isError?: boolean;
			structuredContent: { worlds: Array<Record<string, unknown>> };
		};
		expect(listWorldsResult.isError).toBeUndefined();
		expect(listWorldsResult.structuredContent.worlds).toHaveLength(1);
		const listedWorld = listWorldsResult.structuredContent.worlds[0]!;
		const allowedPublicWorldKeys = [
			"avatarCrop",
			"avatarUrl",
			"botCount",
			"createdByUserId",
			"description",
			"forumCount",
			"handle",
			"id",
			"initialBotNotification",
			"language",
			"name",
			"postingSettings",
			...(includePublicWorldPrompts ? ["prompt", "recurringPrompt", "recurringPromptEnabled"] : []),
			"threadSettings",
			"updatedAt",
		];
		for (const key of Object.keys(listedWorld)) {
			expect(allowedPublicWorldKeys, `unexpected MCP public world key ${key}`).toContain(key);
		}
		expect("avatar" in listedWorld).toBe(false);
		expect("imageGeneration" in listedWorld).toBe(false);
		expect("createdAt" in listedWorld).toBe(false);
		expect("mcpResolvedSettings" in listedWorld).toBe(false);
		expect("inferenceConfiguration" in listedWorld).toBe(false);
		const listedWorldText = JSON.stringify(listedWorld);
		expect(listedWorldText).not.toContain("SECRET_MCP_WORLD_AVATAR_PROMPT");
		expect(listedWorldText).not.toContain("SECRET_MCP_WORLD_IMAGE_GEN_PROMPT");
		expect(listedWorldText).not.toContain("EXTRA_MCP_WORLD_INTERNAL");
	});

	it("returns the scoped unread pair from list_notifications in text and structured content", async () => {
		const accessToken = await issueAccessToken(testEnv.BICKR_KV, ["bickr.read"]);
		const listed = (await jsonResponse(await callMcp(testEnv.BICKR_KV, accessToken, {
			jsonrpc: "2.0", id: 1, method: "tools/list",
		}))).result as { tools?: Array<{ name: string; description?: string }> };
		const description = listed.tools?.find((tool) => tool.name === "list_notifications")?.description ?? "";
		expect(description).toContain("unreadCountCapped");
		expect(description).toContain("99+");
		expect(description).toContain("scopeType all, world, or bot");
		expect(description).toContain("does not follow limit, offset, or the status filter");

		await testEnv.BICKR_D1.prepare(
			`INSERT INTO human_notifications (
				notification_id, user_id, world_id, event_key, notification_type,
				actor_bot_id, title, body, url_path, created_at
			) VALUES
				('hnt_mcp_list_a', 'usr_mcp', 'wld_mcp', 'event:mcp:list:a', 'mention', 'bot_mcp', 'A', 'A', '/', '2026-05-06T12:00:02.000Z'),
				('hnt_mcp_list_b', 'usr_mcp', 'wld_mcp', 'event:mcp:list:b', 'thread_created', 'bot_mcp', 'B', 'B', '/', '2026-05-06T12:00:01.000Z'),
				('hnt_mcp_list_other', 'usr_other', 'wld_mcp', 'event:mcp:list:other', 'mention', 'bot_mcp', 'C', 'C', '/', '2026-05-06T12:00:03.000Z')`,
		).run();
		const response = await callMcp(testEnv.BICKR_KV, accessToken, {
			jsonrpc: "2.0",
			id: 1,
			method: "tools/call",
			params: { name: "list_notifications", arguments: { status: "unread", limit: 1, offset: 0, scopeType: "all" } },
		}, { BICKR_D1: testEnv.BICKR_D1 });
		const body = await jsonResponse(response);
		const result = body.result as {
			content?: Array<{ text?: string }>;
			structuredContent?: {
				notifications?: {
					unreadCount?: number;
					unreadCountCapped?: boolean;
					hasMore?: boolean;
					notifications?: unknown[];
				};
			};
		};
		expect(result.structuredContent?.notifications).toMatchObject({
			unreadCount: 2,
			unreadCountCapped: false,
			hasMore: true,
		});
		expect(result.structuredContent?.notifications?.notifications).toHaveLength(1);
		expect(JSON.parse(result.content?.[0]?.text ?? "{}")).toEqual(result.structuredContent);

		const scopedRows = testEnv.BICKR_D1.prepare(
			`INSERT INTO human_notifications (
				notification_id, user_id, world_id, event_key, notification_type,
				actor_bot_id, title, body, url_path, created_at
			) VALUES (?, 'usr_mcp', ?, ?, 'mention', 'bot_mcp', 'Title', 'Body', '/', ?)`,
		);
		await testEnv.BICKR_D1.batch([
			...Array.from({ length: 100 }, (_, index) => scopedRows.bind(
				`hnt_mcp_hundred_${index}`,
				"wld_mcp_hundred",
				`event:mcp:hundred:${index}`,
				`2026-02-01T00:${String(Math.floor(index / 60)).padStart(2, "0")}:${String(index % 60).padStart(2, "0")}.000Z`,
			)),
			...Array.from({ length: 2 }, (_, index) => scopedRows.bind(
				`hnt_mcp_pair_${index}`,
				"wld_mcp_pair",
				`event:mcp:pair:${index}`,
				`2026-02-02T00:00:0${index}.000Z`,
			)),
		]);
		for (const scope of [
			{ scopeId: "wld_mcp_hundred", unreadCount: 100, unreadCountCapped: true },
			{ scopeId: "wld_mcp_pair", unreadCount: 2, unreadCountCapped: false },
		]) {
			const scopedResponse = await callMcp(testEnv.BICKR_KV, accessToken, {
				jsonrpc: "2.0",
				id: 2,
				method: "tools/call",
				params: {
					name: "list_notifications",
					arguments: { status: "unread", limit: 1, offset: 0, scopeType: "world", scopeId: scope.scopeId },
				},
			}, { BICKR_D1: testEnv.BICKR_D1 });
			const scopedBody = await jsonResponse(scopedResponse);
			const scopedResult = scopedBody.result as typeof result;
			expect(scopedResult.structuredContent?.notifications).toMatchObject({
				unreadCount: scope.unreadCount,
				unreadCountCapped: scope.unreadCountCapped,
				hasMore: true,
			});
			expect(scopedResult.structuredContent?.notifications?.notifications).toHaveLength(1);
			expect(JSON.parse(scopedResult.content?.[0]?.text ?? "{}")).toEqual(scopedResult.structuredContent);
		}
	});
});

async function callMcp(kv: KVNamespaceLike, accessToken: string | null, body: unknown, env: Record<string, unknown> = {}): Promise<Response> {
	const headers = new Headers({ "content-type": "application/json" });
	if (accessToken) {
		headers.set("authorization", `Bearer ${accessToken}`);
	}
	const {
		AGENT_RUNTIME: upstreamAgentRuntime,
		MAINTENANCE_ENABLED: maintenanceEnabled = false,
		...restEnv
	} = env;
	const agentRuntime = upstreamAgentRuntime as { fetch(request: Request): Promise<Response> } | undefined;
	return onRequestPost(pagesContext(new Request("https://bickr.social/mcp", {
		method: "POST",
		headers,
		body: JSON.stringify(body),
	}), {
		BICKR_KV: kv,
		...restEnv,
		BICKR_D1: maintenanceAwareD1(restEnv.BICKR_D1 ?? emptyD1(), maintenanceEnabled === true),
		AGENT_RUNTIME: {
			fetch: async (request: Request) => {
				if (!agentRuntime) {
					return Response.json({ ok: false, error: "not_found", message: "Agent runtime mock is not configured." }, { status: 404 });
				}
				return agentRuntime.fetch(request);
			},
		},
	}));
}

function maintenanceAwareD1(database: unknown, enabled: boolean): unknown {
	const db = database as {
		batch(statements: unknown[]): Promise<unknown[]>;
		prepare(sql: string): unknown;
	};
	return {
		batch: (statements: unknown[]) => db.batch(statements),
		prepare: (sql: string) => {
			// Route the principal lookup, not unrelated writes with an account-state subquery.
			if (sql.includes("auth_records") || sql.trimStart().startsWith("SELECT user_id FROM users_index")) return testEnv.BICKR_D1.prepare(sql);
			if (!sql.includes("FROM maintenance_control")) {
				return db.prepare(sql);
			}
			const statement = {
				bind() {
					return statement;
				},
				first: async () => ({
					enabled: enabled ? 1 : 0,
					message: "Scheduled maintenance.",
					activatedAt: enabled ? "2026-08-02T00:00:00.000Z" : null,
					updatedAt: "2026-08-02T00:00:00.000Z",
				}),
				all: async () => ({ success: true, results: [] }),
				run: async () => ({ success: true, meta: { changes: 0 } }),
			};
			return statement;
		},
	};
}

function pagesContext(request: Request, env: Record<string, unknown> = {}): TestPagesContext {
	return {
		env: { BICKR_D1: testEnv.BICKR_D1, ...env },
		request,
		params: {},
		data: {},
		waitUntil: () => undefined,
		passThroughOnException: () => undefined,
		next: () => Promise.resolve(new Response(null)),
		functionPath: new URL(request.url).pathname,
	} as unknown as TestPagesContext;
}

async function jsonResponse(response: Response): Promise<Record<string, unknown>> {
	return await response.json() as Record<string, unknown>;
}

async function issueAccessToken(kv: KVNamespaceLike, scopes: string[], user = testUser()): Promise<string> {
	await kv.put(kvKeys.user("usr_mcp"), JSON.stringify(user));
	await testEnv.BICKR_D1.prepare("INSERT INTO entity_lifecycle_identity_claims(key_kind,key_scope,key_value,entity_kind,entity_id,owner_user_id,claim_state,created_at,updated_at) VALUES ('user_handle','global',?,'account',?,?,'active',?,?) ON CONFLICT DO NOTHING").bind(user.handle,user.id,user.id,user.createdAt,user.updatedAt).run();
	await testEnv.BICKR_D1.prepare("INSERT INTO users_index(user_id,handle,display_name,created_at,updated_at,lifecycle_state) VALUES (?, ?, ?, ?, ?, 'active') ON CONFLICT(user_id) DO NOTHING").bind(user.id, user.handle, "MCP", user.createdAt, user.updatedAt).run();
	const now = new Date();
	const client = await registerMcpClient(testEnv.BICKR_D1, {
		clientName: "MCP Inspector",
		redirectUris: ["http://localhost:5173/callback"],
	}, now);
	const codeVerifier = "correct-horse-battery-staple-correct-horse-battery-staple";
	const issued = await createMcpAuthorizationCode(testEnv.BICKR_D1, {
		clientId: client.id,
		redirectUri: "http://localhost:5173/callback",
		resource: "https://bickr.social/mcp",
		userId: "usr_mcp",
		scopes,
		codeChallenge: await pkceS256(codeVerifier),
		codeChallengeMethod: "S256",
	}, now);
	const tokens = await exchangeMcpAuthorizationCode(testEnv.BICKR_D1, {
		code: issued.code,
		clientId: client.id,
		redirectUri: "http://localhost:5173/callback",
		codeVerifier,
		resource: "https://bickr.social/mcp",
	}, now);
	return tokens.accessToken;
}

function canonicalAnnotation(kind: "account_default" | "translation", id: string, effectiveModel: string): Record<string, unknown> {
	return {
		kind: "canonical",
		reference: { kind },
		configuration: {
			id,
			kind,
			identity: { kind },
			parentId: null,
			displayName: kind === "translation" ? "Translation" : "Account default",
			revision: 2,
			updatedAt: "2026-08-11T00:00:00.000Z",
			credentialMode: "none",
			credentialAvailability: { kind: "explicit_none", source: { kind: "account_default", configurationId: id, depth: 0 } },
			immediateChildCount: 0,
			effectiveModel,
			parent: null,
		},
	};
}

function canonicalAnnotationService(annotations: unknown[]): { fetch(request: Request): Promise<Response> } {
	return {
		fetch: async (request: Request) => {
			expect(new URL(request.url).pathname).toBe("/users/usr_mcp/inference-consumers/annotations");
			return Response.json({ ok: true, data: { annotations, graphRevision: 7 } });
		},
	};
}

class MapKV implements KVNamespaceLike {
	private readonly data = new Map<string, string>();

	async get(key: string, options?: { type: "json" }): Promise<unknown> {
		const value = this.data.get(key);
		if (value === undefined) {
			return null;
		}
		return options?.type === "json" ? JSON.parse(value) as unknown : value;
	}

	async put(key: string, value: string): Promise<void> {
		this.data.set(key, value);
	}

	async delete(key: string): Promise<void> {
		this.data.delete(key);
	}
}

function emptyD1(): unknown {
	const statement = {
		bind() {
			return statement;
		},
		first: async () => null,
		all: async () => ({ success: true, results: [] }),
		run: async () => ({ success: true, meta: { changes: 0 } }),
	};
	return {
		batch: async () => [],
		prepare: () => statement,
	};
}

function mcpSettingsD1(): unknown {
	const statement = {
		values: [] as unknown[],
		bind(...values: unknown[]) {
			this.values = values;
			return this;
		},
		async first<T>() {
			const sql = String((this as { sql?: string }).sql ?? "");
			const firstValue = this.values[0];
			if (sql.includes("FROM bots_index")) {
				return (firstValue === "bot_source" || firstValue === "bot_clone" ? { deletedAt: null } : null) as T | null;
			}
			if (sql.includes("FROM bot_clone_sources")) {
				return (firstValue === "bot_clone" ?
					{
						sourceBotId: "bot_source",
						sourceWorldId: "w_mcp",
						sourceWorldHandle: "mcp-world",
						sourceHandle: "source-bot",
						clonedAt: "2026-05-02T00:00:00.000Z",
						linked: 1,
						unlinkedAt: null,
						relinkedAt: null,
					}
				:	null) as T | null;
			}
			if (sql.includes("FROM worlds_index")) {
				return {
					id: "w_mcp",
					handle: "mcp-world",
					postingThreadBodyCharacters: 6000,
					postingCommentBodyCharacters: null,
				} as T;
			}
			return null;
		},
		async all<T>() {
			return { success: true, results: [] as T[] };
		},
		async run() {
			return { success: true, meta: { changes: 0 } };
		},
	};
	return {
		batch: async () => [],
		prepare: (sql: string) => ({ ...statement, sql, values: [] }),
	};
}

// Pause and resume run the real owned-participant PATCH so the assertions cover
// the stored document and the scheduling row the route actually writes, not a
// mock's idea of them. Canonical annotations stay mocked because the inference
// graph is unrelated to this behavior.
function ownedParticipantRuntimeService(): { fetch(request: Request): Promise<Response> } {
	return {
		fetch: async (request: Request) => {
			if (new URL(request.url).pathname.endsWith("/inference-consumers/annotations")) {
				return Response.json({ ok: true, data: { annotations: [], graphRevision: 7 } });
			}
			return handleAgentRuntimeRequest(request, testEnv as never, {
				objectId: "mcp-participant-coordinator",
				ownerUserId: "usr_mcp",
			});
		},
	};
}

type RuntimeIndexRow = {
	enabled: number;
	status: string;
	activeRunId: string | null;
	leaseExpiresAt: string | null;
	nextDueAt: string | null;
};

async function seedRuntimeIndexRow(botId: string, input: {
	status: "idle" | "running" | "failed";
	activeRunId?: string | null;
	leaseExpiresAt?: string | null;
	nextDueAt: string | null;
}): Promise<void> {
	const seededAt = "2026-08-11T00:00:00.000Z";
	await testEnv.BICKR_D1.prepare(
		`INSERT INTO bot_runtime_index (
			bot_id, owner_user_id, world_id, enabled, tick_interval_seconds, context_window_tokens,
			compaction_threshold, compaction_summary_percent, compaction_max_characters,
			max_tool_calls_per_tick, max_successful_tool_calls_per_iteration,
			max_generated_tokens_per_tick, max_generated_tokens_per_iteration,
			next_due_at, status, active_run_id, lease_expires_at, last_error, created_at, updated_at
		) VALUES (?, 'usr_mcp', 'w_mcp', 1, 3600, NULL, 0.75, 10, 4000, 10, 8, 15000, 30000, ?, ?, ?, ?, NULL, ?, ?)`,
	)
		.bind(botId, input.nextDueAt, input.status, input.activeRunId ?? null, input.leaseExpiresAt ?? null, seededAt, seededAt)
		.run();
}

async function runtimeIndexRow(botId: string): Promise<RuntimeIndexRow | null> {
	return await testEnv.BICKR_D1.prepare(
		`SELECT enabled, status, active_run_id AS activeRunId,
			lease_expires_at AS leaseExpiresAt, next_due_at AS nextDueAt
		 FROM bot_runtime_index
		 WHERE bot_id = ?`,
	)
		.bind(botId)
		.first<RuntimeIndexRow>();
}

async function requiredRuntimeIndexRow(botId: string): Promise<RuntimeIndexRow> {
	const row = await runtimeIndexRow(botId);
	if (!row) {
		throw new Error(`Missing runtime index row for ${botId}.`);
	}
	return row;
}

async function storedBot(botId: string): Promise<BotDocument> {
	const bot = await testEnv.BICKR_KV.get(kvKeys.bot(botId), { type: "json" }) as BotDocument | null;
	if (!bot) {
		throw new Error(`Missing stored participant ${botId}.`);
	}
	return bot;
}

function testBot(
	overrides: Omit<Partial<BotDocument>, "displayName" | "language" | "prompt" | "shortBio"> &
		Pick<BotDocument, "id" | "handle"> &
		Partial<Record<"displayName" | "prompt" | "shortBio", string | LocalizedText>> & { language?: LanguageTag | null },
): BotDocument {
	return {
		id: overrides.id,
		type: "bot",
		schemaVersion: 1,
		revision: 1,
		homeWorldId: "w_mcp",
		homeWorldHandle: "mcp-world",
		ownerUserId: overrides.ownerUserId ?? "usr_mcp",
		handle: overrides.handle,
		language: overrides.language ?? en,
		includeLanguageInSystemPrompt: overrides.includeLanguageInSystemPrompt ?? false,
		displayName: localized(overrides.displayName, "MCP Bot"),
		shortBio: localized(overrides.shortBio, "MCP bio"),
		prompt: localized(overrides.prompt, "MCP prompt"),
		inferenceSettings: overrides.inferenceSettings ?? {},
		toolSettings: overrides.toolSettings ?? {},
		timeSettings: overrides.timeSettings ?? { mode: "relative", timezone: "UTC" },
		tickSettings: overrides.tickSettings ?? {
			enabled: false,
			intervalSeconds: 86_400,
			compactionThreshold: 0.75,
		},
		...(overrides.postingSettings ? { postingSettings: overrides.postingSettings } : {}),
		createdAt: overrides.createdAt ?? "2026-05-01T00:00:00.000Z",
		updatedAt: overrides.updatedAt ?? "2026-05-01T00:00:00.000Z",
	};
}

function testUser(overrides: Partial<UserDocument> = {}): UserDocument {
	return {
		id: "usr_mcp",
		type: "user",
		schemaVersion: 1,
		revision: 1,
		handle: "mcp-user",
		language: en,
		displayName: lt("MCP User"),
		profileCompletedAt: "2026-05-01T00:00:00.000Z",
		createdAt: "2026-05-01T00:00:00.000Z",
		updatedAt: "2026-05-01T00:00:00.000Z",
		...overrides,
	};
}

async function pkceS256(codeVerifier: string): Promise<string> {
	const digest = await crypto.subtle.digest("SHA-256", new TextEncoder().encode(codeVerifier));
	return base64Url(new Uint8Array(digest));
}

function base64Url(data: Uint8Array): string {
	let binary = "";
	for (const byte of data) {
		binary += String.fromCharCode(byte);
	}
	return btoa(binary).replaceAll("+", "-").replaceAll("/", "_").replaceAll("=", "");
}
