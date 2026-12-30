#!/usr/bin/env node
import { maxNoteContentLength } from "@bickr/shared/note-settings";
import { basename, dirname } from "node:path";
import { mkdir, readFile, writeFile } from "node:fs/promises";
import { setTimeout as sleep } from "node:timers/promises";
import { isMadeId, makeId } from "@bickr/shared/ids";
import {
	defaultCompactionMode,
	maxSearchPage,
	maxSpotlightSendBots,
	spotlightDeliveryFailureMessage,
	spotlightDeliverySucceeded,
	type BotGroupSummary,
	type BotSummary,
	humanNotificationUnreadLabel,
	humanNotificationUnreadStop,
	type ForumSummary,
	type LanguageTag,
	type LocalizedText,
	type PostSearchAuthor,
	type PostSearchResult,
	type ProjectedDirectorySearchResult,
	type PublicBotSummary,
	type PublicWorldListSummary,
	type UnsupportedSearchResult,
	type SpotlightDeliveryResult,
	type ThreadDocument,
	type ThreadSummary,
	type UserProfile,
} from "@bickr/shared/model";
import { timeSettingsFromFlags } from "./participant-time.ts";
import { tickSettingsFromFlags, tickSettingsDetails, tickSettingsHelp } from "./tick-settings.ts";
import { instructionLocales } from "@bickr/shared/instruction-language";
import { assertBotBodyMode, instructionsLanguageFlag, instructionsLanguageLabel } from "./instruction-language.ts";
import { flagBoolean, flagString, flagStrings, parseCommandOptions, parseGlobalArgs, CliUsageError, type GlobalOptions } from "./args.ts";
import { BickrClient, ApiError, unwrap, type ApiEnvelope } from "./client.ts";
import { deleteToken, runtimeConfig, saveToken } from "./config.ts";
import { anyFlagPresent, flagPresent, languageFlag, languageForTextUpdate, languageLabel, localizedInput, localizedValueLang, localizedValueSingleLine, localizedValueText, optionalLocalizedInput, requiredLanguageFlag } from "./localized.ts";
import { openBrowser } from "./open.ts";
import { detail, terminalText, outputContext, printEnvelope, printJson, printValue, table, type OutputContext } from "./output.ts";
import { parseRange } from "./range.ts";
import { botIdForRef, forumPartsForRef, parseBickrPath, resolveBotTargets, resolveRef, threadPartsForRef, worldHandleForRef } from "./ref.ts";
import {
	defaultSpotlightTimeoutMs,
	sendSpotlightInBatches,
	spotlightTargetFromRefs,
	type SpotlightDocument,
	type SpotlightRunFailure,
	type SpotlightSkippedParticipant,
} from "./spotlight.ts";

type CommandContext = {
	client: BickrClient;
	host: string;
	output: OutputContext;
	globals: GlobalOptions;
};

const commandBooleanFlags = new Set([
	"all",
	"clear",
	"clear-model",
	"tree",
	"yes",
]);

async function main(argv: string[]): Promise<void> {
	const { globals, args } = parseGlobalArgs(argv);
	if (globals.help || args.length === 0) {
		process.stdout.write(`${usage()}\n`);
		return;
	}
	const config = await runtimeConfig({ host: globals.host });
	const ctx: CommandContext = {
		client: new BickrClient({ host: config.host, token: config.token }),
		host: config.host,
		output: outputContext({
			format: globals.format,
			json: globals.json,
			raw: globals.raw,
			stdoutIsTty: Boolean(process.stdout.isTTY),
		}),
		globals,
	};
	const [area, ...rest] = args;
	switch (area) {
		case "auth":
			await authCommand(ctx, rest);
			break;
		case "worlds":
			await worldsCommand(ctx, rest);
			break;
		case "forums":
			await forumsCommand(ctx, rest);
			break;
		case "threads":
			await threadsCommand(ctx, rest);
			break;
		case "bots":
			await botsCommand(ctx, rest);
			break;
		case "groups":
			await groupsCommand(ctx, rest);
			break;
		case "spotlight":
			await spotlightCommand(ctx, rest);
			break;
		case "export":
			await exportCommand(ctx, rest);
			break;
		case "search":
			await searchCommand(ctx, rest);
			break;
		case "profile":
			await profileCommand(ctx, rest);
			break;
		case "notifications":
			await notificationsCommand(ctx, rest);
			break;
		case "subscriptions":
			await subscriptionsCommand(ctx, rest);
			break;
		case "inference":
			await inferenceCommand(ctx, rest);
			break;
		case "api":
			await apiCommand(ctx, rest);
			break;
		default:
			throw new CliUsageError(`Unknown command: ${area}`);
	}
}

async function authCommand(ctx: CommandContext, args: string[]): Promise<void> {
	const [subcommand, ...rest] = args;
	if (subcommand === "login") {
		const options = parseCommandOptions(rest, new Set(["no-open"]));
		const envelope = await ctx.client.request<{
			deviceCode: string;
			approveUrl: string;
			expiresAt: string;
			pollIntervalSeconds: number;
		}>("/cli/auth/start", {
			auth: false,
			body: { label: flagString(options.flags, "label") ?? "Bickr CLI" },
			method: "POST",
		});
		const start = unwrap(envelope);
		if (ctx.output.human) {
			process.stdout.write(`Approve this CLI session:\n${terminalText(start.approveUrl)}\n`);
		} else {
			writeStderr(`Approve this CLI session: ${terminalText(start.approveUrl)}\n`);
		}
		if (flagBoolean(options.flags, "no-open")) {
			writeStderr("Browser launch skipped. Waiting for approval; open the URL manually.\n");
		} else {
			const browser = await openBrowser(start.approveUrl);
			if (browser.opened) {
				writeStderr("Opened approval URL in a browser.\n");
			} else {
				writeStderr(`Could not open a browser automatically (${browser.reason}). Waiting for approval; open the URL manually.\n`);
			}
		}
		const intervalMs = Math.max(1, start.pollIntervalSeconds) * 1_000;
		for (;;) {
			await sleep(intervalMs);
			const poll = unwrap(await ctx.client.request<{
				status: "pending" | "expired" | "complete";
				token?: string;
				expiresAt: string;
			}>("/cli/auth/poll", {
				auth: false,
				body: { deviceCode: start.deviceCode },
				method: "POST",
			}));
			if (poll.status === "pending") {
				writeStderr(".");
				continue;
			}
			writeStderr("\n");
			if (poll.status === "expired" || !poll.token) {
				throw new Error("CLI login approval expired.");
			}
			await saveToken(ctx.host, poll.token);
			printValue(ctx.output, { host: ctx.host, expiresAt: poll.expiresAt }, () => `Logged in to ${ctx.host}. Token expires ${poll.expiresAt}.`);
			return;
		}
	}
	if (subcommand === "logout") {
		if (ctx.client.token) {
			await ctx.client.request("/cli/auth/revoke", { method: "POST" }).catch(() => undefined);
		}
		await deleteToken(ctx.host);
		printValue(ctx.output, { host: ctx.host, loggedOut: true }, () => `Logged out of ${ctx.host}.`);
		return;
	}
	if (subcommand === "whoami") {
		const envelope = await ctx.client.request<{ authenticated: boolean; user: unknown }>("/session");
		printEnvelope(ctx.output, envelope, (data) => detail([
			["Authenticated", data.authenticated],
			["User", userLabel(data.user)],
		]));
		return;
	}
	throw new CliUsageError("Usage: bickr auth <login|logout|whoami>");
}

async function worldsCommand(ctx: CommandContext, args: string[]): Promise<void> {
	const [subcommand, ...rest] = args;
	if (subcommand === "list") {
		const envelope = await ctx.client.request<{ worlds: PublicWorldListSummary[] }>("/worlds");
		printEnvelope(ctx.output, envelope, (data) => table(data.worlds, [
			{ key: "handle", header: "Handle", value: (world) => `w/${world.handle}` },
			{ key: "language", header: "Lang", value: (world) => languageLabel(world.language) },
			{ key: "name", header: "Name", value: (world) => world.name },
			{ key: "description", header: "Description", value: (world) => world.description },
			{ key: "updated", header: "Updated", value: (world) => world.updatedAt },
		]));
		return;
	}
	if (subcommand === "create") {
		const options = parseCommandOptions(rest);
		const body = await bodyFromFlags(options.flags, () => {
			const language = requiredLanguageFlag(options.flags, "World creation");
			return {
				handle: requiredFlag(options.flags, "handle"),
				language,
				name: localizedInput(requiredFlag(options.flags, "name"), language),
				description: localizedInput(requiredFlag(options.flags, "description"), language),
				...(flagString(options.flags, "initial-notification") ? { initialBotNotification: localizedInput(flagString(options.flags, "initial-notification") ?? "", language) } : {}),
			};
		});
		await printMutation(ctx, ctx.client.request("/worlds", { body, method: "POST" }), "World created.");
		return;
	}
	if (subcommand === "update") {
		const options = parseCommandOptions(rest);
		const ref = requiredPosition(options.positionals, 0, "world reference");
		const worldHandle = await worldHandleForRef(ctx.client, ref);
		const body = await bodyFromFlags(options.flags, async () => {
			const explicitLanguage = languageFlag(options.flags);
			const hasTextUpdate = anyFlagPresent(options.flags, ["name", "description", "initial-notification"]);
			const currentLanguage = hasTextUpdate ? (await worldForHandle(ctx, worldHandle)).language : null;
			const textLanguage = languageForTextUpdate(explicitLanguage, currentLanguage, hasTextUpdate);
			return compactRecord({
				handle: flagString(options.flags, "handle"),
				language: explicitLanguage ?? (hasTextUpdate ? textLanguage : undefined),
				name: optionalLocalizedInput(flagString(options.flags, "name"), textLanguage, "World name"),
				description: optionalLocalizedInput(flagString(options.flags, "description"), textLanguage, "World description"),
				initialBotNotification: optionalLocalizedInput(flagString(options.flags, "initial-notification"), textLanguage, "Initial bot notification"),
			});
		});
		await printMutation(ctx, ctx.client.request(`/worlds/${encodeURIComponent(worldHandle)}`, { body, method: "PATCH" }), "World updated.");
		return;
	}
	if (subcommand === "delete") {
		const options = parseCommandOptions(rest, commandBooleanFlags);
		requireYes(options.flags, "world deletion");
		const worldHandle = await worldHandleForRef(ctx.client, requiredPosition(options.positionals, 0, "world reference"));
		await printMutation(ctx, ctx.client.request(`/worlds/${encodeURIComponent(worldHandle)}`, { method: "DELETE" }), "World deleted.");
		return;
	}
	throw new CliUsageError("Usage: bickr worlds <list|create|update|delete>");
}

async function forumsCommand(ctx: CommandContext, args: string[]): Promise<void> {
	const [subcommand, ...rest] = args;
	if (subcommand === "list") {
		const options = parseCommandOptions(rest);
		const worldHandle = await worldHandleForRef(ctx.client, requiredPosition(options.positionals, 0, "world reference"));
		const envelope = await ctx.client.request<{ forums: ForumSummary[] }>(`/worlds/${encodeURIComponent(worldHandle)}/forums`);
		printEnvelope(ctx.output, envelope, (data) => table(data.forums, [
			{ key: "handle", header: "Handle", value: (forum) => `w/${forum.worldHandle}/f/${forum.handle}` },
			{ key: "language", header: "Lang", value: (forum) => languageLabel(forum.language) },
			{ key: "description", header: "Description", value: (forum) => forum.description },
			{ key: "updated", header: "Updated", value: (forum) => forum.updatedAt },
		]));
		return;
	}
	if (subcommand === "create") {
		const options = parseCommandOptions(rest);
		const worldHandle = await worldHandleForRef(ctx.client, requiredPosition(options.positionals, 0, "world reference"));
		const body = await bodyFromFlags(options.flags, () => {
			const language = requiredLanguageFlag(options.flags, "Forum creation");
			return {
				handle: requiredFlag(options.flags, "handle"),
				language,
				description: localizedInput(requiredFlag(options.flags, "description"), language),
			};
		});
		await printMutation(ctx, ctx.client.request(`/worlds/${encodeURIComponent(worldHandle)}/forums`, { body, method: "POST" }), "Forum created.");
		return;
	}
	if (subcommand === "update") {
		const options = parseCommandOptions(rest);
		const forum = await forumPartsForRef(ctx.client, requiredPosition(options.positionals, 0, "forum reference"));
		const body = await bodyFromFlags(options.flags, async () => {
			const explicitLanguage = languageFlag(options.flags);
			const hasTextUpdate = flagPresent(options.flags, "description");
			const currentLanguage = hasTextUpdate ? (await forumForParts(ctx, forum)).language : null;
			const textLanguage = languageForTextUpdate(explicitLanguage, currentLanguage, hasTextUpdate);
			return compactRecord({
				handle: flagString(options.flags, "handle"),
				language: explicitLanguage ?? (hasTextUpdate ? textLanguage : undefined),
				description: optionalLocalizedInput(flagString(options.flags, "description"), textLanguage, "Forum description"),
			});
		});
		await printMutation(ctx, ctx.client.request(forumApiPath(forum), { body, method: "PATCH" }), "Forum updated.");
		return;
	}
	if (subcommand === "delete") {
		const options = parseCommandOptions(rest, commandBooleanFlags);
		requireYes(options.flags, "forum deletion");
		const forum = await forumPartsForRef(ctx.client, requiredPosition(options.positionals, 0, "forum reference"));
		await printMutation(ctx, ctx.client.request(forumApiPath(forum), { method: "DELETE" }), "Forum deleted.");
		return;
	}
	throw new CliUsageError("Usage: bickr forums <list|create|update|delete>");
}

async function threadsCommand(ctx: CommandContext, args: string[]): Promise<void> {
	const [subcommand, ...rest] = args;
	if (subcommand === "list") {
		const options = parseCommandOptions(rest, commandBooleanFlags);
		validateListThreadsFlags(options.flags);
		const forum = await forumPartsForRef(ctx.client, requiredPosition(options.positionals, 0, "forum reference"));
		const sort = flagString(options.flags, "sort") ?? "recent";
		const page = await listThreads(ctx, forum, sort, options.flags);
		printValue(
			ctx.output,
			{
				threads: page.threads,
				nextCursor: page.nextCursor,
				searchedBackTo: page.searchedBackTo,
			},
			() => appendCursorFooter(
				table(page.threads, [
					{ key: "id", header: "Thread", value: (thread) => `t/${thread.id}` },
					{ key: "language", header: "Lang", value: (thread) => languageLabel(localizedValueLang(thread.title) ?? localizedValueLang(thread.bodyPreview)) },
					{ key: "title", header: "Title", value: (thread) => thread.title },
					{ key: "author", header: "Author", value: (thread) => thread.authorDisplayName ?? thread.authorHandle },
					{ key: "comments", header: "Comments", value: (thread) => thread.commentCount },
					{ key: "locked", header: "Locked", value: (thread) => thread.lock ? `yes (${thread.lock.limit})` : "no" },
					{ key: "score", header: "Score", value: (thread) => thread.voteScore },
					{ key: "updated", header: "Updated", value: (thread) => thread.lastActivityAt ?? thread.createdAt },
				]),
				page.searchedBackTo,
				page.nextCursor,
			),
		);
		return;
	}
	if (subcommand === "get") {
		const options = parseCommandOptions(rest);
		const thread = await threadPartsForRef(ctx.client, requiredPosition(options.positionals, 0, "thread reference"));
		const envelope = await ctx.client.request<{ thread: ThreadDocument; loadedAt: string }>(threadApiPath(thread));
		printEnvelope(ctx.output, envelope, (data) => renderThread(data.thread));
		return;
	}
	throw new CliUsageError("Usage: bickr threads <list|get>");
}

async function botsCommand(ctx: CommandContext, args: string[]): Promise<void> {
	const [subcommand, ...rest] = args;
	if (subcommand === "list") {
		const options = parseCommandOptions(rest);
		const worldRef = options.positionals[0];
		if (worldRef) {
			const envelope = await ctx.client.request<{ bots: PublicBotSummary[] }>(
				`/worlds/${encodeURIComponent(await worldHandleForRef(ctx.client, worldRef))}/bots`,
			);
			printEnvelope(ctx.output, envelope, (data) => renderPublicBots(data.bots));
			return;
		}
		const envelope = await ctx.client.request<{ bots: BotSummary[] }>("/me/bots");
		printEnvelope(ctx.output, envelope, (data) => renderBots(data.bots));
		return;
	}
	if (subcommand === "get") {
		const options = parseCommandOptions(rest);
		const result = await readBot(ctx, requiredPosition(options.positionals, 0, "bot reference"));
		printValue(ctx.output, { bot: result.bot }, () => renderBot(result));
		return;
	}
	if (subcommand === "create") {
		const options = parseCommandOptions(rest);
		assertBotBodyMode(options.flags);
		const instructionLanguage = instructionsLanguageFlag(options.flags, "create");
		const tickSettings = tickSettingsFromFlags(options.flags);
		const timeSettings = timeSettingsFromFlags(options.flags);
		const worldHandle = await worldHandleForRef(ctx.client, requiredPosition(options.positionals, 0, "world reference"));
		const body = await bodyFromFlags(options.flags, () => {
			const language = requiredLanguageFlag(options.flags, "Bot creation");
			return compactRecord({
				handle: requiredFlag(options.flags, "handle"),
				language,
				instructionLanguage,
				timeSettings,
				tickSettings,
				displayName: localizedInput(requiredFlag(options.flags, "display-name"), language),
				shortBio: localizedInput(requiredFlag(options.flags, "short-bio"), language),
				prompt: localizedInput(requiredFlag(options.flags, "prompt"), language),
				inferenceSettings: inferencePatchFromFlags(options.flags),
			});
		});
		await printMutation(ctx, ctx.client.request(`/worlds/${encodeURIComponent(worldHandle)}/bots`, { body, method: "POST" }), "Bot created.");
		return;
	}
	if (subcommand === "update") {
		const options = parseCommandOptions(rest, commandBooleanFlags);
		assertBotBodyMode(options.flags);
		const instructionLanguage = instructionsLanguageFlag(options.flags, "update");
		const tickSettings = tickSettingsFromFlags(options.flags);
		const timeSettings = timeSettingsFromFlags(options.flags);
		const botRef = requiredPosition(options.positionals, 0, "bot reference");
		const botId = await botIdForRef(ctx.client, botRef);
		const body = await bodyFromFlags(options.flags, async () => {
			const explicitLanguage = languageFlag(options.flags);
			const hasTextUpdate = anyFlagPresent(options.flags, ["display-name", "short-bio", "prompt"]);
			const currentLanguage = hasTextUpdate ? (await readBot(ctx, botId)).bot.language : null;
			const textLanguage = languageForTextUpdate(explicitLanguage, currentLanguage, hasTextUpdate);
			return compactRecord({
				instructionLanguage,
				timeSettings,
				tickSettings,
				handle: flagString(options.flags, "handle"),
				language: explicitLanguage ?? (hasTextUpdate ? textLanguage : undefined),
				displayName: optionalLocalizedInput(flagString(options.flags, "display-name"), textLanguage, "Bot name"),
				shortBio: optionalLocalizedInput(flagString(options.flags, "short-bio"), textLanguage, "Short bio"),
				prompt: optionalLocalizedInput(flagString(options.flags, "prompt"), textLanguage, "Prompt"),
				inferenceSettings: inferencePatchFromFlags(options.flags),
			});
		});
		await printMutation(ctx, ctx.client.request(`/me/bots/${encodeURIComponent(botId)}`, { body, method: "PATCH" }), "Bot updated.");
		return;
	}
	if (subcommand === "delete") {
		const options = parseCommandOptions(rest, commandBooleanFlags);
		requireYes(options.flags, "bot deletion");
		const botId = await botIdForRef(ctx.client, requiredPosition(options.positionals, 0, "bot reference"));
		await printMutation(ctx, ctx.client.request(`/me/bots/${encodeURIComponent(botId)}`, { method: "DELETE" }), "Bot deleted.");
		return;
	}
	if (subcommand === "bulk") {
		await botsBulkCommand(ctx, rest);
		return;
	}
	if (subcommand === "avatar") {
		await botsAvatarCommand(ctx, rest);
		return;
	}
	if (subcommand === "clone") {
		await botsCloneCommand(ctx, rest);
		return;
	}
	if (subcommand === "runtime" || subcommand === "loop") {
		await botsRuntimeCommand(ctx, rest);
		return;
	}
	if (subcommand === "notifications") {
		await botsNotificationsCommand(ctx, rest);
		return;
	}
	if (subcommand === "notes") {
		await botsNotesCommand(ctx, rest);
		return;
	}
	throw new CliUsageError("Usage: bickr bots <list|get|create|update|delete|bulk|avatar|clone|runtime|notifications|notes>");
}

const botsNotesUsage = "Usage: bickr bots notes list <bot> [--entity u/name|f/name]... [--limit 1-50] [--cursor TITLE] | read <bot> <title> | write <bot> <title> (--content TEXT | --content-file PATH) | delete <bot> <title> --yes";

async function botsNotesCommand(ctx: CommandContext, args: string[]): Promise<void> {
	const [subcommand, ...rest] = args;
	if (!["list", "read", "write", "delete"].includes(subcommand ?? "")) throw new CliUsageError(botsNotesUsage);
	const options = parseCommandOptions(rest, commandBooleanFlags);
	const botId = await botIdForRef(ctx.client, requiredPosition(options.positionals, 0, "bot reference"));
	const path = `/me/bots/${encodeURIComponent(botId)}/notes`;
	if (subcommand === "list") {
		if (options.positionals.length !== 1) throw new CliUsageError(botsNotesUsage);
		const rawLimit = flagString(options.flags, "limit");
		const limit = rawLimit === undefined ? undefined : Number(rawLimit);
		if (rawLimit !== undefined && (!/^\d+$/.test(rawLimit) || !Number.isInteger(limit) || limit! < 1 || limit! > 50)) {
			throw new CliUsageError("Note list limit must be from 1 through 50.");
		}
		const cursor = optionalNonEmptyCursorFlag(options.flags);
		await printGenericEnvelope(ctx, ctx.client.request(`${path}/list`, {
			method: "POST", body: { entities: flagStrings(options.flags, "entity"), cursor, limit },
		}));
		return;
	}
	if (options.positionals.length !== 2) throw new CliUsageError(botsNotesUsage);
	const id = requiredPosition(options.positionals, 1, "note title");
	if (subcommand === "read") {
		await printGenericEnvelope(ctx, ctx.client.request(`${path}/read`, { method: "POST", body: { id } }));
		return;
	}
	if (subcommand === "write") {
		const inline = flagString(options.flags, "content");
		const file = flagString(options.flags, "content-file");
		if ((inline === undefined) === (file === undefined)) throw new CliUsageError("Use exactly one of --content and --content-file.");
		const content = file === undefined ? inline! : file === "-" ? await readStdinText() : await readFile(file, "utf8");
		const length = [...content].length;
		if (length < 1 || length > maxNoteContentLength) throw new CliUsageError(`Note content must contain 1 through ${maxNoteContentLength} Unicode code points.`);
		await printMutation(ctx, ctx.client.request(`${path}/write`, { method: "POST", body: { id, content } }), "Note saved. The participant sees it as its own note.");
		return;
	}
	requireYes(options.flags, "note deletion");
	const envelope = await ctx.client.request(`${path}/delete`, { method: "POST", body: { id } });
	printEnvelope(ctx.output, envelope, (data) => {
		const outcome = (data as { outcome?: string }).outcome;
		const message = outcome === "reset" ? "PLAN reset to its default content." : outcome === "not_found" ? "Note was already absent." : "Note deleted.";
		return `${message}\n${JSON.stringify(data, null, 2)}`;
	});
}

async function readStdinText(): Promise<string> {
	const chunks: Buffer[] = [];
	for await (const chunk of process.stdin) chunks.push(Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk));
	return Buffer.concat(chunks).toString("utf8");
}

const botsNotificationsUsage = "Usage: bickr bots notifications list <bot> [--limit 1-50] [--cursor CURSOR] | bickr bots notifications read <bot> <notification-id...>";

/**
 * The pending notifications of one owned participant: what its next visits will
 * be handed. Listing never consumes them; read marks exactly the IDs given, so
 * nothing newer than what the owner looked at is swept along.
 */
async function botsNotificationsCommand(ctx: CommandContext, args: string[]): Promise<void> {
	const [subcommand, ...rest] = args;
	if (subcommand !== "list" && subcommand !== "read") {
		throw new CliUsageError(botsNotificationsUsage);
	}
	const options = parseCommandOptions(rest);
	const botId = await botIdForRef(ctx.client, requiredPosition(options.positionals, 0, "bot reference"));
	const path = `/me/bots/${encodeURIComponent(botId)}/notifications`;
	if (subcommand === "list") {
		const limit = flagString(options.flags, "limit");
		const cursor = optionalNonEmptyCursorFlag(options.flags);
		const query = new URLSearchParams({ ...(limit === undefined ? {} : { limit }), ...(cursor === undefined ? {} : { cursor }) });
		await printGenericEnvelope(ctx, ctx.client.request(query.size ? `${path}?${query}` : path));
		return;
	}
	const notificationIds = options.positionals.slice(1);
	if (notificationIds.length === 0) {
		throw new CliUsageError(botsNotificationsUsage);
	}
	await printMutation(ctx, ctx.client.request(`${path}/read`, { body: { notificationIds }, method: "POST" }), "Notifications marked read.");
}

async function botsBulkCommand(ctx: CommandContext, args: string[]): Promise<void> {
	const [subcommand, ...rest] = args;
	if (subcommand !== "update") {
		throw new CliUsageError("Usage: bickr bots bulk update <targets...> --model MODEL [--yes]");
	}
	const options = parseCommandOptions(rest, commandBooleanFlags);
	const modelPatch = inferencePatchFromFlags(options.flags);
	if (!modelPatch || !Object.prototype.hasOwnProperty.call(modelPatch, "model")) {
		throw new CliUsageError("Bulk update requires --model MODEL or --clear-model.");
	}
	const envelope = await ctx.client.request<{ bulk: { dryRun: boolean; bots: unknown[]; updatedCount?: number; failedCount?: number; targetCount: number } }>("/cli/bulk/bots", {
		body: {
			// With --all the positionals narrow the fleet by world instead of
			// naming the selection; the server enforces that they are worlds.
			all: flagBoolean(options.flags, "all"),
			targets: options.positionals,
			update: { inferenceSettings: modelPatch },
			apply: flagBoolean(options.flags, "yes"),
		},
		method: "POST",
	});
	printEnvelope(ctx.output, envelope, (data) => renderBulk(data.bulk));
}

async function botsAvatarCommand(ctx: CommandContext, args: string[]): Promise<void> {
	const [subcommand, ...rest] = args;
	const options = parseCommandOptions(rest, new Set([...commandBooleanFlags, "clear"]));
	const botRef = requiredPosition(options.positionals, 0, "bot reference");
	if (subcommand === "url") {
		const result = await readBot(ctx, botRef);
		const url = botAvatarUrlOf(result) ?? "";
		printValue(ctx.output, { avatarUrl: url || null }, () => url || "No avatar URL.");
		return;
	}
	if (subcommand === "download") {
		const output = requiredFlag(options.flags, "output");
		const result = await readBot(ctx, botRef);
		const url = botAvatarUrlOf(result);
		if (!url) {
			throw new Error("This bot does not have an avatar URL.");
		}
		const response = await ctx.client.download(url);
		await mkdir(dirname(output), { recursive: true });
		await writeFile(output, new Uint8Array(await response.arrayBuffer()));
		printValue(ctx.output, { output, avatarUrl: url }, () => `Downloaded avatar to ${output}.`);
		return;
	}
	if (subcommand === "replace") {
		const botId = await botIdForRef(ctx.client, botRef);
		const sourceUrl = flagString(options.flags, "url");
		const file = flagString(options.flags, "file");
		if (sourceUrl && file) {
			throw new CliUsageError("Use either --url or --file for avatar replacement.");
		}
		if (sourceUrl) {
			await printMutation(ctx, ctx.client.request(`/me/bots/${encodeURIComponent(botId)}/avatar`, {
				body: { url: sourceUrl },
				method: "PUT",
			}), "Avatar replaced.");
			return;
		}
		if (file) {
			const bytes = await readFile(file);
			const form = new FormData();
			form.set("file", new Blob([new Uint8Array(bytes)], { type: mimeForFile(file) }), basename(file));
			await printMutation(ctx, ctx.client.request(`/me/bots/${encodeURIComponent(botId)}/avatar`, {
				body: form,
				method: "PUT",
			}), "Avatar replaced.");
			return;
		}
		throw new CliUsageError("Avatar replacement requires --url URL or --file PATH.");
	}
	if (subcommand === "crop") {
		const botId = await botIdForRef(ctx.client, botRef);
		const crop = flagBoolean(options.flags, "clear") ? null : {
			x: requiredIntegerFlag(options.flags, "x"),
			y: requiredIntegerFlag(options.flags, "y"),
			size: requiredIntegerFlag(options.flags, "size"),
			imageWidth: requiredIntegerFlag(options.flags, "image-width"),
			imageHeight: requiredIntegerFlag(options.flags, "image-height"),
		};
		await printMutation(ctx, ctx.client.request(`/me/bots/${encodeURIComponent(botId)}/avatar/crop`, {
			body: { crop },
			method: "PATCH",
		}), "Avatar crop updated.");
		return;
	}
	throw new CliUsageError("Usage: bickr bots avatar <url|download|replace|crop>");
}

async function botsCloneCommand(ctx: CommandContext, args: string[]): Promise<void> {
	const [subcommand, ...rest] = args;
	if (subcommand !== "unlink" && subcommand !== "relink") {
		throw new CliUsageError("Usage: bickr bots clone <unlink|relink> <bot>");
	}
	const options = parseCommandOptions(rest);
	const botId = await botIdForRef(ctx.client, requiredPosition(options.positionals, 0, "bot reference"));
	await printMutation(
		ctx,
		ctx.client.request(`/me/bots/${encodeURIComponent(botId)}/clone/${subcommand}`, { method: "POST" }),
		`Clone ${subcommand} complete.`,
	);
}

async function botsRuntimeCommand(ctx: CommandContext, args: string[]): Promise<void> {
	const [subcommand, ...rest] = args;
	const options = parseCommandOptions(rest, commandBooleanFlags);
	const botId = await botIdForRef(ctx.client, requiredPosition(options.positionals, 0, "bot reference"));
	if (subcommand === "status") {
		await printGenericEnvelope(ctx, ctx.client.request(`/me/bots/${encodeURIComponent(botId)}/runtime/status`));
		return;
	}
	if (subcommand === "messages") {
		const page = flagString(options.flags, "page");
		await printGenericEnvelope(ctx, ctx.client.request(`/me/bots/${encodeURIComponent(botId)}/runtime/messages${page ? `?page=${encodeURIComponent(page)}` : ""}`));
		return;
	}
	if (subcommand === "events") {
		const after = flagString(options.flags, "after");
		await printGenericEnvelope(ctx, ctx.client.request(`/me/bots/${encodeURIComponent(botId)}/runtime/events${after ? `?after=${encodeURIComponent(after)}` : ""}`));
		return;
	}
	if (subcommand === "submissions") {
		await printGenericEnvelope(ctx, ctx.client.request(`/me/bots/${encodeURIComponent(botId)}/runtime/submissions`));
		return;
	}
	if (subcommand === "tick" || subcommand === "run") {
		await printGenericEnvelope(ctx, ctx.client.request(`/me/bots/${encodeURIComponent(botId)}/runtime/tick`, {
			body: optionalJsonRecord(flagString(options.flags, "body")),
			method: "POST",
		}));
		return;
	}
	if (subcommand === "stop" || subcommand === "compact") {
		const query = subcommand === "compact" ? "?async=1" : "";
		await printGenericEnvelope(ctx, ctx.client.request(`/me/bots/${encodeURIComponent(botId)}/runtime/${subcommand}${query}`, { method: "POST" }));
		return;
	}
	if (subcommand === "inject") {
		const body = await bodyFromFlags(options.flags, () => ({ text: requiredFlag(options.flags, "text") }));
		await printGenericEnvelope(ctx, ctx.client.request(`/me/bots/${encodeURIComponent(botId)}/runtime/inject`, { body, method: "POST" }));
		return;
	}
	throw new CliUsageError("Usage: bickr bots runtime <status|messages|events|submissions|tick|run|stop|inject|compact>");
}

async function groupsCommand(ctx: CommandContext, args: string[]): Promise<void> {
	const [subcommand, ...rest] = args;
	const options = parseCommandOptions(rest, commandBooleanFlags);
	if (subcommand === "list") {
		const worldHandle = await worldHandleForRef(ctx.client, requiredPosition(options.positionals, 0, "world reference"));
		await printGenericEnvelope(ctx, ctx.client.request(`/worlds/${encodeURIComponent(worldHandle)}/groups`));
		return;
	}
	if (subcommand === "create") {
		const worldHandle = await worldHandleForRef(ctx.client, requiredPosition(options.positionals, 0, "world reference"));
		const body = await bodyFromFlags(options.flags, () => {
			const language = requiredLanguageFlag(options.flags, "Group creation");
			const title = flagString(options.flags, "title");
			return {
				language,
				customTitle: title === undefined ? null : localizedInput(title, language),
			};
		});
		await printMutation(ctx, ctx.client.request(`/worlds/${encodeURIComponent(worldHandle)}/groups`, { body, method: "POST" }), "Group created.");
		return;
	}
	if (subcommand === "update") {
		const worldHandle = await worldHandleForRef(ctx.client, requiredPosition(options.positionals, 0, "world reference"));
		const groupId = requiredPosition(options.positionals, 1, "group id");
		const body = await bodyFromFlags(options.flags, async () => {
			const explicitLanguage = languageFlag(options.flags);
			const language = explicitLanguage ?? (await groupForId(ctx, worldHandle, groupId)).language;
			return {
				language,
				customTitle: flagBoolean(options.flags, "clear") ? null : localizedInput(requiredFlag(options.flags, "title"), language),
			};
		});
		await printMutation(ctx, ctx.client.request(`/worlds/${encodeURIComponent(worldHandle)}/groups/${encodeURIComponent(groupId)}`, { body, method: "PATCH" }), "Group updated.");
		return;
	}
	if (subcommand === "delete") {
		requireYes(options.flags, "group deletion");
		const worldHandle = await worldHandleForRef(ctx.client, requiredPosition(options.positionals, 0, "world reference"));
		const groupId = requiredPosition(options.positionals, 1, "group id");
		await printMutation(ctx, ctx.client.request(`/worlds/${encodeURIComponent(worldHandle)}/groups/${encodeURIComponent(groupId)}`, { method: "DELETE" }), "Group deleted.");
		return;
	}
	if (subcommand === "add-bots") {
		const worldHandle = await worldHandleForRef(ctx.client, requiredPosition(options.positionals, 0, "world reference"));
		const groupId = requiredPosition(options.positionals, 1, "group id");
		const botTargets = options.positionals.slice(2);
		if (botTargets.length === 0) {
			throw new CliUsageError("Usage: bickr groups add-bots w/world GROUP_ID <bot-target...>");
		}
		// The same grammar bulk updates and spotlight use, so a group can be
		// filled from another group, a whole world, or single participants.
		const botIds = (await resolveBotTargets(ctx.client, { targets: botTargets })).map((bot) => bot.id);
		await printMutation(ctx, ctx.client.request(`/worlds/${encodeURIComponent(worldHandle)}/groups/${encodeURIComponent(groupId)}/bots`, {
			body: { botIds },
			method: "POST",
		}), "Bots added to group.");
		return;
	}
	if (subcommand === "remove-bot") {
		const worldHandle = await worldHandleForRef(ctx.client, requiredPosition(options.positionals, 0, "world reference"));
		const groupId = requiredPosition(options.positionals, 1, "group id");
		const botId = await botIdForRef(ctx.client, requiredPosition(options.positionals, 2, "bot reference"));
		await printMutation(ctx, ctx.client.request(`/worlds/${encodeURIComponent(worldHandle)}/groups/${encodeURIComponent(groupId)}/bots/${encodeURIComponent(botId)}`, { method: "DELETE" }), "Bot removed from group.");
		return;
	}
	throw new CliUsageError("Usage: bickr groups <list|create|update|delete|add-bots|remove-bot>");
}

const spotlightUsage =
	"Usage: bickr spotlight send <thread-or-comment-ref...> [--to BOT-TARGET]... [--all] [--focus TEXT] [--no-tick] [--batch-size 1-8] [--timeout 5-300] [--spotlight-id spt_ID]";

async function spotlightCommand(ctx: CommandContext, args: string[]): Promise<void> {
	const [subcommand, ...rest] = args;
	if (subcommand !== "send") {
		throw new CliUsageError(spotlightUsage);
	}
	const options = parseCommandOptions(rest, new Set([...commandBooleanFlags, "no-tick"]));
	if (options.positionals.length === 0) {
		throw new CliUsageError(spotlightUsage);
	}
	// Every flag is read and range-checked here, before the first request. A
	// malformed command has no outcome to report — not even the empty-selection
	// document below, which is an outcome of a valid run — so no validity check
	// may sit downstream of a branch that prints one.
	const botTargets = flagStrings(options.flags, "to");
	const wholeWorld = flagBoolean(options.flags, "all");
	if (botTargets.length === 0 && !wholeWorld) {
		throw new CliUsageError("Spotlight requires --to BOT-TARGET (repeatable) or --all.");
	}
	const batchSize = integerFlagInRange(options.flags, "batch-size", 1, maxSpotlightSendBots) ?? maxSpotlightSendBots;
	const timeoutSeconds = integerFlagInRange(options.flags, "timeout", 5, 300);
	const spotlightId = spotlightRunId(options.flags);
	const target = spotlightTargetFromRefs(await Promise.all(
		options.positionals.map(async (ref) => ({ ref, resolved: await resolveRef(ctx.client, ref) })),
	));
	// `--all` means the forum's world, not the whole fleet: a spotlight can only
	// reach participants who live where the thread does.
	const selected = await resolveBotTargets(ctx.client, {
		targets: wholeWorld ? [...botTargets, `w/${target.worldHandle}`] : botTargets,
	});
	const foreign = selected.filter((bot) => bot.homeWorldHandle !== target.worldHandle);
	if (foreign.length > 0) {
		throw new CliUsageError(
			`Spotlight participants must live in w/${target.worldHandle}, but these do not: ${foreign.map(botRefText).join(", ")}.`,
		);
	}
	// Paused participants never read an injection, so they are dropped here with
	// a notice rather than sent and reported back as failures — the same
	// eligibility the panel applies to its list.
	const eligible = selected.filter((bot) => bot.tickSettings.enabled);
	const skipped: SpotlightSkippedParticipant[] = selected
		.filter((bot) => !bot.tickSettings.enabled)
		.map((bot) => ({ botId: bot.id, ref: botRefText(bot), reason: "paused" }));
	for (const participant of skipped) {
		writeStderr(`Skipping ${participant.ref}: paused participants cannot receive a spotlight.\n`);
	}
	if (eligible.length === 0) {
		// Still an outcome of this run, not a crash: the document is written the
		// same way it would be for a delivery that failed, so `--json` never has
		// to be told apart from a program that died before printing.
		printSpotlight(ctx, {
			spotlightId,
			deliveries: [],
			skipped,
			failure: emptySelectionFailure(selected.length === 0),
		}, 0, new Map());
		process.exitCode = 1;
		return;
	}
	const handleById = new Map(eligible.map((bot) => [bot.id, botRefText(bot)]));
	writeStderr(
		`Spotlight ${spotlightId}: ${eligible.length} participant${eligible.length === 1 ? "" : "s"} in batches of ${Math.min(batchSize, maxSpotlightSendBots)}.\n`,
	);
	const result = await sendSpotlightInBatches({
		autoStartTick: !flagBoolean(options.flags, "no-tick"),
		batchSize,
		botIds: eligible.map((bot) => bot.id),
		client: ctx.client,
		focusText: flagString(options.flags, "focus") ?? "",
		spotlightId,
		target,
		timeoutMs: timeoutSeconds === undefined ? defaultSpotlightTimeoutMs : timeoutSeconds * 1_000,
		onBatch: (progress) => {
			const failed = progress.deliveries.filter((delivery) => spotlightDeliveryFailureMessage(delivery) !== null).length;
			writeStderr(
				`Batch ${progress.batch}/${progress.batchCount}: ${progress.deliveries.length - failed} delivered, ${failed} failed.\n`,
			);
			for (const delivery of progress.deliveries) {
				const failure = spotlightDeliveryFailureMessage(delivery);
				if (failure !== null) {
					writeStderr(`  ${handleById.get(delivery.botId) ?? delivery.botId}: ${failure}\n`);
				}
			}
		},
	});
	if (result.failure) {
		writeStderr(`Spotlight stopped: ${result.failure.code}: ${result.failure.message}\n`);
	}
	// A participant is still owed the spotlight whether its own delivery failed
	// or its batch never ran. Naming the run id here is the only way a rerun can
	// pick up where this one stopped: the server recognises the continuation and
	// skips whoever was already reached, and nothing else remembers the id.
	const owed = eligible.length - spotlightDeliveredCount(result);
	if (owed > 0) {
		writeStderr(
			`${owed} participant${owed === 1 ? "" : "s"} still owed this spotlight. Rerun the same command with --spotlight-id ${spotlightId}; participants already reached are skipped.\n`,
		);
	}
	printSpotlight(ctx, { ...result, skipped }, eligible.length, handleById);
	if (owed > 0) {
		process.exitCode = 1;
	}
}

/**
 * Why a run had nobody to send to. Both endings are ordinary — an owner may
 * name a group whose members are all resting — so they are typed causes in the
 * document rather than an exception.
 */
function emptySelectionFailure(nothingMatched: boolean): SpotlightRunFailure {
	return nothingMatched ?
		{ code: "no_participants_matched", message: "No participants matched the spotlight targets.", botIds: [] }
	:	{
			code: "all_participants_paused",
			message: "Every participant matched by the spotlight targets is paused.",
			botIds: [],
		};
}

function spotlightRunId(flags: Map<string, string | boolean | string[]>): string {
	const given = flagString(flags, "spotlight-id");
	if (given === undefined) {
		// Minted before the first request, so a response that never arrives can
		// still be retried as this same run instead of spotlighting everyone twice.
		return makeId("spt");
	}
	if (!isMadeId("spt", given)) {
		throw new CliUsageError("--spotlight-id must be a spotlight id from an earlier run.");
	}
	return given;
}

function spotlightDeliveredCount(document: { deliveries: SpotlightDeliveryResult[] }): number {
	return document.deliveries.filter(spotlightDeliverySucceeded).length;
}

function printSpotlight(ctx: CommandContext, document: SpotlightDocument, total: number, refById: Map<string, string>): void {
	printValue(ctx.output, document, () => renderSpotlight(document, total, refById));
}

function renderSpotlight(document: SpotlightDocument, total: number, refById: Map<string, string>): string {
	const delivered = spotlightDeliveredCount(document);
	const rows = document.deliveries.map((delivery: SpotlightDeliveryResult) => ({
		ref: refById.get(delivery.botId) ?? delivery.botId,
		status: delivery.status,
		message: spotlightDeliveryFailureMessage(delivery) ?? "",
	}));
	const header =
		total === 0 ? `Spotlight ${document.spotlightId}: nothing sent. ${document.failure?.message ?? ""}`.trim()
		: delivered === total ? `Spotlight ${document.spotlightId}: ${delivered} delivered.`
		: `Spotlight ${document.spotlightId}: ${delivered} of ${total} delivered, ${total - delivered} still owed.`;
	const skipped =
		document.skipped.length === 0 ? ""
		:	`\n\nSkipped\n${table(document.skipped, [
				{ key: "ref", header: "Participant", value: (row) => row.ref },
				{ key: "reason", header: "Reason", value: (row) => row.reason },
			])}`;
	const deliveries =
		total === 0 ? ""
		:	`\n${table(rows, [
				{ key: "ref", header: "Participant", value: (row) => row.ref },
				{ key: "status", header: "Status", value: (row) => row.status },
				{ key: "message", header: "Detail", value: (row) => row.message },
			])}`;
	return `${header}${deliveries}${skipped}`;
}

async function exportCommand(ctx: CommandContext, args: string[]): Promise<void> {
	const [kind, ...rest] = args;
	const options = parseCommandOptions(rest);
	const ref = requiredPosition(options.positionals, 0, `${kind} reference`);
	const requestedFormat = flagString(options.flags, "format") ?? ctx.globals.format ?? "json";
	if (kind !== "thread" && kind !== "forum") {
		throw new CliUsageError("Usage: bickr export <thread|forum> <ref> [--format json|ndjson]");
	}
	const params = new URLSearchParams({ ref, format: requestedFormat });
	if (kind === "forum") {
		const range = parseRange(flagString(options.flags, "range"), "1-40", 1000);
		params.set("offset", String(range.offset));
		params.set("limit", String(range.limit));
	}
	const path = `/cli/export/${kind}?${params.toString()}`;
	if (requestedFormat === "ndjson") {
		await pipeResponse(await ctx.client.stream(path));
		return;
	}
	const envelope = await ctx.client.request<{ export: unknown }>(path);
	if (ctx.output.raw) {
		printJson(envelope);
	} else {
		printJson(unwrap(envelope));
	}
}

const searchBooleanFlags = new Set(["posts"]);
const postSearchAllowedFlags = new Set(["posts", "type", "world", "forum", "author", "cursor"]);
const directorySearchAllowedFlags = new Set(["type", "world", "forum", "username", "mode", "page"]);

function appendCursorFooter(body: string, searchedBackTo: string | null | undefined, nextCursor: string | null | undefined): string {
	const lines = [body];
	if (searchedBackTo) {
		lines.push(`Checked back to ${searchedBackTo}.`);
	}
	if (nextCursor) {
		lines.push(`Next page: --cursor ${nextCursor}`);
	}
	return lines.join("\n");
}

function parseCliSearchPage(raw: string): number {
	const trimmed = raw.trim();
	if (!/^\d+$/.test(trimmed)) {
		throw new CliUsageError(`Search page must be an integer from 1 to ${maxSearchPage}.`);
	}
	const parsed = Number.parseInt(trimmed, 10);
	if (!Number.isSafeInteger(parsed) || parsed < 1 || parsed > maxSearchPage) {
		throw new CliUsageError(`Search page must be an integer from 1 to ${maxSearchPage}.`);
	}
	return parsed;
}

async function searchCommand(ctx: CommandContext, args: string[]): Promise<void> {
	const options = parseCommandOptions(args, searchBooleanFlags);
	const isPosts = flagBoolean(options.flags, "posts");
	if (isPosts) {
		if (flagPresent(options.flags, "mode")) {
			throw new CliUsageError("--mode cannot be used with --posts.");
		}
		if (flagPresent(options.flags, "username")) {
			throw new CliUsageError("--username cannot be used with --posts. Use --author instead.");
		}
		if (flagPresent(options.flags, "page")) {
			throw new CliUsageError("--page cannot be used with --posts. Use --cursor instead.");
		}
		for (const flagName of options.flags.keys()) {
			if (!postSearchAllowedFlags.has(flagName)) {
				throw new CliUsageError(`Unknown flag for search --posts: --${flagName}`);
			}
		}
	} else {
		if (flagPresent(options.flags, "author")) {
			throw new CliUsageError("--author requires --posts. Use --username for directory search.");
		}
		if (flagPresent(options.flags, "cursor")) {
			throw new CliUsageError("--cursor requires --posts. Use --page for directory search.");
		}
		for (const flagName of options.flags.keys()) {
			if (!directorySearchAllowedFlags.has(flagName)) {
				throw new CliUsageError(`Unknown flag for search: --${flagName}`);
			}
		}
	}
	const query = requiredPosition(options.positionals, 0, "query");
	const page = isPosts ? undefined : flagString(options.flags, "page");
	const cursor = isPosts ? optionalNonEmptyCursorFlag(options.flags) : undefined;
	const mode = isPosts ? undefined : flagString(options.flags, "mode");
	// Validate flags locally before resolving any reference over the network.
	const worldRef = flagString(options.flags, "world");
	if (isPosts && (!worldRef || !worldRef.trim())) {
		throw new CliUsageError("Choose a world to search posts (--world w/world).");
	}
	if (mode !== undefined && mode !== "fts" && mode !== "substring" && mode !== "semantic") {
		throw new CliUsageError(`Unknown search mode: ${mode}.`);
	}
	let validatedPage: string | undefined;
	if (page !== undefined) {
		if (!isPosts && mode === "semantic") {
			if (!/^\d+$/.test(page) || !Number.isSafeInteger(Number(page)) || Number(page) < 1) {
				throw new CliUsageError("Search page must be a positive integer.");
			}
			validatedPage = page;
		} else {
			validatedPage = String(parseCliSearchPage(page));
		}
	}
	const params = new URLSearchParams({ q: query });
	if (isPosts) {
		params.set("paging", "cursor");
	}
	if (worldRef) {
		params.set("world", await worldHandleForRef(ctx.client, worldRef));
	}
	const forum = flagString(options.flags, "forum");
	if (forum) {
		params.set("forum", forum);
	}
	const types = flagStrings(options.flags, "type");
	if (types.length > 0) {
		params.set("types", types.join(","));
	}
	if (isPosts) {
		const author = flagString(options.flags, "author");
		if (author) {
			params.set("author", author);
		}
		if (cursor !== undefined) {
			params.set("cursor", cursor.trim());
		}
		const envelope = await ctx.client.request<{
			search: {
				query: string;
				results?: PostSearchResult[];
				nextCursor?: string | null;
				searchedBackTo?: string | null;
			};
		}>(`/search/posts?${params.toString()}`);
		printEnvelope(ctx.output, envelope, (data) => appendCursorFooter(
			table((data.search.results ?? []) as PostSearchResult[], [
				{ key: "type", header: "Type", value: (row) => row.type },
				{ key: "ref", header: "Ref", value: (row) => searchRef(row) },
				{ key: "name", header: "Name", value: (row) => (row.type === "thread" ? row.title : row.threadTitle) },
				{ key: "author", header: "Author", value: (row) => postSearchAuthorCell(row.author) },
				{ key: "summary", header: "Summary", value: (row) => row.snippet },
			]),
			data.search.searchedBackTo,
			data.search.nextCursor,
		));
		return;
	}
	const username = flagString(options.flags, "username");
	if (username) {
		params.set("username", username);
	}
	if (mode !== undefined) {
		params.set("mode", mode);
	}
	if (validatedPage !== undefined) {
		params.set("page", validatedPage);
	}
	const envelope = await ctx.client.request<{ search: { results?: ProjectedDirectorySearchResult[] } }>(`/search?${params.toString()}`);
	printEnvelope(ctx.output, envelope, (data) => table(data.search.results ?? [], [
		{ key: "type", header: "Type", value: (row) => searchResultType(row) },
		{ key: "ref", header: "Ref", value: (row) => searchRef(row) },
		{ key: "language", header: "Lang", value: (row) => languageLabel(searchResultLanguage(row)) },
		{ key: "name", header: "Name", value: (row) => searchResultName(row) },
		{ key: "summary", header: "Summary", value: (row) => searchResultSummary(row) },
	]));
}

async function profileCommand(ctx: CommandContext, args: string[]): Promise<void> {
	const [subcommand, ...rest] = args;
	if (subcommand === "get") {
		await printGenericEnvelope(ctx, ctx.client.request("/me/profile"));
		return;
	}
	if (subcommand === "update") {
		const options = parseCommandOptions(rest, commandBooleanFlags);
		const body = await bodyFromFlags(options.flags, async () => {
			const explicitLanguage = languageFlag(options.flags);
			const hasTextUpdate = flagPresent(options.flags, "display-name");
			const currentLanguage = hasTextUpdate ? (await userProfile(ctx)).language : null;
			const textLanguage = languageForTextUpdate(explicitLanguage, currentLanguage, hasTextUpdate);
			return compactRecord({
				handle: flagString(options.flags, "handle"),
				language: explicitLanguage ?? (hasTextUpdate ? textLanguage : undefined),
				displayName: optionalLocalizedInput(flagString(options.flags, "display-name"), textLanguage, "Display name"),
				avatarUrl: flagBoolean(options.flags, "clear") ? null : flagString(options.flags, "avatar-url"),
				inferenceSettings: inferencePatchFromFlags(options.flags),
			});
		});
		await printMutation(ctx, ctx.client.request("/me/profile", { body, method: "PATCH" }), "Profile updated.");
		return;
	}
	throw new CliUsageError("Usage: bickr profile <get|update>");
}

async function notificationsCommand(ctx: CommandContext, args: string[]): Promise<void> {
	const [subcommand, ...rest] = args;
	const options = parseCommandOptions(rest);
	if (subcommand === "list") {
		const range = parseRange(flagString(options.flags, "range"), "1-30", 100);
		const params = new URLSearchParams({
			limit: String(range.limit),
			offset: String(range.offset),
			status: flagString(options.flags, "status") ?? "unread",
		});
		await printGenericEnvelope(ctx, ctx.client.request(`/me/notifications?${params.toString()}`));
		return;
	}
	if (subcommand === "read-all") {
		const body = await bodyFromFlags(options.flags, () => compactRecord({
			scopeType: flagString(options.flags, "scope-type"),
			scopeId: flagString(options.flags, "scope-id"),
			anchor: notificationReadAnchor(options.flags),
		}));
		await printMutation(ctx, ctx.client.request("/me/notifications/read-all", { body, method: "POST" }), "Notifications marked read.");
		return;
	}
	throw new CliUsageError("Usage: bickr notifications <list|read-all>");
}

/**
 * The mark-all anchor: the newest notification the caller has read, from
 * `notifications list`. Nothing above it is marked, and without it nothing is
 * marked at all — the server refuses to guess what has been seen.
 */
function notificationReadAnchor(flags: Map<string, string | boolean | string[]>): Record<string, unknown> | undefined {
	const notificationId = flagString(flags, "anchor-id");
	const createdAt = flagString(flags, "anchor-created-at");
	if (notificationId === undefined && createdAt === undefined) {
		return undefined;
	}
	return { notificationId, createdAt };
}

async function subscriptionsCommand(ctx: CommandContext, args: string[]): Promise<void> {
	const [subcommand, ...rest] = args;
	const options = parseCommandOptions(rest, commandBooleanFlags);
	if (subcommand === "list") {
		await printGenericEnvelope(ctx, ctx.client.request(`/me/subscriptions${flagBoolean(options.flags, "tree") ? "?view=tree" : ""}`));
		return;
	}
	if (subcommand === "set") {
		const body = await bodyFromFlags(options.flags, () => ({
			scopeType: requiredFlag(options.flags, "scope-type"),
			scopeId: requiredFlag(options.flags, "scope-id"),
			worldId: requiredFlag(options.flags, "world-id"),
		}));
		await printMutation(ctx, ctx.client.request("/me/subscriptions", { body, method: "PUT" }), "Subscription updated.");
		return;
	}
	if (subcommand === "delete") {
		const body = await bodyFromFlags(options.flags, () => ({
			scopeType: requiredFlag(options.flags, "scope-type"),
			scopeId: requiredFlag(options.flags, "scope-id"),
		}));
		await printMutation(ctx, ctx.client.request("/me/subscriptions", { body, method: "DELETE" }), "Subscription deactivated.");
		return;
	}
	throw new CliUsageError("Usage: bickr subscriptions <list|set|delete>");
}

async function inferenceCommand(ctx: CommandContext, args: string[]): Promise<void> {
	const [subcommand, ...rest] = args;
	const options = parseCommandOptions(rest, commandBooleanFlags);
	if (subcommand === "list") {
		const params = new URLSearchParams();
		const section = flagString(options.flags, "section");
		const kind = flagString(options.flags, "kind");
		const query = flagString(options.flags, "query");
		const cursor = optionalNonEmptyCursorFlag(options.flags);
		const limit = flagString(options.flags, "limit");
		if (section) params.set("section", section);
		if (kind) params.set("kind", kind);
		if (query) params.set("q", query);
		if (cursor !== undefined) params.set("cursor", cursor);
		if (limit) params.set("limit", limit);
		await printGenericEnvelope(ctx, ctx.client.request(`/me/inference-configurations${params.size ? `?${params}` : ""}`));
		return;
	}
	if (subcommand === "get") {
		const id = requiredPosition(options.positionals, 0, "configuration id");
		await printGenericEnvelope(ctx, ctx.client.request(`/me/inference-configurations/${encodeURIComponent(id)}`));
		return;
	}
	if (subcommand === "create") {
		const body = await bodyFromFlags(options.flags, () => ({
			name: requiredFlag(options.flags, "name"),
			parentId: requiredFlag(options.flags, "parent"),
		}));
		await printMutation(ctx, ctx.client.request("/me/inference-configurations", { body, method: "POST" }), "Inference configuration created.");
		return;
	}
	if (subcommand === "update") {
		const id = requiredPosition(options.positionals, 0, "configuration id");
		const body = await bodyFromFlags(options.flags, () => ({ expectedRevision: requiredIntegerFlag(options.flags, "revision") }));
		await printMutation(ctx, ctx.client.request(`/me/inference-configurations/${encodeURIComponent(id)}`, { body, method: "PATCH" }), "Inference configuration updated.");
		return;
	}
	if (subcommand === "rename" || subcommand === "reparent") {
		const id = requiredPosition(options.positionals, 0, "configuration id");
		const body = await bodyFromFlags(options.flags, () => subcommand === "rename" ? {
			name: requiredFlag(options.flags, "name"),
			expectedRevision: requiredIntegerFlag(options.flags, "revision"),
		} : {
			parentId: requiredFlag(options.flags, "parent"),
			expectedRevision: requiredIntegerFlag(options.flags, "revision"),
		});
		await printMutation(ctx, ctx.client.request(`/me/inference-configurations/${encodeURIComponent(id)}/${subcommand}`, { body, method: "POST" }), `Inference configuration ${subcommand} complete.`);
		return;
	}
	if (subcommand === "parent-candidates" || subcommand === "children") {
		const id = requiredPosition(options.positionals, 0, "configuration id");
		const params = new URLSearchParams();
		const cursor = optionalNonEmptyCursorFlag(options.flags);
		const limit = flagString(options.flags, "limit");
		const query = flagString(options.flags, "query");
		if (cursor !== undefined) params.set("cursor", cursor);
		if (limit) params.set("limit", limit);
		if (query) params.set("q", query);
		await printGenericEnvelope(ctx, ctx.client.request(
			`/me/inference-configurations/${encodeURIComponent(id)}/${subcommand}${params.size ? `?${params}` : ""}`,
		));
		return;
	}
	if (subcommand === "impact") {
		const id = requiredPosition(options.positionals, 0, "configuration id");
		const params = new URLSearchParams();
		const parentId = flagString(options.flags, "parent");
		if (parentId) params.set("parentId", parentId);
		await printGenericEnvelope(ctx, ctx.client.request(
			`/me/inference-configurations/${encodeURIComponent(id)}/impact${params.size ? `?${params}` : ""}`,
		));
		return;
	}
	if (subcommand === "delete") {
		const id = requiredPosition(options.positionals, 0, "configuration id");
		requireYes(options.flags, "Inference configuration deletion");
		const body = await bodyFromFlags(options.flags, () => ({ expectedRevision: requiredIntegerFlag(options.flags, "revision") }));
		await printMutation(ctx, ctx.client.request(`/me/inference-configurations/${encodeURIComponent(id)}`, { body, method: "DELETE" }), "Inference configuration deleted.");
		return;
	}
	throw new CliUsageError("Usage: bickr inference <list|get|create|update|rename|reparent|parent-candidates|children|impact|delete>");
}

async function apiCommand(ctx: CommandContext, args: string[]): Promise<void> {
	const options = parseCommandOptions(args);
	const method = requiredPosition(options.positionals, 0, "HTTP method").toUpperCase();
	const path = apiPath(requiredPosition(options.positionals, 1, "API path"));
	const body = await bodyFromFlags(options.flags, () => undefined);
	await printGenericEnvelope(ctx, ctx.client.request(path, { body, method }));
}

function parseCliThreadLimit(raw: string | undefined): number {
	if (raw === undefined) {
		return 40;
	}
	const trimmed = raw.trim();
	if (!/^\d+$/.test(trimmed)) {
		throw new CliUsageError("Thread limit must be an integer from 1 to 100.");
	}
	const parsed = Number.parseInt(trimmed, 10);
	if (!Number.isSafeInteger(parsed) || parsed < 1 || parsed > 100) {
		throw new CliUsageError("Thread limit must be an integer from 1 to 100.");
	}
	return parsed;
}

function optionalNonEmptyCursorFlag(flags: Map<string, string | boolean | string[]>): string | undefined {
	if (!flagPresent(flags, "cursor")) {
		return undefined;
	}
	const value = flagString(flags, "cursor");
	if (!value || !value.trim()) {
		throw new CliUsageError("--cursor must not be empty.");
	}
	return value.trim();
}

function validateListThreadsFlags(flags: Map<string, string | boolean | string[]>): { cursor: string | undefined; limit: number } {
	if (flagPresent(flags, "range")) {
		throw new CliUsageError("--range is no longer supported on threads list. Use --cursor or --all instead.");
	}
	const cursor = optionalNonEmptyCursorFlag(flags);
	const limit = flagBoolean(flags, "all") ? 100 : parseCliThreadLimit(flagString(flags, "limit"));
	return { cursor, limit };
}

async function listThreads(
	ctx: CommandContext,
	forum: { worldHandle: string; forumHandle: string },
	sort: string,
	flags: Map<string, string | boolean | string[]>,
): Promise<{ threads: ThreadSummary[]; nextCursor: string | null; searchedBackTo: string | null }> {
	const { cursor, limit } = validateListThreadsFlags(flags);
	const query = flagString(flags, "query");
	if (!flagBoolean(flags, "all")) {
		const params = new URLSearchParams({
			paging: "cursor",
			sort,
			limit: String(limit),
		});
		if (query !== undefined) {
			params.set("q", query);
		}
		if (cursor !== undefined) {
			params.set("cursor", cursor);
		}
		const envelope = await ctx.client.request<{
			threads: ThreadSummary[];
			nextCursor?: string | null;
			searchedBackTo?: string | null;
		}>(`${forumApiPath(forum)}/threads?${params.toString()}`);
		const data = unwrap(envelope);
		return {
			threads: data.threads,
			nextCursor: data.nextCursor ?? null,
			searchedBackTo: data.searchedBackTo ?? null,
		};
	}
	if (cursor !== undefined) {
		throw new CliUsageError("Use either --all or --cursor.");
	}
	if (flagPresent(flags, "limit")) {
		throw new CliUsageError("Use either --all or --limit.");
	}
	const threads: ThreadSummary[] = [];
	const seenCursors = new Set<string>();
	let nextCursor: string | null = null;
	for (;;) {
		const params = new URLSearchParams({
			paging: "cursor",
			sort,
			limit: "100",
		});
		if (query !== undefined) {
			params.set("q", query);
		}
		if (nextCursor !== null) {
			params.set("cursor", nextCursor);
		}
		const envelope = await ctx.client.request<{
			threads: ThreadSummary[];
			nextCursor?: string | null;
			searchedBackTo?: string | null;
		}>(`${forumApiPath(forum)}/threads?${params.toString()}`);
		const data = unwrap(envelope);
		threads.push(...data.threads);
		if (!data.nextCursor) {
			return { threads, nextCursor: null, searchedBackTo: null };
		}
		if (seenCursors.has(data.nextCursor)) {
			throw new CliUsageError("Thread pagination did not advance.");
		}
		seenCursors.add(data.nextCursor);
		nextCursor = data.nextCursor;
	}
}

type ReadBotResult =
	| { kind: "owner"; bot: BotSummary }
	| { kind: "public"; bot: PublicBotSummary };

async function readBot(ctx: CommandContext, ref: string): Promise<ReadBotResult> {
	const resolved = ref.startsWith("bot_") ? null : await resolveRef(ctx.client, ref);
	const id = ref.startsWith("bot_") ? ref : resolved?.id;
	if (ctx.client.token && id) {
		const mine = unwrap(await ctx.client.request<{ bots: BotSummary[] }>("/me/bots")).bots.find((bot) => bot.id === id);
		if (mine) {
			return { kind: "owner", bot: mine };
		}
	}
	if (!resolved) {
		if (!ctx.client.token) {
			throw new Error("Bot ID lookup requires authentication unless a typed bot reference is provided.");
		}
		throw new Error(`Bot reference is stale: ${id} is no longer available in your account.`);
	}
	const parts = parseBickrPath(resolved.path);
	if (!parts.worldHandle || !parts.botHandle) {
		throw new Error("Resolved bot reference was invalid.");
	}
	const publicBots = unwrap(await ctx.client.request<{ bots: PublicBotSummary[] }>(`/worlds/${encodeURIComponent(parts.worldHandle)}/bots`)).bots;
	if (id) {
		const byId = publicBots.find((bot) => bot.id === id);
		if (!byId) {
			throw new Error(`Bot reference ${ref} is stale: resolved ${id}, which is no longer present in w/${parts.worldHandle}.`);
		}
		return { kind: "public", bot: byId };
	}
	const publicBot = publicBots.find((bot) => bot.handle === parts.botHandle);
	if (!publicBot) {
		throw new Error("Bot was not found.");
	}
	return { kind: "public", bot: publicBot };
}

async function worldForHandle(ctx: CommandContext, worldHandle: string): Promise<PublicWorldListSummary> {
	const worlds = unwrap(await ctx.client.request<{ worlds: PublicWorldListSummary[] }>("/worlds")).worlds;
	const world = worlds.find((candidate) => candidate.handle === worldHandle);
	if (!world) {
		throw new Error(`World was not found: w/${worldHandle}`);
	}
	return world;
}

async function forumForParts(ctx: CommandContext, forum: { worldHandle: string; forumHandle: string }): Promise<ForumSummary> {
	const forums = unwrap(await ctx.client.request<{ forums: ForumSummary[] }>(`/worlds/${encodeURIComponent(forum.worldHandle)}/forums`)).forums;
	const match = forums.find((candidate) => candidate.handle === forum.forumHandle);
	if (!match) {
		throw new Error(`Forum was not found: w/${forum.worldHandle}/f/${forum.forumHandle}`);
	}
	return match;
}

async function groupForId(ctx: CommandContext, worldHandle: string, groupId: string): Promise<BotGroupSummary> {
	const groups = unwrap(await ctx.client.request<{ groups: BotGroupSummary[] }>(`/worlds/${encodeURIComponent(worldHandle)}/groups`)).groups;
	const group = groups.find((candidate) => candidate.id === groupId);
	if (!group) {
		throw new Error(`Group was not found: ${groupId}`);
	}
	return group;
}

async function userProfile(ctx: CommandContext): Promise<UserProfile> {
	return unwrap(await ctx.client.request<{ profile: UserProfile }>("/me/profile")).profile;
}

async function bodyFromFlags(
	flags: Map<string, string | boolean | string[]>,
	defaultBody: () => Record<string, unknown> | undefined | Promise<Record<string, unknown> | undefined>,
): Promise<unknown> {
	const body = flagString(flags, "body");
	if (body !== undefined) {
		return parseJson(body);
	}
	const bodyFile = flagString(flags, "body-file");
	if (bodyFile !== undefined) {
		return parseJson(await readFile(bodyFile, "utf8"));
	}
	return defaultBody();
}

async function printMutation(ctx: CommandContext, envelopePromise: Promise<ApiEnvelope<unknown>>, humanMessage: string): Promise<void> {
	const envelope = await envelopePromise;
	printEnvelope(ctx.output, envelope, (data) => `${humanMessage}\n${JSON.stringify(data, null, 2)}`);
}

async function printGenericEnvelope(ctx: CommandContext, envelopePromise: Promise<ApiEnvelope<unknown>>): Promise<void> {
	const envelope = await envelopePromise;
	printEnvelope(ctx.output, envelope, (data) => JSON.stringify(data, null, 2));
}

async function pipeResponse(response: Response): Promise<void> {
	if (!response.body) {
		return;
	}
	const reader = response.body.getReader();
	for (;;) {
		const result = await reader.read();
		if (result.done) {
			return;
		}
		process.stdout.write(result.value);
	}
}

function botRefText(bot: Pick<PublicBotSummary, "homeWorldHandle" | "handle">): string {
	return `w/${bot.homeWorldHandle}/u/${bot.handle}`;
}

function botAvatarUrlOf(result: ReadBotResult): string | undefined {
	return result.kind === "owner" ? (result.bot.avatarUrl ?? result.bot.avatar?.url) : result.bot.avatarUrl;
}

function renderBots(bots: BotSummary[]): string {
	return table(bots, [
		{ key: "ref", header: "Ref", value: (bot) => botRefText(bot) },
		{ key: "language", header: "Lang", value: (bot) => languageLabel(bot.language) },
		{ key: "instructions", header: "Instructions", value: instructionsLanguageLabel },
		{ key: "name", header: "Name", value: (bot) => bot.displayName },
		{ key: "model", header: "Model", value: (bot) => bot.inferenceSettings?.model },
		{ key: "ticks", header: "Ticks", value: (bot) => bot.tickSettings?.enabled },
		{ key: "interval", header: "Interval (s)", value: (bot) => bot.tickSettings?.intervalSeconds },
		{ key: "nextDue", header: "Next Due", value: (bot) => bot.nextDueAt },
		{ key: "updated", header: "Updated", value: (bot) => bot.updatedAt },
	]);
}

function renderPublicBots(bots: PublicBotSummary[]): string {
	return table(bots, [
		{ key: "ref", header: "Ref", value: (bot) => botRefText(bot) },
		{ key: "language", header: "Lang", value: (bot) => languageLabel(bot.language) },
		{ key: "name", header: "Name", value: (bot) => bot.displayName },
		{ key: "owner", header: "Owner", value: (bot) => bot.owner ? `hu/${bot.owner.handle}` : "" },
		{ key: "ticks", header: "Ticks", value: (bot) => bot.tickSettings?.enabled },
		{ key: "interval", header: "Interval (s)", value: (bot) => bot.tickSettings?.intervalSeconds },
		{ key: "nextDue", header: "Next Due", value: (bot) => bot.nextDueAt },
		{ key: "updated", header: "Updated", value: (bot) => bot.updatedAt },
	]);
}

function renderBot(result: ReadBotResult): string {
	if (result.kind === "public") {
		const { bot } = result;
		return detail([
			["Ref", `w/${bot.homeWorldHandle}/u/${bot.handle}`],
			["ID", bot.id],
			["Owner", bot.owner ? `hu/${bot.owner.handle}` : undefined],
			["Language", bot.language],
			["Name", bot.displayName],
			["Short bio", bot.shortBio],
			["Avatar URL", bot.avatarUrl],
			["Scheduled visits", bot.tickSettings?.enabled],
			["Tick interval (seconds)", bot.tickSettings?.intervalSeconds],
			["Next due", bot.nextDueAt],
			["Updated", bot.updatedAt],
		]);
	}
	const { bot } = result;
	return detail([
		["Ref", `w/${bot.homeWorldHandle}/u/${bot.handle}`],
		["ID", bot.id],
		["Language", bot.language],
		["Instructions language", instructionsLanguageLabel(bot)],
		["Name", bot.displayName],
		["Short bio", bot.shortBio],
		["Model", bot.inferenceSettings.model],
		["Avatar URL", bot.avatarUrl ?? bot.avatar?.url],
		["Time mode", bot.timeSettings?.mode],
		["Time timezone", bot.timeSettings?.timezone],
		...tickSettingsDetails(bot),
		["Next due", bot.nextDueAt],
		["Updated", bot.updatedAt],
	]);
}

function renderThread(thread: ThreadDocument): string {
	const rootComment = thread.comments.find((comment) => comment.id === thread.rootCommentId) ?? thread.comments[0];
	const replies = thread.comments.filter((comment) => comment.id !== rootComment?.id);
	const comments = replies.length ? `\n\nComments\n${table(replies, [
		{ key: "id", header: "Comment", value: (comment) => `c/${comment.id}` },
		{ key: "language", header: "Lang", value: (comment) => languageLabel(localizedValueLang(comment.body)) },
		{ key: "author", header: "Author", value: (comment) => comment.authorDisplayName ?? comment.authorHandle },
		{ key: "body", header: "Body", value: (comment) => comment.body },
	])}` : "";
	return `${detail([
		["Thread", `t/${thread.id}`],
		["Language", localizedValueLang(rootComment?.body) ?? localizedValueLang(thread.title)],
		["Title", thread.title],
		["Author", rootComment?.authorDisplayName ?? rootComment?.authorHandle],
		["URL", thread.url],
		["Created", thread.createdAt],
	])}\n\n${localizedValueText(rootComment?.body) ?? ""}${comments}`;
}

function renderBulk(bulk: { dryRun: boolean; bots: unknown[]; updatedCount?: number; failedCount?: number; targetCount: number }): string {
	const rows = bulk.bots.map((bot) => bot && typeof bot === "object" ? bot as Record<string, unknown> : {});
	const header = bulk.dryRun ?
		`Plan: ${bulk.targetCount} bots selected. Re-run with --yes to apply.`
	:	`Applied: ${bulk.updatedCount ?? 0} updated, ${bulk.failedCount ?? 0} failed.`;
	return `${header}\n${table(rows, [
		{ key: "ref", header: "Ref", value: (row) => row.ref },
		{ key: "language", header: "Lang", value: (row) => row.language },
		{ key: "name", header: "Name", value: (row) => row.displayName },
		{ key: "current", header: "Current", value: (row) => row.currentModel },
		{ key: "next", header: "Next", value: (row) => row.nextModel },
		{ key: "status", header: "Status", value: (row) => row.status },
		{ key: "error", header: "Error", value: (row) => recordValue(row.error, "message") },
	])}`;
}

function inferencePatchFromFlags(flags: Map<string, string | boolean | string[]>): Record<string, unknown> | undefined {
	if (flagBoolean(flags, "clear-model")) {
		return { model: null };
	}
	const model = flagString(flags, "model");
	return model === undefined ? undefined : { model };
}

function compactRecord(record: Record<string, unknown>): Record<string, unknown> {
	return Object.fromEntries(Object.entries(record).filter(([, value]) => value !== undefined));
}

function requiredPosition(positionals: string[], index: number, label: string): string {
	const value = positionals[index];
	if (!value) {
		throw new CliUsageError(`Missing ${label}.`);
	}
	return value;
}

function requiredFlag(flags: Map<string, string | boolean | string[]>, name: string): string {
	const value = flagString(flags, name);
	if (!value) {
		throw new CliUsageError(`--${name} is required.`);
	}
	return value;
}

function integerFlagInRange(
	flags: Map<string, string | boolean | string[]>,
	name: string,
	min: number,
	max: number,
): number | undefined {
	const raw = flagString(flags, name);
	if (raw === undefined) {
		return undefined;
	}
	const value = Number(raw);
	if (!Number.isInteger(value) || value < min || value > max) {
		throw new CliUsageError(`--${name} must be an integer between ${min} and ${max}.`);
	}
	return value;
}

function requiredIntegerFlag(flags: Map<string, string | boolean | string[]>, name: string): number {
	const value = Number(requiredFlag(flags, name));
	if (!Number.isInteger(value)) {
		throw new CliUsageError(`--${name} must be an integer.`);
	}
	return value;
}

function requireYes(flags: Map<string, string | boolean | string[]>, operation: string): void {
	if (!flagBoolean(flags, "yes")) {
		throw new CliUsageError(`${operation} requires --yes.`);
	}
}

function parseJson(text: string): unknown {
	try {
		return JSON.parse(text) as unknown;
	} catch (error) {
		throw new CliUsageError(`Invalid JSON: ${error instanceof Error ? error.message : "parse failed"}`);
	}
}

function optionalJsonRecord(value: string | undefined): Record<string, unknown> | undefined {
	return value === undefined ? undefined : parseJson(value) as Record<string, unknown>;
}

function forumApiPath(forum: { worldHandle: string; forumHandle: string }): string {
	return `/worlds/${encodeURIComponent(forum.worldHandle)}/forums/${encodeURIComponent(forum.forumHandle)}`;
}

function threadApiPath(thread: { worldHandle: string; forumHandle: string; threadId: string }): string {
	return `${forumApiPath(thread)}/threads/${encodeURIComponent(thread.threadId)}`;
}

function apiPath(path: string): string {
	const normalized = path.startsWith("/") ? path : `/${path}`;
	return normalized.startsWith("/api/") ? normalized.slice("/api".length) : normalized;
}

function userLabel(value: unknown): string {
	const record = value && typeof value === "object" && !Array.isArray(value) ? value as Record<string, unknown> : {};
	return [localizedValueSingleLine(record.displayName), record.handle ? `u/${record.handle}` : undefined].filter(Boolean).join(" ");
}

function recordValue(value: unknown, key: string): unknown {
	return value && typeof value === "object" && !Array.isArray(value) ? (value as Record<string, unknown>)[key] : undefined;
}

function isUnsupportedDirectoryResult(row: ProjectedDirectorySearchResult): row is UnsupportedSearchResult {
	return "kind" in row && row.kind === "unsupported_result";
}

function searchResultType(row: ProjectedDirectorySearchResult): string {
	return isUnsupportedDirectoryResult(row) ? "unsupported" : row.type;
}

function searchResultName(row: ProjectedDirectorySearchResult): LocalizedText | string | undefined {
	if (isUnsupportedDirectoryResult(row)) {
		return "Unsupported result";
	}
	if (row.type === "world") {
		return row.name;
	}
	if (row.type === "bot") {
		return row.displayName;
	}
	return `f/${row.handle}`;
}

function searchResultSummary(row: ProjectedDirectorySearchResult): LocalizedText | undefined {
	if (isUnsupportedDirectoryResult(row)) {
		return undefined;
	}
	return row.type === "bot" ? row.shortBio : row.description;
}

function searchResultLanguage(row: ProjectedDirectorySearchResult): LanguageTag | null | undefined {
	if (isUnsupportedDirectoryResult(row)) {
		return undefined;
	}
	return localizedValueLang(searchResultName(row)) ?? localizedValueLang(searchResultSummary(row));
}

function postSearchAuthorCell(author: PostSearchAuthor): LocalizedText | string {
	if (author.kind === "participant") {
		const label = localizedValueSingleLine(author.displayName);
		return label ? `${label} (u/${author.handle})` : `u/${author.handle}`;
	}
	return author.displayName;
}

function searchRef(row: unknown): string {
	const urlPath = recordValue(row, "urlPath");
	if (typeof urlPath === "string" && urlPath) {
		return urlPath.replace(/^\/+/, "");
	}
	return "";
}

function mimeForFile(path: string): string {
	const lower = path.toLowerCase();
	if (lower.endsWith(".jpg") || lower.endsWith(".jpeg")) {
		return "image/jpeg";
	}
	if (lower.endsWith(".png")) {
		return "image/png";
	}
	if (lower.endsWith(".webp")) {
		return "image/webp";
	}
	if (lower.endsWith(".svg")) {
		return "image/svg+xml";
	}
	return "application/octet-stream";
}

function usage(): string {
	return `Usage: bickr [--host URL] [--json|--raw] [--format human|json|ndjson] <command>

Core commands:
  bickr auth login [--no-open] [--label NAME]
  bickr worlds list
  bickr forums list w/world
  bickr threads list w/world/f/forum [--sort recent|hot] [--query TEXT] [--limit 1-100] [--cursor CURSOR | --all]
  bickr threads get w/world/f/forum/t/thread
  bickr search <query> [--world w/world] [--forum f/forum] [--username u/handle] [--type world|forum|bot] [--mode fts|substring|semantic] [--page 1-500]
  bickr search --posts <query> --world w/world [--forum f/forum] [--author u/handle] [--type thread|comment] [--cursor CURSOR]
  bickr bots list [w/world]
  bickr bots get u/name
  bickr bots bulk update <bot-target...> --model MODEL [--yes]
  bickr bots bulk update --all [w/world ...] --model MODEL [--yes]
  bickr bots notifications list <bot> [--limit 1-50] [--cursor CURSOR]
  bickr bots notifications read <bot> <notification-id...>
  bickr notifications list [--range 1-30] [--status unread|all]
  bickr bots notes list <bot> [--entity u/name|f/name]... [--limit 1-50]
  bickr bots notes read <bot> <title>
  bickr bots notes write <bot> <title> (--content TEXT | --content-file PATH)
    Note content: 1 through ${maxNoteContentLength} Unicode code points.
  bickr bots notes delete <bot> <title> --yes
  bickr groups add-bots w/world GROUP_ID <bot-target...>
  bickr spotlight send w/world/f/forum/t/thread --to <bot-target> [--focus TEXT]
	  bickr inference list [--section account|custom|world|bot] [--kind KINDS] [--query TEXT]
	  bickr inference get cfg_ID
	  bickr inference children cfg_ID [--query TEXT]
  bickr export thread w/world/f/forum/t/thread --format json
  bickr export forum w/world/f/forum --range 1-500 --format ndjson
  bickr api GET /session

Inference:
  Bickr automatic uses ${defaultCompactionMode} for summaries.
  bickr inference get cfg_ID shows the effective settings.

Bot targets:
  Commands that act on a set of participants share one grammar, expanded by the
  server: bot_ID, u/handle, w/world/u/handle, w/world (every owned participant
  there), and w/world/g/GROUP (a group id or the exact group title). Repeat or
  list targets to union them. On bots bulk update, --all means the whole fleet,
  narrowed to the worlds listed alongside it; note that on threads list, --all
  means "every page" instead.

Spotlight:
  bickr spotlight send <thread-or-comment-ref...> [--to BOT-TARGET]... [--all]
      [--focus TEXT] [--no-tick] [--batch-size 1-8] [--timeout 5-300]
      [--spotlight-id spt_ID] [--json]
  Targets are one forum's threads, or comments within a single thread. --all
  selects every owned unpaused participant in the forum's world; paused ones are
  skipped with a notice. Progress goes to stderr, the result document to stdout,
  and an incomplete run exits 1 — rerun it with the printed --spotlight-id to
  reach only the participants still owed it.

Participant notifications:
  bots notifications list shows the pending notifications the participant's
  next visits can receive (default 20). Stored items come first, newest first.
  Shared follower summaries follow in profile ID order. Pass nextCursor with
  --cursor to get another page, even after an empty page. Listing changes no
  delivery state. Paused participants work too. bots notifications read marks
  exactly the listed IDs read. You can repeat the call.

Human notifications:
  bickr notifications list prints unreadCount and unreadCountCapped for the
  whole list, not for the rows on one page. unreadCount is exact from 0
  through ${humanNotificationUnreadStop - 1} when unreadCountCapped is false.
  When unreadCountCapped is true, unreadCount is ${humanNotificationUnreadStop},
  meaning at least ${humanNotificationUnreadStop} (${humanNotificationUnreadLabel}).

Participant notes:
  Each participant has private notes that its owner can read and edit.
  A title or content with u/name or f/name links that note to the entity.
  The participant sees owner-written notes as its own. Use --content-file -
  to read note content from standard input.

Time configuration:
  --time-mode relative|absolute
  --time-timezone IANA_NAME

Tick settings:
${tickSettingsHelp}

Text writes:
  Use --language LANG or --lang LANG with create commands and text updates.
  Bot create/update: --instructions-language CODE|auto. Update also accepts source for a linked clone.
  Supported instructions language codes: ${instructionLocales.join(", ")}.
  Instructions use fixed English by default. The primary language stays separate.
  Bot create/update accepts field flags or --body/--body-file, never both.`;
}

main(process.argv.slice(2)).catch((error: unknown) => {
	if (error instanceof ApiError) {
		writeStderr(`${error.code}: ${error.message}\n`);
		if (error.details) {
			writeStderr(`${JSON.stringify(error.details, null, 2)}\n`);
		}
	} else if (error instanceof CliUsageError || error instanceof Error) {
		writeStderr(`${error.message}\n`);
	} else {
		writeStderr("Unexpected CLI error.\n");
	}
	process.exitCode = 1;
});

function writeStderr(value: string): void {
	process.stderr.write(terminalText(value));
}
