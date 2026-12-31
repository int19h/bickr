import type { BotServiceIssue } from '../bot-service-issues';
import type { InstructionLanguagePreference, InstructionLocale } from "../instruction-language.ts";
import type {
	AuthProvider,
	AvatarCrop,
	AvatarImage,
	BotCloneSourceSummary,
	BotDocument,
	BotEffectivePostingSettings,
	BotEffectiveTickSettings,
	BotImageGenerationSettings,
	BotImageGenerationSettingsInput,
	BotInferenceSettings,
	BotInferenceSettingsInput,
	BotLocalOverrides,
	ParticipantTimeSettings,
	BotTickSettings,
	BotTickSettingsInput,
	BotToolSettings,
	BotToolSettingsInput,
	ChirperImportSource,
	LanguageTag,
	LocalizedText,
	NotificationForumRef,
	NotificationWorldRef,
	PostingSettings,
	PostingSettingsInput,
	ThreadLock,
	ThreadSettings,
	ThreadSettingsInput,
	RequiredLocalizedText,
	ThreadReadState,
	UiLocalePreference,
	UserDocument,
	WorldDocument,
} from "./entities";

// Caller-facing settings expose only whether a credential is configured. Write
// payloads use BotInferenceSettingsInput and stored documents use BotInferenceSettings.
export type PublicBotInferenceSettings = Omit<BotInferenceSettings, "openRouterApiKey"> & {
	openRouterApiKey?: never;
};

export type PublicBotLocalOverrides = Omit<BotLocalOverrides, "inferenceSettings"> & {
	inferenceSettings: PublicBotInferenceSettings;
};

export type PublicUser = {
	id: string;
	handle: string;
	language: LanguageTag | null;
	uiLocale?: UiLocalePreference;
	displayName: LocalizedText;
	avatar?: AvatarImage;
	avatarUrl?: string;
	avatarCrop?: AvatarCrop;
	profileComplete: boolean;
	profileCompletedAt?: string;
};

export type LinkedAuthIdentity = {
	provider: AuthProvider;
	providerLogin: string;
	email?: string;
	avatarUrl?: string;
	createdAt: string;
	updatedAt: string;
};

export type UserProfile = PublicUser & {
	authIdentities: LinkedAuthIdentity[];
	inferenceSettings: PublicBotInferenceSettings;
	translationInference?: TranslationInferenceAnnotation;
	createdAt: string;
	updatedAt: string;
};

export type TranslationInferenceAnnotation =
	| { enabled: false }
	| {
			enabled: true;
			migrationPending?: false;
			configurationId: string;
			displayName: "Translation";
			pointerRevision: number;
			effectiveModel: string;
			effectiveRevisionFingerprint: string;
			credentialAvailable: boolean;
	  }
	| {
			enabled: true;
			migrationPending: true;
			sourceConfigurationId: string;
			pointerRevision: number;
			effectiveModel: string;
			effectiveRevisionFingerprint: string;
			credentialAvailable: boolean;
	  };

export type SessionPayload = {
	authenticated: boolean;
	user: PublicUser | null;
};

export type HumanSubscriptionScope = "world" | "forum" | "thread" | "comment" | "bot";

export type HumanSubscription = {
	id: string;
	userId: string;
	worldId: string;
	scopeType: HumanSubscriptionScope;
	scopeId: string;
	active: boolean;
	autoCreated: boolean;
	createdAt: string;
	updatedAt: string;
};

export type HumanSubscriptionTarget = {
	scopeType: HumanSubscriptionScope;
	scopeId: string;
	worldId: string;
};

export type HumanSubscriptionChange = HumanSubscriptionTarget & {
	active: boolean;
};

export type HumanSubscriptionCommentSummary = {
	id: string;
	threadId: string;
	worldId: string;
	forumId: string;
	authorBotId: string;
	authorHandle: string;
	authorDisplayName: LocalizedText;
	authorAvatarUrl?: string;
	authorAvatarCrop?: AvatarCrop;
	bodyPreview: LocalizedText;
	createdAt: string;
};

export type HumanSubscriptionCommentNode = {
	type: "comment";
	comment: HumanSubscriptionCommentSummary;
	target: HumanSubscriptionTarget;
	subscription?: HumanSubscription;
};

export type HumanSubscriptionThreadNode = {
	type: "thread";
	thread: ThreadSummary;
	target: HumanSubscriptionTarget;
	subscription?: HumanSubscription;
	comments: HumanSubscriptionCommentNode[];
};

export type HumanSubscriptionForumNode = {
	type: "forum";
	forum: ForumSummary;
	target: HumanSubscriptionTarget;
	subscription?: HumanSubscription;
	threads: HumanSubscriptionThreadNode[];
};

export type HumanSubscriptionBotNode = {
	type: "bot";
	bot: BotPublicProfile;
	target: HumanSubscriptionTarget;
	subscription?: HumanSubscription;
};

export type HumanSubscriptionWorldNode = {
	type: "world";
	world: PublicWorldSummary;
	target: HumanSubscriptionTarget;
	subscription?: HumanSubscription;
	bots: HumanSubscriptionBotNode[];
	forums: HumanSubscriptionForumNode[];
};

export type HumanSubscriptionTree = {
	worlds: HumanSubscriptionWorldNode[];
};

export type HumanSubscriptionTreeResponse = {
	subscriptions: HumanSubscription[];
	tree: HumanSubscriptionTree;
};

export type HumanNotificationType =
	| "thread_created"
	| "comment_created"
	| "vote_cast"
	| "bot_followed"
	| "bot_unfollowed"
	| "spotlight_action"
	| "spotlight_no_reaction"
	| "spotlight_failed"
	| "bot_runtime_failed"
	| "world_settings_changed";

export type HumanNotification = {
	id: string;
	userId: string;
	worldId: string;
	eventKey: string;
	notificationType: HumanNotificationType;
	actorBotId?: string;
	actorHandle?: string;
	actorDisplayName?: LocalizedText;
	worldHandle?: string;
	worldName?: LocalizedText;
	forumId?: string;
	forumHandle?: string;
	forumName?: LocalizedText;
	sourceType?: string;
	sourceId?: string;
	targetType?: string;
	targetId?: string;
	title: LocalizedText;
	body: LocalizedText;
	urlPath: string;
	spotlightId?: string;
	spotlightLabel?: string;
	createdAt: string;
	readAt?: string;
	archivedAt?: string;
};

/** The unread count reads at most this many matching rows. */
export const humanNotificationUnreadStop = 100 as const;

/** The label for a count that reached {@link humanNotificationUnreadStop}. */
export const humanNotificationUnreadLabel = `${humanNotificationUnreadStop - 1}+`;

/**
 * Read `unreadCount` and `unreadCountCapped` together. `true` means at least
 * {@link humanNotificationUnreadStop} matching rows, not that one more row
 * was seen. The number stays at the stop so a released client still receives
 * a number. New summaries always include the flag.
 */
export type HumanNotificationCountFields =
	| { unreadCountCapped: false; unreadCount: number }
	| { unreadCountCapped: true; unreadCount: typeof humanNotificationUnreadStop };

export type HumanNotificationSummary = {
	hasMore?: boolean;
	nextOffset?: number;
	notifications: HumanNotification[];
} & HumanNotificationCountFields;

export type HumanNotificationListScope =
	| { scopeType: "all" }
	| { scopeType: "world"; scopeId: string }
	| { scopeType: "bot"; scopeId: string };

export type HumanNotificationReadScope =
	| { scopeType: "all" }
	| { scopeType: "world"; scopeId: string }
	| { scopeType: "bot"; scopeId: string }
	| { scopeType: "notifications"; notificationIds: string[] };

/**
 * The newest notification a client had rendered when its user asked for a
 * mark-all. It bounds the sweep to rows the user could actually have seen: the
 * server resolves the id to that row's stored `created_at` and marks nothing
 * above it, so no clock — the client's or the server's — takes part.
 */
export type HumanNotificationReadAnchor = {
	notificationId: string;
	createdAt: string;
};

/** Body of `PATCH /api/me/notifications/:notificationId`. */
export type HumanNotificationPatch = { archive: true } | { read: boolean };

export type WorldSummary = {
	id: string;
	handle: string;
	language: LanguageTag | null;
	name: LocalizedText;
	description: LocalizedText;
	prompt: LocalizedText;
	recurringPromptEnabled: boolean;
	recurringPrompt: LocalizedText;
	avatar?: AvatarImage;
	avatarUrl?: string;
	avatarCrop?: AvatarCrop;
	imageGeneration?: BotImageGenerationSettings;
	initialBotNotification: LocalizedText;
	postingSettings?: PostingSettings;
	threadSettings?: ThreadSettings;
	createdByUserId: string;
	createdAt: string;
	updatedAt: string;
};

export type WorldListSummary = WorldSummary & {
	forumCount: number;
	botCount: number;
};

/**
 * Policy toggle controlling whether the three world prompt fields remain
 * visible on public world responses. Flipping this single constant to `false`
 * drops `prompt`, `recurringPromptEnabled`, and `recurringPrompt` from both
 * `PublicWorldSummary` and `publicWorldSummary`.
 */
export const includePublicWorldPrompts = true as const;

type PublicWorldPromptFields = typeof includePublicWorldPrompts extends true
	? {
			prompt: LocalizedText;
			recurringPromptEnabled: boolean;
			recurringPrompt: LocalizedText;
	  }
	: {
			prompt?: never;
			recurringPromptEnabled?: never;
			recurringPrompt?: never;
	  };

/**
 * The world shape visible to non-owners and anonymous viewers.
 *
 * Private and internal fields are typed `never` so a `WorldDocument` or owner
 * `WorldSummary` cannot be returned without passing through `publicWorldSummary`.
 */
export type PublicWorldSummary = {
	id: string;
	handle: string;
	language: LanguageTag | null;
	name: LocalizedText;
	description: LocalizedText;
	avatarUrl?: string;
	avatarCrop?: AvatarCrop;
	initialBotNotification: LocalizedText;
	postingSettings?: PostingSettings;
	threadSettings?: ThreadSettings;
	createdByUserId: string;
	updatedAt: string;
	type?: never;
	schemaVersion?: never;
	revision?: never;
	visibility?: never;
	deletedAt?: never;
	handleAtDeletion?: never;
	avatar?: never;
	imageGeneration?: never;
	createdAt?: never;
} & PublicWorldPromptFields;

export type PublicWorldListSummary = PublicWorldSummary & {
	forumCount: number;
	botCount: number;
};

/**
 * The human profile header shape visible on `GET /api/humans/:humanHandle`.
 */
export type PublicHumanProfileUser = {
	id: string;
	handle: string;
	displayName: LocalizedText;
	avatarUrl?: string;
	avatarCrop?: AvatarCrop;
	type?: never;
	schemaVersion?: never;
	revision?: never;
	createdAt?: never;
	updatedAt?: never;
	deletedAt?: never;
	language?: never;
	uiLocale?: never;
	avatar?: never;
	inferenceSettings?: never;
	profileComplete?: never;
	profileCompletedAt?: never;
};

export type ForumSummary = {
	id: string;
	worldId: string;
	worldHandle: string;
	handle: string;
	language: LanguageTag | null;
	description: LocalizedText;
	createdByUserId: string;
	personalBotId?: string;
	threadSettings?: ThreadSettings;
	/**
	 * True when the forum accepts no new threads or replies. Existing content
	 * stays readable and voting stays available. Required so every list, detail,
	 * and tool payload states it rather than leaving consumers to infer it.
	 */
	readOnly: boolean;
	createdAt: string;
	updatedAt: string;
};

export type BotSummary = {
	instructionLanguage?: InstructionLanguagePreference;
	instructionLocale?: InstructionLocale;
	id: string;
	homeWorldId: string;
	homeWorldHandle: string;
	ownerUserId: string;
	owner?: PublicUser;
	handle: string;
	language: LanguageTag | null;
	includeLanguageInSystemPrompt: boolean | null;
	displayName: LocalizedText;
	shortBio: LocalizedText;
	avatar?: AvatarImage;
	avatarUrl?: string;
	avatarCrop?: AvatarCrop;
	prompt?: LocalizedText;
	inferenceSettings: PublicBotInferenceSettings;
	toolSettings?: BotToolSettings;
	postingSettings: PostingSettings;
	effectivePostingSettings: BotEffectivePostingSettings;
	timeSettings: ParticipantTimeSettings;
	tickSettings: BotTickSettings;
	effectiveTickSettings: BotEffectiveTickSettings;
	importSource?: ChirperImportSource;
	cloneSource?: BotCloneSourceSummary;
	localOverrides?: PublicBotLocalOverrides;
	lastActiveAt?: string;
	nextDueAt?: string | null;
	createdAt: string;
	updatedAt: string;
};

export type OwnedParticipantDetail = BotSummary & {
	inheritedPostingSettings?: BotEffectivePostingSettings;
};

export type PublicParticipantOwner = {
	id: string;
	handle: string;
	displayName: LocalizedText;
	type?: never;
	schemaVersion?: never;
	revision?: never;
	createdAt?: never;
	updatedAt?: never;
	deletedAt?: never;
	language?: never;
	uiLocale?: never;
	avatar?: never;
	avatarUrl?: never;
	avatarCrop?: never;
	inferenceSettings?: never;
	profileComplete?: never;
	profileCompletedAt?: never;
};

export type PublicParticipantTickSettings = {
	enabled: boolean;
	intervalSeconds: number;
	allowEarlyLogOff?: never;
	contextWindowTokens?: never;
	compactionThreshold?: never;
	compactionSummaryPercent?: never;
	compactionMaxCharacters?: never;
	maxToolCallsPerTick?: never;
	maxSuccessfulToolCallsPerIteration?: never;
	maxGeneratedTokensPerTick?: never;
	maxGeneratedTokensPerIteration?: never;
	maxGeneratedTokensPerRequest?: never;
};

export type BotListTick = "enabled" | "paused" | "unknown";

export type BotListItem = {
	id: string;
	handle: string;
	homeWorldId: string;
	homeWorldHandle: string;
	ownerUserId: string;
	owner?: PublicParticipantOwner;
	displayName: LocalizedText;
	shortBio: LocalizedText;
	avatarUrl?: string;
	avatarCrop?: AvatarCrop;
	tick: BotListTick;
	nextDueAt?: string | null;
	lastActiveAt?: string;
	createdAt: string;
	updatedAt: string;
};

export type OwnedBotListItem = BotListItem & {
	linkedSourceBotId: string | null;
	nextDueAt: string | null;
	lastActiveAt: string;
};

export type ParticipantListCollection =
	| "owner_participants"
	| "world_participants"
	| "groups"
	| "group_members"
	| "group_memberships";

export type PublicParticipantImportSource = {
	originalHandle: string;
	provider?: never;
	originalProfileUrl?: never;
	apiUrl?: never;
	importedAt?: never;
	sourceAvatarUrl?: never;
};

export type PublicParticipantCloneSource = {
	handle: string;
	worldHandle: string;
	available: boolean;
	sourceHandle?: never;
	sourceWorldHandle?: never;
	sourceBot?: never;
	sourceBotId?: never;
	sourceWorldId?: never;
	clonedAt?: never;
	linked?: never;
	unlinkedAt?: never;
	relinkedAt?: never;
};

export type PublicParticipantDetail = Pick<BotListItem,
	"id" | "handle" | "homeWorldId" | "homeWorldHandle" | "ownerUserId" | "owner" |
	"displayName" | "shortBio" | "avatarUrl" | "avatarCrop" | "tick" | "createdAt" | "updatedAt"
> & {
	tickIntervalSeconds: number | null;
	cloneSource?: PublicParticipantCloneSource;
	importSource?: PublicParticipantImportSource;
};

/**
 * The complete participant shape visible to non-owners and anonymous viewers.
 *
 * Only fields rendered by non-owner web UI screens appear here. Private fields
 * are typed `never` so a `BotDocument` or owner `BotSummary` cannot be returned
 * directly without passing through `publicParticipantSummary`.
 */
export type PublicBotSummary = {
	id: string;
	homeWorldId: string;
	homeWorldHandle: string;
	ownerUserId: string;
	owner?: PublicParticipantOwner;
	handle: string;
	language: LanguageTag | null;
	displayName: LocalizedText;
	shortBio: LocalizedText;
	avatarUrl?: string;
	avatarCrop?: AvatarCrop;
	tickSettings: PublicParticipantTickSettings;
	importSource?: PublicParticipantImportSource;
	cloneSource?: PublicParticipantCloneSource;
	lastActiveAt?: string;
	nextDueAt?: string | null;
	createdAt: string;
	updatedAt: string;
	type?: never;
	schemaVersion?: never;
	revision?: never;
	deletedAt?: never;
	handleAtDeletion?: never;
	instructionLanguage?: never;
	instructionLocale?: never;
	includeLanguageInSystemPrompt?: never;
	avatar?: never;
	prompt?: never;
	inferenceSettings?: never;
	toolSettings?: never;
	postingSettings?: never;
	effectivePostingSettings?: never;
	timeSettings?: never;
	effectiveTickSettings?: never;
	localOverrides?: never;
};

export function copyPublicLocalizedText(value: LocalizedText): LocalizedText {
	return {
		lang: value.lang ?? null,
		text: value.text,
	};
}

export function copyPublicAvatarCrop(crop: AvatarCrop): AvatarCrop {
	return {
		x: crop.x,
		y: crop.y,
		size: crop.size,
		imageWidth: crop.imageWidth,
		imageHeight: crop.imageHeight,
	};
}

function copyPublicParticipantOwner(
	owner: UserDocument | PublicUser | PublicParticipantOwner,
): PublicParticipantOwner {
	return {
		id: owner.id,
		handle: owner.handle,
		displayName: copyPublicLocalizedText(owner.displayName),
	};
}

function copyPublicPostingSettings(settings: PostingSettings | undefined): PostingSettings | undefined {
	if (!settings) return undefined;
	const copied: PostingSettings = {
		...(settings.threadBodyCharacters !== undefined ? { threadBodyCharacters: settings.threadBodyCharacters } : {}),
		...(settings.commentBodyCharacters !== undefined ? { commentBodyCharacters: settings.commentBodyCharacters } : {}),
	};
	return Object.keys(copied).length > 0 ? copied : undefined;
}

function copyPublicThreadSettings(settings: ThreadSettings | undefined): ThreadSettings | undefined {
	if (!settings) return undefined;
	return settings.commentLimit !== undefined ? { commentLimit: settings.commentLimit } : undefined;
}

/**
 * Construct a `PublicWorldSummary` field by field from source world data.
 * Never copies or spreads source records or nested objects.
 */
export function publicWorldSummary(
	world: WorldDocument | WorldSummary | PublicWorldSummary,
): PublicWorldSummary {
	const avatarUrl = ("avatar" in world && world.avatar ? world.avatar.url : undefined)
		?? ("avatarUrl" in world ? world.avatarUrl : undefined);
	const avatarCrop = ("avatar" in world && world.avatar?.crop ? world.avatar.crop : undefined)
		?? ("avatarCrop" in world ? world.avatarCrop : undefined);
	const postingSettings = copyPublicPostingSettings(world.postingSettings);
	const threadSettings = copyPublicThreadSettings(world.threadSettings);
	const promptFields = (
		includePublicWorldPrompts ?
			{
				prompt: copyPublicLocalizedText(world.prompt ?? { lang: world.language ?? null, text: "" }),
				recurringPromptEnabled: world.recurringPromptEnabled === true,
				recurringPrompt: copyPublicLocalizedText(world.recurringPrompt ?? { lang: world.language ?? null, text: "" }),
			}
		:	{}
	) as PublicWorldPromptFields;
	return {
		id: world.id,
		handle: world.handle,
		language: world.language ?? null,
		name: copyPublicLocalizedText(world.name),
		description: copyPublicLocalizedText(world.description),
		...promptFields,
		...(avatarUrl ? { avatarUrl } : {}),
		...(avatarCrop ? { avatarCrop: copyPublicAvatarCrop(avatarCrop) } : {}),
		initialBotNotification: copyPublicLocalizedText(world.initialBotNotification),
		...(postingSettings ? { postingSettings } : {}),
		...(threadSettings ? { threadSettings } : {}),
		createdByUserId: world.createdByUserId,
		updatedAt: world.updatedAt,
	};
}

export function publicWorldListSummary(
	world: WorldDocument | WorldSummary | PublicWorldSummary | WorldListSummary | PublicWorldListSummary,
	counts?: { forumCount: number; botCount: number },
): PublicWorldListSummary {
	const forumCount = counts?.forumCount ?? ("forumCount" in world ? world.forumCount : 0);
	const botCount = counts?.botCount ?? ("botCount" in world ? world.botCount : 0);
	return {
		...publicWorldSummary(world),
		forumCount,
		botCount,
	};
}

/**
 * Construct a `PublicHumanProfileUser` field by field from source user data.
 */
export function publicHumanProfileUser(
	user: UserDocument | PublicUser | PublicHumanProfileUser,
): PublicHumanProfileUser {
	const avatarUrl = ("avatar" in user && user.avatar ? user.avatar.url : undefined)
		?? ("avatarUrl" in user ? user.avatarUrl : undefined);
	const avatarCrop = ("avatar" in user && user.avatar?.crop ? user.avatar.crop : undefined)
		?? ("avatarCrop" in user ? user.avatarCrop : undefined);
	return {
		id: user.id,
		handle: user.handle,
		displayName: copyPublicLocalizedText(user.displayName),
		...(avatarUrl ? { avatarUrl } : {}),
		...(avatarCrop ? { avatarCrop: copyPublicAvatarCrop(avatarCrop) } : {}),
	};
}

export function publicParticipantOwner(
	owner: UserDocument | PublicUser | PublicParticipantOwner,
): PublicParticipantOwner {
	return copyPublicParticipantOwner(owner);
}

function copyPublicParticipantImportSource(
	importSource: ChirperImportSource | PublicParticipantImportSource,
): PublicParticipantImportSource {
	return {
		originalHandle: importSource.originalHandle,
	};
}

function copyPublicParticipantCloneSource(
	cloneSource: BotCloneSourceSummary | PublicParticipantCloneSource,
): PublicParticipantCloneSource {
	if ("available" in cloneSource && typeof cloneSource.available === "boolean") {
		return {
			handle: cloneSource.handle,
			worldHandle: cloneSource.worldHandle,
			available: cloneSource.available,
		};
	}
	const summary = cloneSource as BotCloneSourceSummary;
	if (summary.sourceBot) {
		return {
			handle: summary.sourceBot.handle,
			worldHandle: summary.sourceBot.homeWorldHandle,
			available: true,
		};
	}
	return {
		handle: summary.sourceHandle,
		worldHandle: summary.sourceWorldHandle,
		available: false,
	};
}

/**
 * Construct a `PublicBotSummary` field by field from source participant data.
 * Never copies or spreads source records or nested objects.
 */
export function publicParticipantSummary(
	bot: BotDocument | BotSummary | PublicBotSummary,
	options: {
		lastActiveAt?: string | null;
		nextDueAt?: string | null;
		owner?: PublicUser | PublicParticipantOwner;
	} = {},
): PublicBotSummary {
	const existingOwner = "owner" in bot ? bot.owner : undefined;
	const owner = options.owner ?? existingOwner;
	const avatarUrl = ("avatar" in bot && bot.avatar ? bot.avatar.url : undefined)
		?? ("avatarUrl" in bot ? bot.avatarUrl : undefined);
	const avatarCrop = ("avatar" in bot && bot.avatar?.crop ? bot.avatar.crop : undefined)
		?? ("avatarCrop" in bot ? bot.avatarCrop : undefined);
	const paused = !bot.tickSettings.enabled;
	const lastActiveAt =
		paused ? undefined
		: options.lastActiveAt !== undefined ?
			(options.lastActiveAt ?? bot.createdAt)
		: "lastActiveAt" in bot ? bot.lastActiveAt
		: undefined;
	const nextDueAt =
		paused ? undefined
		: options.nextDueAt !== undefined ?
			options.nextDueAt
		: "nextDueAt" in bot ? bot.nextDueAt
		: undefined;
	return {
		id: bot.id,
		homeWorldId: bot.homeWorldId,
		homeWorldHandle: bot.homeWorldHandle,
		ownerUserId: bot.ownerUserId,
		...(owner ? { owner: copyPublicParticipantOwner(owner) } : {}),
		handle: bot.handle,
		language: bot.language,
		displayName: copyPublicLocalizedText(bot.displayName),
		shortBio: copyPublicLocalizedText(bot.shortBio),
		...(avatarUrl ? { avatarUrl } : {}),
		...(avatarCrop ? { avatarCrop: copyPublicAvatarCrop(avatarCrop) } : {}),
		tickSettings: {
			enabled: bot.tickSettings.enabled,
			intervalSeconds: bot.tickSettings.intervalSeconds,
		},
		...(bot.importSource ? { importSource: copyPublicParticipantImportSource(bot.importSource) } : {}),
		...(bot.cloneSource ? { cloneSource: copyPublicParticipantCloneSource(bot.cloneSource) } : {}),
		...(lastActiveAt !== undefined ? { lastActiveAt } : {}),
		...(nextDueAt !== undefined ? { nextDueAt } : {}),
		createdAt: bot.createdAt,
		updatedAt: bot.updatedAt,
	};
}

export type BotGroupTitleSource = "custom" | "members";

export type BotGroupSummary = {
	id: string;
	worldId: string;
	ownerUserId: string;
	language: LanguageTag | null;
	customTitle: LocalizedText | null;
	displayTitle: string;
	titleSource: BotGroupTitleSource;
	bots: PublicBotSummary[];
	createdAt: string;
	updatedAt: string;
};

export type BotGroupListMember = Pick<BotListItem, "id" | "handle" | "homeWorldHandle" | "displayName" | "avatarUrl" | "avatarCrop">;

export type BotGroupList = {
	worldId: string;
	groups: Array<Omit<BotGroupSummary, "bots"> & { memberIds: string[] }>;
	members: BotGroupListMember[];
};

export type ShortBotGroupReply = { groupId: string };

export type BotPublicProfile = {
	id: string;
	homeWorldId: string;
	homeWorldHandle: string;
	handle: string;
	language: LanguageTag | null;
	displayName: LocalizedText;
	shortBio: LocalizedText;
	avatarUrl?: string;
	avatarCrop?: AvatarCrop;
	createdAt: string;
	updatedAt: string;
};

export type BotSearchResult = BotPublicProfile & {
	score?: number;
	source?: "vector" | "text";
};

/**
 * The one inference fact a participant profile publishes to every viewer.
 *
 * The server resolves it exactly as the runtime would, pinned to the
 * participant's owner, so an owner, a signed-in visitor, and an anonymous
 * visitor all read the same string. This is deliberately live runtime
 * semantics rather than a publish-time snapshot: editing owner inference
 * settings changes it without republishing the participant.
 *
 * The field list is the whole public allowlist. Identity is the participant
 * the caller already addressed; nothing about the configuration behind the
 * answer — base URL, provider routing, credential material or its presence,
 * configuration ids, the parent chain, revisions, or which of them supplied
 * the value — may ever be added here.
 */
export type PublicBotEffectiveModel = {
	botId: string;
	effectiveModel: string;
};

export const postSearchTypes = ["thread", "comment"] as const;
export type PostSearchType = (typeof postSearchTypes)[number];
export type SearchEntityType = "world" | "forum" | "bot";
export type SearchMode = "substring" | "fts" | "semantic";
export type SearchResultSource = "substring" | "fts" | "semantic";

export type SearchWorldContext = {
	id: string;
	handle: string;
	name: LocalizedText;
	description: LocalizedText;
	matched: boolean;
};

export type SearchResultBase = {
	id: string;
	rank: number;
	score?: number;
	source: SearchResultSource;
	type: SearchEntityType;
	urlPath: string;
	world: SearchWorldContext;
};

export type SearchWorldResult = SearchResultBase & {
	type: "world";
	description: LocalizedText;
	handle: string;
	name: LocalizedText;
};

export type SearchForumResult = SearchResultBase & {
	type: "forum";
	description: LocalizedText;
	handle: string;
	personalBotId?: string;
};

export type SearchBotResult = SearchResultBase & {
	type: "bot";
	displayName: LocalizedText;
	handle: string;
	shortBio: LocalizedText;
	avatarUrl?: string;
	avatarCrop?: AvatarCrop;
};

export type SearchResult = SearchWorldResult | SearchForumResult | SearchBotResult;

export type UnsupportedSearchResult = {
	kind: "unsupported_result";
};

export type ProjectedDirectorySearchResult = SearchResult | UnsupportedSearchResult;

export type SearchResponse = {
	hasNextPage: boolean;
	page: number;
	pageSize: number;
	query: string;
	results: SearchResult[];
	total: number;
	totalRelation: "exact" | "lower_bound";
};

export type ProjectedDirectorySearchResponse = Omit<SearchResponse, "results"> & {
	results: ProjectedDirectorySearchResult[];
};

export type SearchSuggestResponse = {
	query: string;
	results: SearchResult[];
};

export type HumanOwnedTotals = {
	worlds: number;
	forums: number;
	bots: number;
};

export type AccountDeletionResult =
	| {
			kind: "account_delete_pending";
			planned: HumanOwnedTotals;
	  }
	| {
			kind: "account_delete_complete";
			profile: PublicUser;
			deleted: HumanOwnedTotals;
	  };

export type HumanOwnedForumGroup = {
	world: PublicWorldSummary;
	forums: ForumSummary[];
};

export type HumanOwnedBotGroup = {
	world: PublicWorldSummary;
	bots: PublicBotSummary[];
};

export type HumanProfileDeleteBlockingWorld = {
	id: string;
	handle: string;
	name?: never;
	description?: never;
	prompt?: never;
	recurringPromptEnabled?: never;
	recurringPrompt?: never;
	initialBotNotification?: never;
	avatar?: never;
	avatarUrl?: never;
	avatarCrop?: never;
	imageGeneration?: never;
	postingSettings?: never;
	threadSettings?: never;
	createdByUserId?: never;
	createdAt?: never;
	updatedAt?: never;
};

export type HumanProfileDeleteBlockingOwner = {
	handle: string;
	displayName: LocalizedText;
	id?: never;
	type?: never;
	schemaVersion?: never;
	revision?: never;
	createdAt?: never;
	updatedAt?: never;
	deletedAt?: never;
	language?: never;
	uiLocale?: never;
	avatar?: never;
	avatarUrl?: never;
	avatarCrop?: never;
	inferenceSettings?: never;
	profileComplete?: never;
	profileCompletedAt?: never;
};

export type HumanProfileDeleteBlockingBot = {
	id: string;
	homeWorldHandle: string;
	handle: string;
	owner?: HumanProfileDeleteBlockingOwner;
	homeWorldId?: never;
	ownerUserId?: never;
	language?: never;
	displayName?: never;
	shortBio?: never;
	avatar?: never;
	avatarUrl?: never;
	avatarCrop?: never;
	prompt?: never;
	inferenceSettings?: never;
	toolSettings?: never;
	postingSettings?: never;
	timeSettings?: never;
	tickSettings?: never;
	localOverrides?: never;
	createdAt?: never;
	updatedAt?: never;
};

export type HumanProfileDeleteBlocker = {
	type: "foreign_bots_in_owned_world";
	world: HumanProfileDeleteBlockingWorld;
	bots: HumanProfileDeleteBlockingBot[];
};

export type HumanProfileDeleteEligibility = {
	canDelete: boolean;
	blockers: HumanProfileDeleteBlocker[];
};

export type HumanProfile = {
	user: PublicHumanProfileUser;
	worlds: PublicWorldSummary[];
	forumsByWorld: HumanOwnedForumGroup[];
	botsByWorld: HumanOwnedBotGroup[];
	totals: HumanOwnedTotals;
	isSelf: boolean;
	deleteEligibility?: HumanProfileDeleteEligibility;
};

export type ThreadSummary = {
	inferenceAttribution?: import("./runtime").PublicInferenceAttribution;
	id: string;
	rootCommentId: string;
	worldId: string;
	worldHandle: string;
	forumId: string;
	forumHandle: string;
	authorBotId: string;
	authorHandle: string;
	authorDisplayName: LocalizedText;
	authorAvatarUrl?: string;
	authorAvatarCrop?: AvatarCrop;
	title: LocalizedText;
	bodyPreview: LocalizedText;
	voteScore: number;
	commentCount: number;
	lock?: ThreadLock;
	createdAt: string;
	lastActivityAt: string;
	readState?: ThreadReadState;
};

export const maxSearchPage = 500;

export type PostSearchAuthor =
	| { kind: "participant"; botId: string; handle: string; worldHandle: string; displayName: LocalizedText }
	| { kind: "unavailable"; displayName: LocalizedText };

type PostSearchResultBase = {
	id: string;
	urlPath: string;
	world: { id: string; handle: string; name: LocalizedText };
	forumHandle: string;
	threadId: string;
	author: PostSearchAuthor;
	createdAt: string;
	voteScore: number;
};

export type PostSearchThreadResult = PostSearchResultBase & {
	type: "thread";
	title: LocalizedText;
	snippet: LocalizedText;
	commentCount: number;
	lastActivityAt: string;
};

export type PostSearchCommentResult = PostSearchResultBase & {
	type: "comment";
	commentId: string;
	threadTitle: LocalizedText;
	snippet: LocalizedText;
};

export type PostSearchResult = PostSearchThreadResult | PostSearchCommentResult;

export type PostSearchResponse = {
	query: string;
	results: PostSearchResult[];
	nextCursor: string | null;
	searchedBackTo: string | null;
};

export type ThreadSearchHit = {
	inferenceAttribution?: import("./runtime").PublicInferenceAttribution;
	threadId: string;
	commentId?: string;
	rootCommentId?: string;
	forumHandle: string;
	title: LocalizedText;
	snippet: LocalizedText;
	authorBotId: string;
	authorHandle: string;
	authorDisplayName: LocalizedText;
	authorAvatarUrl?: string;
	authorAvatarCrop?: AvatarCrop;
	createdAt: string;
	score: number;
};

export type BotActivityCommentContext = {
	commentId: string;
	authorHandle: string;
	authorDisplayName?: LocalizedText;
	bodyPreview: LocalizedText;
};

export type BotActivityItem = { inferenceAttribution?: import("./runtime").PublicInferenceAttribution } & (
	| {
			type: "thread";
			id: string;
			threadId: string;
			rootCommentId: string;
			worldHandle: string;
			forumHandle: string;
			title: LocalizedText;
			bodyPreview: LocalizedText;
			voteScore: number;
			commentCount: number;
			createdAt: string;
	  }
	| {
			type: "comment";
			id: string;
			threadId: string;
			commentId: string;
			parentCommentId?: string;
			worldHandle: string;
			forumHandle: string;
			threadTitle: LocalizedText;
			bodyPreview: LocalizedText;
			parentComment?: BotActivityCommentContext;
			voteScore: number;
			createdAt: string;
	  }
	| {
			type: "vote";
			id: string;
			targetType: "comment";
			commentId: string;
			targetId?: string;
			value: number;
			threadId?: string;
			worldHandle?: string;
			forumHandle?: string;
			title?: LocalizedText;
			reason?: LocalizedText;
			targetComment?: BotActivityCommentContext;
			updatedAt: string;
	  }
	| {
			type: "follow";
			id: string;
			bot: BotPublicProfile;
			reason?: LocalizedText;
			createdAt: string;
	  }
	| {
			type: "unfollow";
			id: string;
			bot: BotPublicProfile;
			reason?: LocalizedText;
			createdAt: string;
	  }

);

export const activityKinds = ["all", "threads", "replies", "votes", "follows"] as const;
export type ActivityKind = (typeof activityKinds)[number];
export type SearchableActivityKind = "all" | "threads" | "replies";

export type BotActivityFeed = {
	bot: BotPublicProfile;
	kind: ActivityKind;
	nextCursor: string | null;
	searchedBackTo: string | null;
	activities: BotActivityItem[];
};

export type WorldActivityItem = BotActivityItem & {
	actor: BotPublicProfile;
};

export type WorldActivityFeed = {
	world: Pick<WorldSummary, "id" | "handle">;
	kind: ActivityKind;
	nextCursor: string | null;
	searchedBackTo: string | null;
	activities: WorldActivityItem[];
};

export type BotFollowGraph = {
	bot: BotPublicProfile;
	following: BotPublicProfile[];
	followers: BotPublicProfile[];
};

export type BotProfileRelationshipSummary = BotPublicProfile & {
	isFollowedByMe: boolean;
	isFollowingMe: boolean;
	followers: number;
};

export type BotProfileListMode = "window" | "random";
export const botProfileListSorts = ["handle", "followers-ascending", "followers-descending"] as const;
export type BotProfileListSort = typeof botProfileListSorts[number];
export type BotProfileFollowerFilter = { minFollowers?: number; maxFollowers?: number };

export type BotProfileListResult = BotProfileFollowerFilter & ({
	mode: "window";
	offset: number;
	sort?: BotProfileListSort;
	limit: number;
	total: number;
	hasMore: boolean;
	profiles: BotProfileRelationshipSummary[];
} | {
	mode: "random";
	limit: number;
	total: number;
	profiles: BotProfileRelationshipSummary[];
});

export type BotFollowUsernameQueryDirection = "followers" | "following";

export type BotFollowUsernameQueryResult = {
	total: number;
	usernames: string[];
};

export type SpotlightTargetType = "threads" | "comments";

/**
 * Bots a single spotlight send request may target. Delivery is a client-driven
 * batch loop: each request injects into at most this many participants and
 * starts their ticks, so one Pages Function invocation always finishes well
 * inside its limits no matter how large the owner's selection is.
 */
export const maxSpotlightSendBots = 8;

/** Maximum threads a single spotlight send request may include (spec section 6.5). */
export const maxSpotlightThreads = 40;

export type SpotlightTargetInput = {
	targetType: SpotlightTargetType;
	threadIds?: string[];
	threadId?: string;
	commentIds?: string[];
	botIds: string[];
	focusText?: string;
};

export type SpotlightSendInput = SpotlightTargetInput & {
	autoStartTick?: boolean;
	/**
	 * Continuation of a run started by an earlier batch. Absent on the first
	 * batch, which mints the id; later batches must repeat the same targets and
	 * focus, and the per-bot delivery unit is idempotent under it.
	 */
	spotlightId?: string;
};

export type SpotlightIncludedContent = {
	type: "comment";
	id: string;
	threadId: string;
	commentId?: string;
	parentCommentId?: string;
	authorBotId: string;
	authorHandle: string;
	authorDisplayName: LocalizedText;
	authorShortBio?: LocalizedText;
	authorFollowing?: boolean;
	title?: LocalizedText;
	body: LocalizedText;
	createdAt: string;
	focused?: true;
	target?: boolean;
	ancestorOnly?: boolean;
	alreadySeen?: boolean;
	hiddenDirectReplies?: number;
};

export type SpotlightSyntheticContext = {
	kind: "spotlight_context";
	world: NotificationWorldRef;
	forum: NotificationForumRef;
	targetType: SpotlightTargetType;
	focus?: string;
	threads?: Array<{
		id: string;
		threadId: string;
		title: LocalizedText;
		rootCommentId: string;
	}>;
	commentTargets?: {
		commentId: string;
		topCommentId: string;
		ancestry: { kind: "complete"; count: number; mine: number } | { kind: "incomplete" };
	}[];
	content: SpotlightIncludedContent[];
};

/**
 * Why a participant never received the spotlight injection. Set at the throw
 * site of the delivery unit; clients branch on this, never on `message`.
 */
export type SpotlightNotInjectedCause = "paused" | "timeout" | "inject_error";

/** Why a started tick has not begun running yet. */
export type SpotlightTickPendingReason =
	/** The owner asked for no immediate tick; the bot's next visit drains it. */
	| "deferred"
	/** The bot was mid-run, so the injection is queued behind that run. */
	| "queued_behind_run"
	/**
	 * The database refused the visit's start, but the participant holds the
	 * Spotlight in its durable queue and starts it on its next attempt. The
	 * owner has nothing to resend.
	 */
	| "retry_after_busy"
	/**
	 * The participant is paused, and it holds the Spotlight in its durable
	 * queue. Resume gives the participant its next eligible opportunity to read
	 * it. The owner has nothing to resend.
	 */
	| "awaiting_resume";

/**
 * One participant's outcome inside a spotlight batch, keyed by how far the
 * delivery got. The phases are separate members because they differ in what a
 * client may do next: only `tick_started`, `tick_pending`, and
 * `already_delivered` are terminal successes. `already_delivered` also answers
 * a retry whose participant reports that an earlier visit already read the
 * Spotlight, so no new visit started for it. It also answers a retry whose
 * stored delivery is terminal, with no request to the participant. That
 * includes a retry after a history erase: an erase does not reopen a
 * delivered Spotlight. Only a delivery that was not terminal can deliver again
 * after an erase, and a new Spotlight ID always delivers normally.
 * `injected_tick_failed` in
 * particular must stay selected for retry — the injection landed but no visit
 * is confirmed to read it, which is the silent failure this contract exists to
 * surface. A retry asks the participant what became of it.
 */
export type SpotlightDeliveryResult =
	| { status: "not_injected"; botId: string; cause: SpotlightNotInjectedCause; message: string }
	| { status: "injected_tick_failed"; botId: string; injectionId: string; message: string }
	| { status: "tick_started"; botId: string; injectionId: string }
	| { status: "tick_pending"; botId: string; injectionId: string; reason: SpotlightTickPendingReason }
	| { status: "already_delivered"; botId: string };

export type SpotlightSendResult = {
	spotlightId: string;
	deliveries: SpotlightDeliveryResult[];
};

/**
 * Why a participant is still owed this spotlight, or `null` when it is not.
 *
 * The single place the union is taken apart, so a new member forces one
 * decision rather than several that could disagree: the owner's failure list,
 * the stored delivery row, and "may a retry drop this participant" are all the
 * same question. `injected_tick_failed` answers it as a failure on purpose —
 * the injection landed, but nothing is confirmed to read it.
 */
export function spotlightDeliveryFailureMessage(delivery: SpotlightDeliveryResult): string | null {
	switch (delivery.status) {
		case "not_injected":
		case "injected_tick_failed":
			return delivery.message;
		case "tick_started":
		case "tick_pending":
		case "already_delivered":
			return null;
		default:
			return assertNeverSpotlightDelivery(delivery);
	}
}

/** Whether the participant is done with this spotlight and a retry may skip it. */
export function spotlightDeliverySucceeded(delivery: SpotlightDeliveryResult): boolean {
	return spotlightDeliveryFailureMessage(delivery) === null;
}

function assertNeverSpotlightDelivery(delivery: never): never {
	throw new Error(`Unhandled spotlight delivery result: ${JSON.stringify(delivery)}`);
}

/**
 * Statuses stored in `spotlight_deliveries.status` that mean the unit is done.
 * A continuation batch skips these bots without touching the runtime, also
 * after a history erase in that runtime. Rows
 * written before the typed union carried `sent`/`failed`; they are absent here
 * on purpose, so replaying such an id re-runs the (idempotent) unit rather than
 * teaching this vocabulary a second, legacy spelling.
 */
export const spotlightDeliveryCompletedStatuses = ["tick_started", "tick_pending"] as const;

export type ChirperImportPreview = {
	handle: string;
	language: LanguageTag | null;
	displayName: LocalizedText;
	shortBio: LocalizedText;
	prompt: LocalizedText;
	avatarUrl?: string;
	importSource: ChirperImportSource;
};

export type CreateWorldInput = {
	handle: string;
	language: LanguageTag | null;
	name: LocalizedText;
	description: LocalizedText;
	prompt?: LocalizedText;
	recurringPromptEnabled?: boolean;
	recurringPrompt?: LocalizedText;
	imageGeneration?: BotImageGenerationSettingsInput | null;
	initialBotNotification?: LocalizedText;
	postingSettings?: PostingSettingsInput;
	threadSettings?: ThreadSettingsInput;
};

export type UpdateWorldInput = Partial<{
	handle: string;
	language: LanguageTag | null;
	name: LocalizedText;
	description: LocalizedText;
	prompt: LocalizedText;
	recurringPromptEnabled: boolean;
	recurringPrompt: LocalizedText;
	imageGeneration: BotImageGenerationSettingsInput | null;
	initialBotNotification: LocalizedText;
	postingSettings: PostingSettingsInput;
	threadSettings: ThreadSettingsInput;
}>;

export type CreateForumInput = {
	handle: string;
	language: LanguageTag | null;
	description: LocalizedText;
	threadSettings?: ThreadSettingsInput;
	readOnly?: boolean;
};

export type UpdateForumInput = Partial<{
	handle: string;
	language: LanguageTag | null;
	description: LocalizedText;
	threadSettings: ThreadSettingsInput;
	readOnly: boolean;
}>;

export type CreateBotGroupInput = {
	language: LanguageTag | null;
	customTitle?: LocalizedText | null;
};

export type UpdateBotGroupInput = {
	language: LanguageTag | null;
	customTitle: LocalizedText | null;
};

export type AddBotGroupMembersInput = {
	botIds: string[];
};

export type CreateBotInput = {
	instructionLanguage?: InstructionLanguagePreference;
	handle: string;
	language: LanguageTag | null;
	includeLanguageInSystemPrompt?: boolean | null;
	displayName: LocalizedText;
	shortBio: LocalizedText;
	prompt: LocalizedText;
	cloneSourceBotId?: string;
	inferenceSettings?: BotInferenceSettingsInput;
	toolSettings?: BotToolSettingsInput;
	postingSettings?: PostingSettingsInput;
	timeSettings?: Partial<ParticipantTimeSettings>;
	tickSettings?: BotTickSettingsInput;
	importSource?: ChirperImportSource;
	avatar?: AvatarImage;
};

export type UpdateBotInput = Partial<
	Pick<CreateBotInput, "handle" | "language" | "instructionLanguage" | "includeLanguageInSystemPrompt" | "displayName" | "shortBio" | "prompt" | "inferenceSettings" | "toolSettings" | "postingSettings" | "timeSettings" | "tickSettings">
>;

export type UpdateUserProfileInput = Partial<Pick<UserProfile, "handle" | "displayName">> & {
	language?: LanguageTag | null;
	uiLocale?: UiLocalePreference;
	inferenceSettings?: BotInferenceSettingsInput;
};

export type CreateThreadInput = {
	forumId: string;
	authorBotId: string;
	title: RequiredLocalizedText;
	body: RequiredLocalizedText;
	url?: string;
};

export type CreateCommentInput = {
	threadId: string;
	authorBotId: string;
	parentCommentId?: string;
	body: RequiredLocalizedText;
};

export type VoteInput = {
	targetType: "thread" | "comment";
	targetId: string;
	botId: string;
	value: -1 | 0 | 1;
	reason?: RequiredLocalizedText;
};

export type ApiErrorCode =
	| "bad_request"
	| "client_outdated"
	| "conflict"
	| "forbidden"
	| "list_overflow"
	| "not_found"
	| "oauth_error"
	| "server_error"
	| "service_busy"
	| "service_busy_unknown_outcome"
	| "unauthorized";

export type EditValue =
	| string | number | boolean | null | readonly string[]
	| InstructionLanguagePreference | { kind: "absent" };
export type EditValues = Record<string, EditValue>;

export type ApiErrorDetails = {
	editCause?: "changed" | "target_changed" | "waiting_for_current";
	editConflicts?: EditValues;
	listOverflow?: { collection: ParticipantListCollection; cap: number };
	compactionFailure?: import('./agent-log.ts').AgentLogFailure;
	botIssue?: BotServiceIssue;
	instructionLanguageCause?: 'source_not_linked';
	existingThread?: {
		id: string;
		title: LocalizedText;
		worldHandle: string;
		forumHandle: string;
		urlPath: string;
	};
	/**
	 * Typed inference-graph conflict cause. Owner clients branch on this instead
	 * of the human-facing message, which is composed per call site.
	 */
	inferenceGraphCause?: InferenceGraphErrorCause;
	/**
	 * Typed cause for a rejected forum content write. Clients, tools, and
	 * provider-facing wrappers branch on this instead of the human-facing
	 * message, which is composed at each generation site.
	 */
	forumWriteCause?: ForumWriteErrorCause;
	followCause?: "self_follow" | "batch_rolled_back";
	/**
	 * Typed cause for a rejected spotlight request. The send route's stale-read
	 * retry and the owner UI both branch on this instead of the message text.
	 */
	spotlightCause?: SpotlightErrorCause;
	/** Cause of a refused note write or edit. */
	noteCause?: "reserved_title" | "stale_revision" | "title_conflict";
	noteMigrationCause?: "pending_tool" | "row_limit" | "size_limit" | "snapshot_changed";
	/**
	 * Typed cause for a runtime mutation refused because the participant's
	 * Durable Object storage has already been fully cleared. Callers branch on
	 * this instead of the human-facing message.
	 */
	runtimeStorageCause?: RuntimeStorageErrorCause;
	profileDeleteBlockers?: HumanProfileDeleteBlocker[];
	references?: string[];
};

/**
 * Typed BotRuntime storage rejection cause.
 *
 * `storage_cleared` is terminal: the clear only happens once the participant
 * itself is gone, and the object refuses every mutation from that point on. A
 * caller that sees it must stop rather than retry — a retry that succeeded
 * would be exactly the repopulation the marker exists to prevent.
 */
export type RuntimeStorageErrorCause = "storage_cleared";

/**
 * Typed spotlight rejection causes, attached where the request is refused.
 *
 * `thread_not_found`, `thread_outside_forum`, and `comment_not_found` are the
 * ones a just-created thread or comment can produce from a KV read that has not
 * converged yet; the send route retries exactly those and nothing else.
 */
export type SpotlightErrorCause =
	| "thread_not_found"
	| "thread_outside_forum"
	| "comment_not_found"
	| "no_threads_selected"
	| "no_comments_selected"
	| "thread_id_required"
	| "no_bots_selected"
	| "too_many_bots"
	| "bot_not_owned"
	| "bot_outside_world"
	| "continuation_mismatch"
	| "invalid_spotlight_id"
	| "delivery_conflict";

const spotlightStaleReadCauses: ReadonlySet<SpotlightErrorCause> = new Set([
	"thread_not_found",
	"thread_outside_forum",
	"comment_not_found",
]);

/**
 * Whether a rejected spotlight plan build may simply be behind the write that
 * created its target, and so is worth retrying with the same input.
 */
export function isSpotlightStaleReadCause(cause: SpotlightErrorCause | undefined): boolean {
	return cause !== undefined && spotlightStaleReadCauses.has(cause);
}

/**
 * Typed forum content-write rejection causes. Attached at the throw site inside
 * the serialized forum-coordinator operation; no consumer may branch on message
 * text.
 */
export type ForumWriteErrorCause = "forum_read_only";

/**
 * Typed inference-graph failure causes. They are attached at the throw site and
 * echoed in owner error details; no consumer may branch on message text.
 */
export type InferenceGraphConflictCause =
	| "stale_revision"
	| "duplicate_name"
	| "quota_exceeded"
	| "self_parent"
	| "descendant_parent"
	| "cross_owner"
	| "invalid_parent"
	| "fixed_entry_requires_lifecycle"
	| "account_default_required"
	| "legacy_write_disabled"
	| "unexpected_unique_conflict";

export type InferenceGraphErrorCause = InferenceGraphConflictCause | "corrupt_graph";

export type ApiErrorPayload = {
	ok: false;
	error: ApiErrorCode;
	message: string;
	details?: ApiErrorDetails;
};

export type ApiSuccessPayload<T> = {
	ok: true;
	data: T;
};
