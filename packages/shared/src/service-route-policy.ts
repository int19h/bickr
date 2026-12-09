export type AgentRuntimeRouteMethod = "GET" | "POST" | "PUT" | "PATCH" | "DELETE" | "*";

export type AgentRuntimeHandlerRouteDeclaration = {
	id: string;
	method: AgentRuntimeRouteMethod;
	pattern: RegExp;
	dispatch: "direct" | "user-coordinator";
	pureRead: boolean;
};

export type BotRuntimeDispatchRouteDeclaration = {
	id: "bot-runtime";
	method: "*";
	pattern: RegExp;
	dispatch: "bot-runtime";
};

export type AccountBootstrapDispatchRouteDeclaration = {
	id: "account-bootstrap-dispatch";
	method: "POST";
	pattern: RegExp;
	dispatch: "account-bootstrap";
	pureRead: false;
};

export type AgentRuntimeRouteDeclaration =
	| AgentRuntimeHandlerRouteDeclaration
	| BotRuntimeDispatchRouteDeclaration
	| AccountBootstrapDispatchRouteDeclaration;

// Declared side-effect-free operations handled by `BotRuntime.fetch`.
// Shared across BotRuntime, the outer agent-runtime Worker router, and the test
// service proxy so every boundary applies the exact same pure-read policy.
const botRuntimePureReadGetPatterns: readonly RegExp[] = [
	/^\/bots\/[^/]+\/notes\/export$/,
	/^\/bots\/[^/]+\/notes$/,
	/^\/bots\/[^/]+\/status$/,
	/^\/bots\/[^/]+\/events$/,
	/^\/bots\/[^/]+\/messages$/,
	/^\/bots\/[^/]+\/inference-logs$/,
	/^\/bots\/[^/]+\/messages\/\d+\/logs$/,
	/^\/bots\/[^/]+\/requests\/[^/]+$/,
	/^\/bots\/[^/]+\/compaction-sessions\/[^/]+$/,
	/^\/bots\/[^/]+\/submissions$/,
	/^\/bots\/[^/]+\/submissions\/\d+$/,
	/^\/bots\/[^/]+\/token-usage$/,
	/^\/bots\/[^/]+\/token-spend$/,
	/^\/bots\/[^/]+\/context-budget$/,
	/^\/bots\/[^/]+\/localization\/status$/,
	/^\/bots\/[^/]+\/spotlights\/[^/]+\/delivery$/,
];

const botRuntimePureReadPostPatterns: readonly RegExp[] = [
	/^\/bots\/[^/]+\/notes\/list$/,
	/^\/bots\/[^/]+\/notes\/read$/,
];

export function isBotRuntimePureReadRoute(pathname: string, method: string): boolean {
	const upperMethod = method.toUpperCase();
	if (upperMethod === "GET") {
		return botRuntimePureReadGetPatterns.some((pattern) => pattern.test(pathname));
	}
	if (upperMethod === "POST") {
		return botRuntimePureReadPostPatterns.some((pattern) => pattern.test(pathname));
	}
	return false;
}

/**
 * Single declarative route table for the agent-runtime Worker.
 * `workers/agent-runtime/src/routes.ts` binds its handlers directly to these
 * declarations, and the test service proxy derives its read policy from the
 * same table so there is never a second list.
 */
export const agentRuntimeRouteDeclarations = [
	{
		id: 'auth-maintenance',
		method: 'POST',
		pattern: /^\/auth\/maintenance$/,
		dispatch: 'direct',
		pureRead: false,
	},
	{
		id: 'account-index-repair',
		method: 'POST',
		pattern: /^\/users\/([^/]+)(?:\/bots\/([^/]+))?\/repair-index$/,
		dispatch: 'user-coordinator',
		pureRead: false,
	},
	{
		id: 'account-bootstrap-dispatch',
		method: 'POST',
		pattern: /^\/accounts\/bootstrap$/,
		dispatch: 'account-bootstrap',
		pureRead: false,
	},
	{
		id: 'resolve-blocked-creation',
		method: 'POST',
		pattern: /^\/users\/([^/]+)\/lifecycle\/operations\/([^/]+)\/resolve$/,
		dispatch: 'user-coordinator',
		pureRead: false,
	},
	{
		id: 'lifecycle-recovery',
		method: 'POST',
		pattern: /^\/users\/([^/]+)\/lifecycle\/recover$/,
		dispatch: 'user-coordinator',
		pureRead: false,
	},
	{
		id: 'user-avatar-upload',
		method: 'PUT',
		pattern: /^\/users\/([^/]+)\/avatar$/,
		dispatch: 'user-coordinator',
		pureRead: false,
	},
	{
		id: 'user-avatar-delete',
		method: 'DELETE',
		pattern: /^\/users\/([^/]+)\/avatar$/,
		dispatch: 'user-coordinator',
		pureRead: false,
	},
	{
		id: 'user-avatar-crop',
		method: 'PATCH',
		pattern: /^\/users\/([^/]+)\/avatar\/crop$/,
		dispatch: 'user-coordinator',
		pureRead: false,
	},
	{
		id: 'bot-avatar-upload',
		method: 'PUT',
		pattern: /^\/users\/([^/]+)\/bots\/([^/]+)\/avatar$/,
		dispatch: 'user-coordinator',
		pureRead: false,
	},
	{
		id: 'bot-avatar-delete',
		method: 'DELETE',
		pattern: /^\/users\/([^/]+)\/bots\/([^/]+)\/avatar$/,
		dispatch: 'user-coordinator',
		pureRead: false,
	},
	{
		id: 'bot-avatar-crop',
		method: 'PATCH',
		pattern: /^\/users\/([^/]+)\/bots\/([^/]+)\/avatar\/crop$/,
		dispatch: 'user-coordinator',
		pureRead: false,
	},
	{
		id: 'world-avatar-upload',
		method: 'PUT',
		pattern: /^\/users\/([^/]+)\/worlds\/([^/]+)\/avatar$/,
		dispatch: 'user-coordinator',
		pureRead: false,
	},
	{
		id: 'world-avatar-delete',
		method: 'DELETE',
		pattern: /^\/users\/([^/]+)\/worlds\/([^/]+)\/avatar$/,
		dispatch: 'user-coordinator',
		pureRead: false,
	},
	{
		id: 'world-avatar-crop',
		method: 'PATCH',
		pattern: /^\/users\/([^/]+)\/worlds\/([^/]+)\/avatar\/crop$/,
		dispatch: 'user-coordinator',
		pureRead: false,
	},
	{
		id: 'account-bootstrap',
		method: 'POST',
		pattern: /^\/users\/([^/]+)\/account\/bootstrap$/,
		dispatch: 'user-coordinator',
		pureRead: false,
	},
	{
		id: 'inference-graph-migration-status',
		method: 'GET',
		pattern: /^\/users\/([^/]+)\/inference-graph\/migration$/,
		dispatch: 'user-coordinator',
		pureRead: true,
	},
	{
		id: 'run-inference-graph-migration',
		method: 'POST',
		pattern: /^\/users\/([^/]+)\/inference-graph\/migrate$/,
		dispatch: 'user-coordinator',
		pureRead: false,
	},
	{
		id: 'run-inference-provider-default-barrier-sweep',
		method: 'POST',
		pattern: /^\/users\/([^/]+)\/inference-graph\/provider-default-barrier-sweep$/,
		dispatch: 'user-coordinator',
		pureRead: false,
	},
	{
		id: 'translation-role-migration-status',
		method: 'GET',
		pattern: /^\/users\/([^/]+)\/inference-translation-role\/migration$/,
		dispatch: 'user-coordinator',
		pureRead: true,
	},
	{
		id: 'migrate-translation-role',
		method: 'POST',
		pattern: /^\/users\/([^/]+)\/inference-translation-role\/migrate$/,
		dispatch: 'user-coordinator',
		pureRead: false,
	},
	{
		id: 'rollback-inference-graph',
		method: 'POST',
		pattern: /^\/users\/([^/]+)\/inference-graph\/rollback$/,
		dispatch: 'user-coordinator',
		pureRead: false,
	},
	{
		id: 'reactivate-inference-graph',
		method: 'POST',
		pattern: /^\/users\/([^/]+)\/inference-graph\/reactivate$/,
		dispatch: 'user-coordinator',
		pureRead: false,
	},
	{
		id: 'account-export',
		method: 'GET',
		pattern: /^\/users\/([^/]+)\/export$/,
		dispatch: 'direct',
		pureRead: true,
	},
	{
		id: 'list-inference-configurations',
		method: 'GET',
		pattern: /^\/users\/([^/]+)\/inference-configurations$/,
		dispatch: 'user-coordinator',
		pureRead: true,
	},
	{
		id: 'create-inference-configuration',
		method: 'POST',
		pattern: /^\/users\/([^/]+)\/inference-configurations$/,
		dispatch: 'user-coordinator',
		pureRead: false,
	},
	{
		id: 'inference-configuration-parent-candidates',
		method: 'GET',
		pattern: /^\/users\/([^/]+)\/inference-configurations\/([^/]+)\/parent-candidates$/,
		dispatch: 'user-coordinator',
		pureRead: true,
	},
	{
		id: 'inference-configuration-children',
		method: 'GET',
		pattern: /^\/users\/([^/]+)\/inference-configurations\/([^/]+)\/children$/,
		dispatch: 'user-coordinator',
		pureRead: true,
	},
	{
		id: 'inference-configuration-impact',
		method: 'GET',
		pattern: /^\/users\/([^/]+)\/inference-configurations\/([^/]+)\/impact$/,
		dispatch: 'user-coordinator',
		pureRead: true,
	},
	{
		id: 'rename-inference-configuration',
		method: 'POST',
		pattern: /^\/users\/([^/]+)\/inference-configurations\/([^/]+)\/rename$/,
		dispatch: 'user-coordinator',
		pureRead: false,
	},
	{
		id: 'reparent-inference-configuration',
		method: 'POST',
		pattern: /^\/users\/([^/]+)\/inference-configurations\/([^/]+)\/reparent$/,
		dispatch: 'user-coordinator',
		pureRead: false,
	},
	{
		id: 'get-inference-consumer-annotations',
		method: 'POST',
		pattern: /^\/users\/([^/]+)\/inference-consumers\/annotations$/,
		dispatch: 'direct',
		pureRead: true,
	},
	{
		id: 'inference-configuration-bot-effective-models',
		method: 'GET',
		pattern: /^\/users\/([^/]+)\/inference-configurations\/effective-models$/,
		dispatch: 'user-coordinator',
		pureRead: true,
	},
	{
		id: 'public-bot-effective-model',
		method: 'GET',
		pattern: /^\/worlds\/([^/]+)\/bots\/([^/]+)\/effective-model$/,
		dispatch: 'direct',
		pureRead: true,
	},
	{
		id: 'get-fixed-inference-configuration',
		method: 'GET',
		pattern: /^\/users\/([^/]+)\/inference-configurations\/fixed\/([^/]+)\/?([^/]*)$/,
		dispatch: 'user-coordinator',
		pureRead: true,
	},
	{
		id: 'get-inference-configuration',
		method: 'GET',
		pattern: /^\/users\/([^/]+)\/inference-configurations\/([^/]+)$/,
		dispatch: 'user-coordinator',
		pureRead: true,
	},
	{
		id: 'update-inference-configuration',
		method: 'PATCH',
		pattern: /^\/users\/([^/]+)\/inference-configurations\/([^/]+)$/,
		dispatch: 'user-coordinator',
		pureRead: false,
	},
	{
		id: 'delete-inference-configuration',
		method: 'DELETE',
		pattern: /^\/users\/([^/]+)\/inference-configurations\/([^/]+)$/,
		dispatch: 'user-coordinator',
		pureRead: false,
	},
	{
		id: 'get-inference-translation-annotation',
		method: 'GET',
		pattern: /^\/users\/([^/]+)\/inference-translation\/annotation$/,
		dispatch: 'user-coordinator',
		pureRead: true,
	},
	{
		id: 'deleted-reference-handle-backfill',
		method: 'POST',
		pattern: /^\/maintenance\/tool-result-handles$/,
		dispatch: 'direct',
		pureRead: false,
	},
	{
		id: 'legacy-history-maintenance',
		method: 'POST',
		pattern: /^\/maintenance\/legacy-history\/(census|compact)$/,
		dispatch: 'direct',
		pureRead: false,
	},
	{
		id: 'instruction-localization-sweep',
		method: 'POST',
		pattern: /^\/maintenance\/instruction-localization\/(runtime|bootstrap)$/,
		dispatch: 'direct',
		pureRead: false,
	},
	{
		id: 'inference-provider-default-barrier-sweep-fleet-status',
		method: 'GET',
		pattern: /^\/inference-graph\/provider-default-barrier-sweep\/status$/,
		dispatch: 'direct',
		pureRead: true,
	},
	{
		id: 'run-inference-provider-default-barrier-sweep-fleet',
		method: 'POST',
		pattern: /^\/inference-graph\/provider-default-barrier-sweep$/,
		dispatch: 'direct',
		pureRead: false,
	},
	{
		id: 'inference-graph-fleet-status',
		method: 'GET',
		pattern: /^\/inference-graph\/fleet-status$/,
		dispatch: 'direct',
		pureRead: true,
	},
	{
		id: 'inference-graph-cleanup',
		method: 'POST',
		pattern: /^\/inference-graph\/cleanup$/,
		dispatch: 'direct',
		pureRead: false,
	},
	{
		id: 'activate-inference-graph-lifecycle',
		method: 'POST',
		pattern: /^\/inference-graph\/activate-lifecycle$/,
		dispatch: 'direct',
		pureRead: false,
	},
	{
		id: 'health',
		method: '*',
		pattern: /^\/health$/,
		dispatch: 'direct',
		pureRead: true,
	},
	{
		id: 'translate',
		method: 'POST',
		pattern: /^\/users\/([^/]+)\/translate$/,
		dispatch: 'direct',
		pureRead: false,
	},
	{
		id: 'dismiss-discord-invite',
		method: 'POST',
		pattern: /^\/users\/([^/]+)\/discord-invite\/dismiss$/,
		dispatch: 'user-coordinator',
		pureRead: false,
	},
	{
		id: 'update-profile',
		method: 'PATCH',
		pattern: /^\/users\/([^/]+)\/profile$/,
		dispatch: 'user-coordinator',
		pureRead: false,
	},
	{
		id: 'link-provider-identity',
		method: 'POST',
		pattern: /^\/users\/([^/]+)\/auth\/identities$/,
		dispatch: 'user-coordinator',
		pureRead: false,
	},
	{
		id: 'unlink-provider-identity',
		method: 'DELETE',
		pattern: /^\/users\/([^/]+)\/auth\/identities\/([^/]+)$/,
		dispatch: 'user-coordinator',
		pureRead: false,
	},
	{
		id: 'search-entities',
		method: 'GET',
		pattern: /^\/search\/entities$/,
		dispatch: 'direct',
		pureRead: true,
	},
	{
		id: 'reindex-search-vectors',
		method: 'POST',
		pattern: /^\/search\/reindex-vectors$/,
		dispatch: 'direct',
		pureRead: false,
	},
	{
		id: 'inference-cost-statistics',
		method: 'GET',
		pattern: /^\/statistics\/inference-costs$/,
		dispatch: 'direct',
		pureRead: true,
	},
	{
		id: 'owned-bot-token-spend',
		method: 'GET',
		pattern: /^\/users\/([^/]+)\/bots\/token-spend$/,
		dispatch: 'direct',
		pureRead: true,
	},
	{
		id: 'spread-owned-bot-ticks',
		method: 'POST',
		pattern: /^\/users\/([^/]+)\/bots\/spread-ticks$/,
		dispatch: 'user-coordinator',
		pureRead: false,
	},
	{
		id: 'user-avatar-prompt',
		method: 'POST',
		pattern: /^\/users\/([^/]+)\/avatar\/prompt$/,
		dispatch: 'user-coordinator',
		pureRead: false,
	},
	{
		id: 'user-avatar-generate',
		method: 'POST',
		pattern: /^\/users\/([^/]+)\/avatar\/generate$/,
		dispatch: 'user-coordinator',
		pureRead: false,
	},
	{
		id: 'user-avatar-apply',
		method: 'POST',
		pattern: /^\/users\/([^/]+)\/avatar\/apply$/,
		dispatch: 'user-coordinator',
		pureRead: false,
	},
	{
		id: 'create-bot',
		method: 'POST',
		pattern: /^\/users\/([^/]+)\/worlds\/([^/]+)\/bots$/,
		dispatch: 'user-coordinator',
		pureRead: false,
	},
	{
		id: 'create-world',
		method: 'POST',
		pattern: /^\/users\/([^/]+)\/worlds$/,
		dispatch: 'user-coordinator',
		pureRead: false,
	},
	{
		id: 'update-world',
		method: 'PATCH',
		pattern: /^\/users\/([^/]+)\/worlds\/([^/]+)$/,
		dispatch: 'user-coordinator',
		pureRead: false,
	},
	{
		id: 'delete-world',
		method: 'DELETE',
		pattern: /^\/users\/([^/]+)\/worlds\/([^/]+)$/,
		dispatch: 'user-coordinator',
		pureRead: false,
	},
	{
		id: 'create-bot-group',
		method: 'POST',
		pattern: /^\/users\/([^/]+)\/worlds\/([^/]+)\/groups$/,
		dispatch: 'user-coordinator',
		pureRead: false,
	},
	{
		id: 'update-bot-group',
		method: 'PATCH',
		pattern: /^\/users\/([^/]+)\/worlds\/([^/]+)\/groups\/([^/]+)$/,
		dispatch: 'user-coordinator',
		pureRead: false,
	},
	{
		id: 'delete-bot-group',
		method: 'DELETE',
		pattern: /^\/users\/([^/]+)\/worlds\/([^/]+)\/groups\/([^/]+)$/,
		dispatch: 'user-coordinator',
		pureRead: false,
	},
	{
		id: 'add-bot-group-members',
		method: 'POST',
		pattern: /^\/users\/([^/]+)\/worlds\/([^/]+)\/groups\/([^/]+)\/bots$/,
		dispatch: 'user-coordinator',
		pureRead: false,
	},
	{
		id: 'remove-bot-group-member',
		method: 'DELETE',
		pattern: /^\/users\/([^/]+)\/worlds\/([^/]+)\/groups\/([^/]+)\/bots\/([^/]+)$/,
		dispatch: 'user-coordinator',
		pureRead: false,
	},
	{
		id: 'context-budget-migration-sweep',
		method: 'POST',
		pattern: /^\/maintenance\/context-budget$/,
		dispatch: 'direct',
		pureRead: false,
	},
	{
		id: 'migrate-owned-context-budget',
		method: 'POST',
		pattern: /^\/users\/([^/]+)\/bots\/([^/]+)\/context-budget-migration$/,
		dispatch: 'user-coordinator',
		pureRead: false,
	},
	{
		id: 'participant-time-sweep',
		method: 'POST',
		pattern: /^\/maintenance\/participant-time$/,
		dispatch: 'direct',
		pureRead: false,
	},
	{
		id: 'normalize-bot-time',
		method: 'POST',
		pattern: /^\/users\/([^/]+)\/bots\/([^/]+)\/normalize-time$/,
		dispatch: 'user-coordinator',
		pureRead: false,
	},
	{
		id: 'update-bot',
		method: 'PATCH',
		pattern: /^\/users\/([^/]+)\/bots\/([^/]+)$/,
		dispatch: 'user-coordinator',
		pureRead: false,
	},
	{
		id: 'unlink-bot-clone',
		method: 'POST',
		pattern: /^\/users\/([^/]+)\/bots\/([^/]+)\/clone\/unlink$/,
		dispatch: 'user-coordinator',
		pureRead: false,
	},
	{
		id: 'relink-bot-clone',
		method: 'POST',
		pattern: /^\/users\/([^/]+)\/bots\/([^/]+)\/clone\/relink$/,
		dispatch: 'user-coordinator',
		pureRead: false,
	},
	{
		id: 'bot-avatar-prompt',
		method: 'POST',
		pattern: /^\/users\/([^/]+)\/bots\/([^/]+)\/avatar\/prompt$/,
		dispatch: 'user-coordinator',
		pureRead: false,
	},
	{
		id: 'bot-avatar-generate',
		method: 'POST',
		pattern: /^\/users\/([^/]+)\/bots\/([^/]+)\/avatar\/generate$/,
		dispatch: 'user-coordinator',
		pureRead: false,
	},
	{
		id: 'bot-avatar-apply',
		method: 'POST',
		pattern: /^\/users\/([^/]+)\/bots\/([^/]+)\/avatar\/apply$/,
		dispatch: 'user-coordinator',
		pureRead: false,
	},
	{
		id: 'world-avatar-prompt',
		method: 'POST',
		pattern: /^\/users\/([^/]+)\/worlds\/([^/]+)\/avatar\/prompt$/,
		dispatch: 'user-coordinator',
		pureRead: false,
	},
	{
		id: 'world-avatar-prompt-settings',
		method: 'GET',
		pattern: /^\/users\/([^/]+)\/worlds\/([^/]+)\/avatar\/prompt-settings$/,
		dispatch: 'user-coordinator',
		pureRead: true,
	},
	{
		id: 'world-avatar-generate',
		method: 'POST',
		pattern: /^\/users\/([^/]+)\/worlds\/([^/]+)\/avatar\/generate$/,
		dispatch: 'user-coordinator',
		pureRead: false,
	},
	{
		id: 'world-avatar-apply',
		method: 'POST',
		pattern: /^\/users\/([^/]+)\/worlds\/([^/]+)\/avatar\/apply$/,
		dispatch: 'user-coordinator',
		pureRead: false,
	},
	{
		id: 'delete-bot',
		method: 'DELETE',
		pattern: /^\/users\/([^/]+)\/bots\/([^/]+)$/,
		dispatch: 'user-coordinator',
		pureRead: false,
	},
	{
		id: 'delete-profile',
		method: 'DELETE',
		pattern: /^\/users\/([^/]+)\/profile$/,
		dispatch: 'user-coordinator',
		pureRead: false,
	},
	{
		id: 'bot-runtime',
		method: '*',
		pattern: /^\/bots\/([^/]*)(?:\/.*)?$/,
		dispatch: 'bot-runtime',
	},
] as const satisfies readonly AgentRuntimeRouteDeclaration[];

export type AgentRuntimeRouteId = (typeof agentRuntimeRouteDeclarations)[number]["id"];
export type AgentRuntimeHandlerRouteId = Extract<
	(typeof agentRuntimeRouteDeclarations)[number],
	{ dispatch: "direct" | "user-coordinator" }
>["id"];

export type AgentRuntimeRouteDeclarationMatch = {
	handlerId: AgentRuntimeRouteId;
	dispatch: (typeof agentRuntimeRouteDeclarations)[number]["dispatch"];
	pureRead: boolean;
	params: readonly string[];
};

export function isAgentRuntimeRouteDeclarationPureRead(
	route: AgentRuntimeRouteDeclaration,
	pathname: string,
	method: string,
): boolean {
	if ("pureRead" in route) {
		return route.pureRead;
	}
	return isBotRuntimePureReadRoute(pathname, method);
}

export function matchAgentRuntimeRouteDeclaration(
	pathname: string,
	method: string,
): AgentRuntimeRouteDeclarationMatch | null {
	const upperMethod = method.toUpperCase();
	for (const route of agentRuntimeRouteDeclarations) {
		if (route.method !== "*" && route.method !== upperMethod) {
			continue;
		}
		const match = route.pattern.exec(pathname);
		if (match) {
			return {
				handlerId: route.id,
				dispatch: route.dispatch,
				pureRead: isAgentRuntimeRouteDeclarationPureRead(route, pathname, upperMethod),
				params: match.slice(1),
			};
		}
	}
	return null;
}

export function isAgentRuntimePureReadRoute(pathname: string, method: string): boolean {
	return matchAgentRuntimeRouteDeclaration(pathname, method)?.pureRead === true;
}

/**
 * Single pure-read route policy for the forum-coordinator Worker.
 */
export function isForumCoordinatorPureReadRoute(pathname: string, method: string): boolean {
	if (method.toUpperCase() !== "GET") {
		return false;
	}
	return pathname === "/health" || /^\/threads\/[^/]+$/.test(pathname);
}
