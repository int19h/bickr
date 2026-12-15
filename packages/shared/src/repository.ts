import { migrateParticipantTime, participantTimeSettingsOf } from "./participant-time-migration";
import { isParticipantTimezone, participantTimeSettings } from "./participant-time";
import { defaultNewBotInstructionLanguage, parseInstructionLanguagePreference, InvalidInstructionLanguagePreferenceError } from './instruction-language';
import { botServiceIssue } from './bot-service-issues';
import { factoryText } from './localization';
import { automaticInstructionLocale, instructionContentLanguage } from './instruction-language';
import { resolveInstructionLocale } from "./instruction-language";
import type { EffectiveBotDocument } from "./model";
import { projectBotDocument, projectBotSummary } from "./document-projections";
import type { BotGroupWriteReply } from "./owner-world-mutation";
import { commitForumCreation, retryForumCreation } from "./forum-creation";
import { makeId, randomToken, sha256Hex } from "./ids";
import { isD1UniqueConstraintError } from "./d1-errors";
import type { LifecycleFailurePoint } from "./entity-lifecycle";
import { objectIndexScopeStaleStatement } from "./object-index-scope";
import { entityIndexVersions } from "./index-versions";
import { tombstoneHandle } from "./handles";
import {
	deleteHumanSubscriptionsForUserSql,
	humanSubscriptionScopeDeleteStatements,
} from "./human-subscriptions";
import {
	schemaVersion,
	contextWindowTokensMin,
	contextWindowTokensMax,
	authProviders,
	avatarCropFromJson,
	avatarCropJson,
	localizedText,
	localizedTextFromStored,
	localizedTextString,
	publicHumanProfileUser,
	publicParticipantSummary,
	publicWorldListSummary,
	publicWorldSummary,
	type AvatarCrop,
	type AvatarImage,
	type AuthProvider,
	type BotCloneSource,
	type BotCloneSourceSummary,
	type BotImageGenerationSettings,
	type BotImageGenerationSettingsInput,
	type BotInferenceSettingsInput,
	type BotInferenceSettings,
	type BotInferenceReasoningEffort,
	type BotDocument,
	type AddBotGroupMembersInput,
	type BotEffectivePostingSettings,
	type BotEffectiveTickSettings,
	type BotGroupSummary,
	type BotLocalOverrides,
	type BotPublicProfile,
	type BotSummary,
	type PublicBotInferenceSettings,
	type PublicBotLocalOverrides,
	type PublicBotSummary,
	type PublicHumanProfileUser,
	type PublicWorldListSummary,
	type PublicWorldSummary,
	type BotTickSpreadOutcome,
	type BotTranslationSettings,
	type BotTranslationSettingsInput,
	type BotToolSettings,
	type BotToolSettingsInput,
	type BotTickSettings,
	type BotTickSettingsInput,
	type CreateBotGroupInput,
	type CreateBotInput,
	type CreateForumInput,
	type CreateWorldInput,
	type OpenRouterServerToolSettings,
	type OpenRouterServerToolSettingsInput,
	type OpenRouterWebFetchToolSettings,
	type OpenRouterWebFetchToolSettingsInput,
	type OpenRouterWebSearchToolSettings,
	type OpenRouterWebSearchToolSettingsInput,
	type OpenRouterWebSearchUserLocation,
	type OpenRouterWebSearchUserLocationInput,
	type ForumDocument,
	type ForumSummary,
	type HumanOwnedBotGroup,
	type HumanOwnedForumGroup,
	type HumanProfile,
	type HumanProfileDeleteBlocker,
	type HumanProfileDeleteEligibility,
	type JsonObject,
	type LanguageTag,
	type LocalizedText,
	type LinkedAuthIdentity,
	type PostingSettings,
	type PostingSettingsInput,
	type ThreadSettings,
	type ThreadSettingsInput,
	type PublicUser,
	type UpdateBotGroupInput,
	type UpdateBotInput,
	type UpdateUserProfileInput,
	type UserDocument,
	type UserProfile,
	type WorldDocument,
	type WorldListSummary,
	type WorldSummary,
} from "./model";
import {
	effectivePostingSettings,
	mergePostingSettings,
	postingSettingsHasValues,
} from "./posting";
import {
	effectiveThreadSettings,
	mergeThreadSettings,
	threadSettingsHasValues,
} from "./thread-policy";
import { personalForumDescription } from "./personal-forums";
import { escapeLike, upsertBotSearchIndex, upsertForumSearchIndex, upsertWorldSearchIndex } from "./search";
import {
	type D1DatabaseLike,
	type D1PreparedStatementLike,
	type KVNamespaceLike,
	chunks,
	d1SafeBoundParameters,
	kvKeys,
	objectIndexProjectionStatement,
	putObjectIndex,
	readJson,
	writeJson,
} from "./storage";
import { planBotTickSpread, type TickSpreadInput } from "./tick-spread";
import { botTickSpreadWriteOutcome } from "./tick-spread-writes";
import { slugifyHandle, tryNormalizeHandleText } from "./validation";
import { decodeOpaqueJsonCursor, encodeOpaqueJsonCursor } from "./opaque-json-cursor";

import { LifecycleKvReadError, RepositoryError } from "./repository-error";
export { LifecycleKvReadError, RepositoryError, type RepositoryErrorDetails } from "./repository-error";
export * from "./auth-sessions";
import { activeAccountProjectionExists } from "./auth-principal";

export type ProviderUserProfile = {
	provider: AuthProvider;
	subject: string;
	login: string;
	displayName?: string;
	email?: string;
	avatarUrl?: string;
};

declare const normalizedProviderUserProfile: unique symbol;

export type NormalizedProviderUserProfile = ProviderUserProfile & {
	readonly [normalizedProviderUserProfile]: true;
};

export type ProviderUserBootstrap = {
	profile: NormalizedProviderUserProfile;
	user: UserDocument;
};

type ProviderIdentityRow = {
	provider: string;
	providerSubject: string;
	userId: string;
	providerLogin: string;
	email: string | null;
	avatarUrl: string | null;
	createdAt: string;
	updatedAt: string;
};

type PublicUserIndexRow = {
	id: string;
	handle: string;
	displayName: string;
	language: string | null;
	uiLocale: string | null;
	avatarCrop: string | null;
	avatarUrl: string | null;
	profileCompletedAt: string | null;
	createdAt: string;
	updatedAt: string;
};

export type WorldSummaryIndexRow = Omit<WorldSummary, "avatar" | "avatarCrop" | "avatarUrl" | "imageGeneration" | "postingSettings" | "threadSettings" | "name" | "description" | "prompt" | "recurringPromptEnabled" | "recurringPrompt" | "initialBotNotification"> & {
	language: string | null;
	name: string;
	description: string;
	prompt: string;
	recurringPromptEnabled: number;
	recurringPrompt: string;
	initialBotNotification: string;
	avatarCrop: string | null;
	avatarUrl: string | null;
	imageGenerationJson: string | null;
	nameLang: string | null;
	descriptionLang: string | null;
	promptLang: string | null;
	recurringPromptLang: string | null;
	initialBotNotificationLang: string | null;
	postingThreadBodyCharacters: number | null;
	postingCommentBodyCharacters: number | null;
	threadCommentLimit: number | null;
};

function worldSummarySelectColumns(alias?: string): string {
	const column = (name: string): string => alias ? `${alias}.${name}` : name;
	return `${column("world_id")} AS id,
				${column("handle")} AS handle,
				${column("language")} AS language,
				${column("name")} AS name,
				${column("name_lang")} AS nameLang,
				${column("description")} AS description,
				${column("description_lang")} AS descriptionLang,
				${column("prompt")} AS prompt,
				${column("prompt_lang")} AS promptLang,
				${column("recurring_prompt_enabled")} AS recurringPromptEnabled,
				${column("recurring_prompt")} AS recurringPrompt,
				${column("recurring_prompt_lang")} AS recurringPromptLang,
				${column("avatar_url")} AS avatarUrl,
				${column("avatar_crop")} AS avatarCrop,
				${column("image_generation")} AS imageGenerationJson,
				${column("initial_bot_notification")} AS initialBotNotification,
				${column("initial_bot_notification_lang")} AS initialBotNotificationLang,
				${column("posting_thread_body_characters")} AS postingThreadBodyCharacters,
				${column("posting_comment_body_characters")} AS postingCommentBodyCharacters,
				${column("thread_comment_limit")} AS threadCommentLimit,
				${column("created_by_user_id")} AS createdByUserId,
				${column("created_at")} AS createdAt,
				${column("updated_at")} AS updatedAt`;
}

type ForumSummaryIndexRow = Omit<ForumSummary, "description" | "readOnly" | "threadSettings"> & {
	language: string | null;
	description: string;
	descriptionLang: string | null;
	threadCommentLimit: number | null;
	readOnly: number;
};

/**
 * The projection columns every `ForumSummary` producer selects. Naming them in
 * one place keeps `read_only` (and anything added beside it) from being dropped
 * by a query that forgot to grow, and rules out positional `SELECT *` mapping.
 */
function forumSummarySelectColumns(alias: string): string {
	return `${alias}.forum_id AS id,
				${alias}.world_id AS worldId,
				${alias}.world_handle AS worldHandle,
				${alias}.handle,
				${alias}.language,
				${alias}.description,
				${alias}.description_lang AS descriptionLang,
				${alias}.created_by_user_id AS createdByUserId,
				${alias}.personal_bot_id AS personalBotId,
				${alias}.thread_comment_limit AS threadCommentLimit,
				${alias}.read_only AS readOnly,
				${alias}.created_at AS createdAt,
				${alias}.updated_at AS updatedAt`;
}

type ExistingHandleRow = { handle: string };

type BotCloneSourceRow = {
	botId: string;
	sourceBotId: string;
	sourceWorldId: string;
	sourceWorldHandle: string;
	sourceHandle: string;
	clonedAt: string;
	linked: number;
	unlinkedAt: string | null;
	relinkedAt: string | null;
};

function languageFromStored(value: string | null | undefined): LanguageTag | null {
	return value?.trim() ? value as LanguageTag : null;
}

function uiLocaleFromStored(value: string | null | undefined): UserDocument["uiLocale"] {
	return value?.trim() ? value as UserDocument["uiLocale"] : undefined;
}

function localizedTextFromParts(text: string | null | undefined, lang: string | null | undefined): LocalizedText {
	return localizedText(text ?? "", languageFromStored(lang));
}

function localizedTextSql(value: LocalizedText): string {
	return value.text;
}

function localizedTextLangSql(value: LocalizedText): string | null {
	return value.lang;
}

export function booleanSql(value: boolean | null | undefined): number {
	return value ? 1 : 0;
}

export function booleanFromStored(value: number | boolean | null | undefined): boolean {
	return value === true || value === 1;
}

export const introForumHandle = "intro";
export const defaultTickSettings: BotEffectiveTickSettings = {
	enabled: false,
	intervalSeconds: 86_400,
	allowEarlyLogOff: true,
	contextWindowTokens: 40_000,
	compactionThreshold: 0.75,
	compactionSummaryPercent: 10,
	compactionMaxCharacters: 4_000,
	maxToolCallsPerTick: 10,
	maxSuccessfulToolCallsPerIteration: 8,
	maxGeneratedTokensPerTick: 15_000,
	maxGeneratedTokensPerIteration: 30_000,
	maxGeneratedTokensPerRequest: 8_000,
};
const defaultInferenceSettings: BotInferenceSettings = {};
const defaultToolSettings: BotToolSettings = { bickrNotes: { enabled: true } };

function introForumDescriptionText(lang: LanguageTag | null): LocalizedText {
	const text = factoryText(automaticInstructionLocale(lang));
	return localizedText(text.format('factory.introForumDescription'), instructionContentLanguage(text.locale));
}

export type CreateBotOptions = {
	now?: string;
	botId?: string;
	personalForumId?: string;
	lifecycleState?: "active" | "pending";
	checkpoint?: (point: LifecycleFailurePoint) => Promise<void>;
	prepareAvatar?: (bot: BotDocument) => Promise<AvatarImage | undefined>;
	cloneSource?: BotDocument;
	// A known null means that this queue step found no document. Do not read
	// KV again after a migration write or discard its in-memory result.
	materialization?: { kind: 'lifecycle_snapshot'; document: BotDocument | null };
};

export type CreateWorldOptions = {
	now?: string;
	worldId?: string;
	introForumId?: string;
	lifecycleState?: "active" | "pending";
	checkpoint?: (point: LifecycleFailurePoint) => Promise<void>;
};

export type DeleteBotOptions = {
	now?: string;
	allowLinkedCloneDelete?: boolean;
	failurePrefix?: "bot" | "clone";
	checkpoint?: (point: LifecycleFailurePoint) => Promise<void>;
};

async function refreshProviderIdentity(
	kv: KVNamespaceLike,
	db: D1DatabaseLike,
	input: ProviderUserProfile,
	now = new Date().toISOString(),
): Promise<UserDocument> {
	const profile = normalizeProviderUserProfile(input);
	return refreshNormalizedProviderIdentity(kv, db, profile, now);
}

async function refreshNormalizedProviderIdentity(
	kv: KVNamespaceLike,
	db: D1DatabaseLike,
	profile: NormalizedProviderUserProfile,
	now = new Date().toISOString(),
): Promise<UserDocument> {
	const existingIdentity = await providerIdentityBySubject(db, profile.provider, profile.subject);
	if (!existingIdentity) {
		throw new RepositoryError(
			"not_found",
			"Provider identity must be bootstrapped before it can be refreshed.",
			404,
		);
	}
	const user = await readJson<UserDocument>(kv, kvKeys.user(existingIdentity.userId));
	if (!user || user.deletedAt || !await activeAccountProjectionExists(db, existingIdentity.userId)) {
		throw new RepositoryError("server_error", "Active provider identity has no active user document.", 500);
	}
	await updateProviderIdentity(db, profile, now);
	return normalizeUserDefaults(user);
}

async function prepareProviderUserBootstrap(
	db: D1DatabaseLike,
	profile: NormalizedProviderUserProfile,
	userId: string,
	now: string,
	handleStrategy: "ordered" | "randomized" = "ordered",
): Promise<ProviderUserBootstrap> {
	const handle = await uniqueUserHandle(db, profile.login, handleStrategy);
	const displayName = profile.displayName ?? profile.login;
	return {
		profile,
		user: {
			id: userId,
			type: "user",
			schemaVersion,
			revision: 1,
			handle,
			language: null,
			displayName: localizedText(displayName, null),
			createdAt: now,
			updatedAt: now,
		},
	};
}

function providerUserBootstrapActivationStatements(
	db: D1DatabaseLike,
	bootstrap: ProviderUserBootstrap,
): readonly D1PreparedStatementLike[] {
	return [
		userIndexProjectionStatement(db, bootstrap.user, { lifecycleState: "pending" }),
		db
			.prepare(
				`INSERT INTO provider_identities (
					provider, provider_subject, user_id, provider_login, email, avatar_url, created_at, updated_at
				) VALUES (?, ?, ?, ?, ?, ?, ?, ?)`,
			)
			.bind(
				bootstrap.profile.provider,
				bootstrap.profile.subject,
				bootstrap.user.id,
				bootstrap.profile.login,
				bootstrap.profile.email ?? null,
				bootstrap.profile.avatarUrl ?? null,
				bootstrap.user.createdAt,
				bootstrap.user.updatedAt,
			),
		objectIndexProjectionStatement(db, bootstrap.user, "user", entityIndexVersions.user),
	];
}

async function linkProviderIdentity(
	kv: KVNamespaceLike,
	db: D1DatabaseLike,
	userId: string,
	input: ProviderUserProfile,
	now = new Date().toISOString(),
): Promise<UserDocument> {
	const profile = normalizeProviderUserProfile(input);
	const user = await userById(kv, userId);
	const existingIdentity = await providerIdentityBySubject(db, profile.provider, profile.subject);
	if (existingIdentity) {
		if (existingIdentity.userId !== user.id) {
			throw new RepositoryError(
				"conflict",
				`That ${providerLabel(profile.provider)} account is already linked to another Bickr account.`,
				409,
			);
		}
		await updateProviderIdentity(db, profile, now);
		return user;
	}

	const existingProviderForUser = await providerIdentityForUserProvider(db, user.id, profile.provider);
	if (existingProviderForUser) {
		throw new RepositoryError(
			"conflict",
			`This account already has a ${providerLabel(profile.provider)} sign-in method linked.`,
			409,
		);
	}

	try {
		await db.batch([
			activeIdentityClaimStatement(db, {
				kind: "provider_subject",
				scope: profile.provider,
				value: profile.subject,
				entityKind: "account",
				entityId: user.id,
				ownerUserId: user.id,
				now,
			}),
			db.prepare(
				`INSERT INTO provider_identities (
				provider, provider_subject, user_id, provider_login, email, avatar_url, created_at, updated_at
			) VALUES (?, ?, ?, ?, ?, ?, ?, ?)`,
			).bind(
				profile.provider,
				profile.subject,
				user.id,
				profile.login,
				profile.email ?? null,
				profile.avatarUrl ?? null,
				now,
				now,
			),
		]);
	} catch (error) {
		throw await identityClaimConflict(db, {
			kind: "provider_subject", scope: profile.provider, value: profile.subject,
			entityKind: "account", entityId: user.id,
		}, error, `That ${providerLabel(profile.provider)} account is already linked to another Bickr account.`);
	}

	return user;
}

async function unlinkProviderIdentity(
	db: D1DatabaseLike,
	userId: string,
	provider: AuthProvider,
): Promise<LinkedAuthIdentity[]> {
	const identities = await listUserAuthIdentities(db, userId);
	if (!identities.some((identity) => identity.provider === provider)) {
		throw new RepositoryError("not_found", "Sign-in method is not linked to this account.", 404);
	}
	if (identities.length <= 1) {
		throw new RepositoryError("conflict", "At least one sign-in method must remain linked.", 409);
	}

	const existingIdentity = await providerIdentityForUserProvider(db, userId, provider);
	if (!existingIdentity) {
		throw new RepositoryError("not_found", "Sign-in method is not linked to this account.", 404);
	}
	const [result] = await db.batch([
		db.prepare(
			`DELETE FROM provider_identities
			 WHERE provider = ? AND user_id = ?
			 AND EXISTS (
				SELECT 1
				FROM provider_identities AS remaining
				WHERE remaining.user_id = provider_identities.user_id
					AND remaining.provider != provider_identities.provider
			 )`,
		).bind(provider, userId),
		releaseIdentityClaimStatement(db, {
			kind: "provider_subject",
			scope: provider,
			value: existingIdentity.providerSubject,
			entityKind: "account",
			entityId: userId,
		}),
	]);
	if ((result.meta?.changes ?? 0) < 1) {
		throw new RepositoryError("conflict", "At least one sign-in method must remain linked.", 409);
	}

	return listUserAuthIdentities(db, userId);
}

export async function listUserAuthIdentities(
	db: D1DatabaseLike,
	userId: string,
): Promise<LinkedAuthIdentity[]> {
	const result = await db
		.prepare(
			`SELECT
				provider,
				provider_subject AS providerSubject,
				user_id AS userId,
				provider_login AS providerLogin,
				email,
				avatar_url AS avatarUrl,
				created_at AS createdAt,
				updated_at AS updatedAt
			 FROM provider_identities
			 WHERE user_id = ?
			 ORDER BY provider ASC`,
		)
		.bind(userId)
		.all<ProviderIdentityRow>();

	return (result.results ?? []).flatMap((row) => {
		const provider = authProviderFromString(row.provider);
		if (!provider) {
			return [];
		}
		return [
			{
				provider,
				providerLogin: row.providerLogin,
				...(row.email ? { email: row.email } : {}),
				...(row.avatarUrl ? { avatarUrl: row.avatarUrl } : {}),
				createdAt: row.createdAt,
				updatedAt: row.updatedAt,
			},
		];
	});
}

function normalizeProviderUserProfile(profile: ProviderUserProfile): NormalizedProviderUserProfile {
	const provider = authProviderFromString(profile.provider);
	if (!provider) {
		throw new RepositoryError("bad_request", "Auth provider is not supported.", 400);
	}

	const subject = profile.subject.trim();
	const login = profile.login.trim();
	if (!subject || !login) {
		throw new RepositoryError("bad_request", "Provider profile is missing required fields.", 400);
	}

	const displayName = profile.displayName?.trim();
	const email = profile.email?.trim();
	const avatarUrl = profile.avatarUrl?.trim();
	return {
		provider,
		subject,
		login,
		...(displayName ? { displayName } : {}),
		...(email ? { email } : {}),
		...(avatarUrl ? { avatarUrl } : {}),
	} as NormalizedProviderUserProfile;
}

function authProviderFromString(value: string): AuthProvider | null {
	return (authProviders as readonly string[]).includes(value) ? (value as AuthProvider) : null;
}

function providerLabel(provider: AuthProvider): string {
	return provider === "github" ? "GitHub" : "Google";
}

async function providerIdentityBySubject(
	db: D1DatabaseLike,
	provider: AuthProvider,
	subject: string,
): Promise<ProviderIdentityRow | null> {
	return db
		.prepare(
			`SELECT
				provider,
				provider_subject AS providerSubject,
				user_id AS userId,
				provider_login AS providerLogin,
				email,
				avatar_url AS avatarUrl,
				created_at AS createdAt,
				updated_at AS updatedAt
			 FROM provider_identities
			 WHERE provider = ? AND provider_subject = ?`,
		)
		.bind(provider, subject)
		.first<ProviderIdentityRow>();
}

type ProviderBootstrapClaim =
	| { kind: "pending"; userId: string; operationId: string }
	| { kind: "active"; userId: string }
	| { kind: "active_without_projection"; userId: string };

async function providerBootstrapClaim(
	db: D1DatabaseLike,
	profile: NormalizedProviderUserProfile,
): Promise<ProviderBootstrapClaim | null> {
	const claim = await db.prepare(
		`SELECT
			claims.entity_id AS userId,
			claims.claim_state AS claimState,
			claims.operation_id AS operationId,
			identities.user_id AS identityUserId,
			users.lifecycle_state AS lifecycleState,
			users.deleted_at AS deletedAt
		 FROM entity_lifecycle_identity_claims claims
		 LEFT JOIN provider_identities identities
			ON identities.provider = claims.key_scope
		   AND identities.provider_subject = claims.key_value
		 LEFT JOIN users_index users
			ON users.user_id = claims.entity_id
		 WHERE claims.key_kind = 'provider_subject'
		   AND claims.key_scope = ? AND claims.key_value = ?
		 LIMIT 1`,
	).bind(profile.provider, profile.subject).first<{
		userId: string;
		claimState: "pending" | "active";
		operationId: string | null;
		identityUserId: string | null;
		lifecycleState: "pending" | "active" | "deleting" | null;
		deletedAt: string | null;
	}>();
	if (!claim) return null;
	if (claim.claimState === "pending" && claim.operationId) {
		return { kind: "pending", userId: claim.userId, operationId: claim.operationId };
	}
	if (
		claim.claimState === "active" &&
		claim.identityUserId === claim.userId &&
		claim.lifecycleState === "active" &&
		claim.deletedAt === null
	) {
		return { kind: "active", userId: claim.userId };
	}
	return { kind: "active_without_projection", userId: claim.userId };
}

async function providerIdentityForUserProvider(
	db: D1DatabaseLike,
	userId: string,
	provider: AuthProvider,
): Promise<ProviderIdentityRow | null> {
	return db
		.prepare(
			`SELECT
				provider,
				provider_subject AS providerSubject,
				user_id AS userId,
				provider_login AS providerLogin,
				email,
				avatar_url AS avatarUrl,
				created_at AS createdAt,
				updated_at AS updatedAt
			 FROM provider_identities
			 WHERE user_id = ? AND provider = ?`,
		)
		.bind(userId, provider)
		.first<ProviderIdentityRow>();
}

async function updateProviderIdentity(
	db: D1DatabaseLike,
	profile: ProviderUserProfile,
	now: string,
): Promise<void> {
	await db
		.prepare(
			`UPDATE provider_identities
			 SET provider_login = ?, email = ?, avatar_url = ?, updated_at = ?
			 WHERE provider = ? AND provider_subject = ?`,
		)
		.bind(
			profile.login,
			profile.email ?? null,
			profile.avatarUrl ?? null,
			now,
			profile.provider,
			profile.subject,
		)
		.run();
}

async function assertActiveAccountOwner(db: D1DatabaseLike, userId: string): Promise<void> {
	if (!await activeAccountProjectionExists(db, userId)) {
		throw new RepositoryError("not_found", "User not found.", 404);
	}
}

export async function userById(kv: KVNamespaceLike, userId: string, creationRecovery = false): Promise<UserDocument> {
	const user = await readJson<UserDocument>(kv, kvKeys.user(userId));
	if (!user || user.deletedAt || (creationRecovery && user.id !== userId)) {
		if (creationRecovery) throw new LifecycleKvReadError('owner_document');
		throw new RepositoryError("not_found", "User not found.", 404);
	}
	return normalizeUserDefaults(user);
}

export function publicUser(user: UserDocument): PublicUser {
	return {
		id: user.id,
		handle: user.handle,
		language: user.language,
		...(user.uiLocale ? { uiLocale: user.uiLocale } : {}),
		displayName: user.displayName,
		...(user.avatar ? { avatar: user.avatar, avatarUrl: user.avatar.url } : {}),
		...(user.avatar?.crop ? { avatarCrop: user.avatar.crop } : {}),
		profileComplete: Boolean(user.profileCompletedAt),
		...(user.profileCompletedAt ? { profileCompletedAt: user.profileCompletedAt } : {}),
	};
}

function publicUserFromIndexRow(row: PublicUserIndexRow): PublicUser {
	const language = languageFromStored(row.language);
	const avatarCrop = avatarCropFromJson(row.avatarCrop);
	return {
		id: row.id,
		handle: row.handle,
		language,
		...(uiLocaleFromStored(row.uiLocale) ? { uiLocale: uiLocaleFromStored(row.uiLocale) } : {}),
		displayName: localizedTextFromParts(row.displayName, language),
		...(row.avatarUrl ? { avatarUrl: row.avatarUrl } : {}),
		...(avatarCrop ? { avatarCrop } : {}),
		profileComplete: Boolean(row.profileCompletedAt),
		...(row.profileCompletedAt ? { profileCompletedAt: row.profileCompletedAt } : {}),
	};
}

export function userProfile(user: UserDocument, authIdentities: LinkedAuthIdentity[] = []): UserProfile {
	const normalized = normalizeUserDefaults(user);
	return {
		...publicUser(normalized),
		authIdentities,
		inferenceSettings: publicInferenceSettings(normalized.inferenceSettings),
		createdAt: normalized.createdAt,
		updatedAt: normalized.updatedAt,
	};
}

async function publicUserByHandle(db: D1DatabaseLike, handle: string): Promise<PublicUser> {
	const row = await db
		.prepare(
			`SELECT
				user_id AS id,
				handle,
				display_name AS displayName,
				language,
				ui_locale AS uiLocale,
				avatar_url AS avatarUrl,
				avatar_crop AS avatarCrop,
				profile_completed_at AS profileCompletedAt,
				created_at AS createdAt,
				updated_at AS updatedAt
			 FROM users_index
			 WHERE handle = ? AND deleted_at IS NULL AND lifecycle_state = 'active'`,
		)
		.bind(handle)
		.first<PublicUserIndexRow>();
	if (!row) {
		throw new RepositoryError("not_found", "Profile not found.", 404);
	}
	return publicUserFromIndexRow(row);
}

async function publicUsersByIds(db: D1DatabaseLike, userIds: string[]): Promise<Map<string, PublicUser>> {
	const ids = [...new Set(userIds.filter(Boolean))];
	const users = new Map<string, PublicUser>();
	for (const batch of chunks(ids, d1SafeBoundParameters)) {
		const placeholders = batch.map(() => "?").join(", ");
		const result = await db
			.prepare(
				`SELECT
					user_id AS id,
					handle,
					display_name AS displayName,
					language,
					ui_locale AS uiLocale,
					avatar_url AS avatarUrl,
					avatar_crop AS avatarCrop,
					profile_completed_at AS profileCompletedAt,
					created_at AS createdAt,
					updated_at AS updatedAt
				 FROM users_index
				 WHERE user_id IN (${placeholders}) AND deleted_at IS NULL AND lifecycle_state = 'active'`,
			)
			.bind(...batch)
			.all<PublicUserIndexRow>();
		for (const row of result.results ?? []) {
			users.set(row.id, publicUserFromIndexRow(row));
		}
	}
	return users;
}

export function botPublicProfile(bot: BotDocument | BotSummary | PublicBotSummary): BotPublicProfile {
	const avatarUrl = ("avatarUrl" in bot && bot.avatarUrl) || ("avatar" in bot && bot.avatar ? bot.avatar.url : undefined);
	const rawCrop = ("avatarCrop" in bot && bot.avatarCrop) || ("avatar" in bot && bot.avatar?.crop ? bot.avatar.crop : undefined);
	return {
		id: bot.id,
		homeWorldId: bot.homeWorldId,
		homeWorldHandle: bot.homeWorldHandle,
		handle: bot.handle,
		language: bot.language,
		displayName: { lang: bot.displayName.lang ?? null, text: bot.displayName.text },
		shortBio: { lang: bot.shortBio.lang ?? null, text: bot.shortBio.text },
		...(avatarUrl ? { avatarUrl } : {}),
		...(rawCrop ? {
			avatarCrop: {
				x: rawCrop.x,
				y: rawCrop.y,
				size: rawCrop.size,
				imageWidth: rawCrop.imageWidth,
				imageHeight: rawCrop.imageHeight,
			},
		} : {}),
		createdAt: bot.createdAt,
		updatedAt: bot.updatedAt,
	};
}

async function updateUserProfile(
	kv: KVNamespaceLike,
	db: D1DatabaseLike,
	userId: string,
	input: UpdateUserProfileInput,
	now = new Date().toISOString(),
): Promise<UserProfile> {
	const current = await userById(kv, userId);
	const nextHandle = input.handle ?? current.handle;

	const inferenceSettings = mergeInferenceSettings(current.inferenceSettings, input.inferenceSettings);
	enforceInferenceModelAccess(inferenceSettings);

	const updated: UserDocument = {
		...current,
		...(input.handle !== undefined ? { handle: input.handle } : {}),
		...(input.language !== undefined ? { language: input.language } : {}),
		...(input.uiLocale !== undefined ? { uiLocale: input.uiLocale } : {}),
		...(input.displayName !== undefined ? { displayName: input.displayName } : {}),
		inferenceSettings,
		profileCompletedAt: current.profileCompletedAt ?? now,
		revision: current.revision + 1,
		updatedAt: now,
	};

	const projectionStatement = db
		.prepare(
			`UPDATE users_index
			 SET handle = ?, display_name = ?, display_name_lang = ?, language = ?, ui_locale = ?,
			     avatar_url = ?, avatar_crop = ?, profile_completed_at = ?, updated_at = ?
			 WHERE user_id = ?`,
		)
		.bind(
			updated.handle,
			localizedTextSql(updated.displayName),
			localizedTextLangSql(updated.displayName),
			updated.language,
			updated.uiLocale ?? null,
			updated.avatar?.url ?? null,
			avatarCropJson(updated.avatar?.crop),
			updated.profileCompletedAt ?? null,
			now,
			updated.id,
		);
	if (nextHandle !== current.handle) {
		try {
			await db.batch([
				activeIdentityClaimStatement(db, {
					kind: "user_handle",
					scope: "global",
					value: nextHandle,
					entityKind: "account",
					entityId: updated.id,
					ownerUserId: updated.id,
					now,
				}),
				projectionStatement,
				releaseIdentityClaimStatement(db, {
					kind: "user_handle",
					scope: "global",
					value: current.handle,
					entityKind: "account",
					entityId: updated.id,
				}),
			]);
		} catch (error) {
			throw await identityClaimConflict(db, {
				kind: "user_handle", scope: "global", value: nextHandle,
				entityKind: "account", entityId: updated.id,
			}, error, "A user with that handle already exists.");
		}
	} else {
		await projectionStatement.run();
	}
	await writeJson(kv, kvKeys.user(updated.id), updated);
	await putObjectIndex(db, updated, "user", entityIndexVersions.user);

	return userProfile(updated, await listUserAuthIdentities(db, updated.id));
}

async function updateUserAvatar(
	kv: KVNamespaceLike,
	db: D1DatabaseLike,
	userId: string,
	avatar: AvatarImage | undefined,
	now = new Date().toISOString(),
): Promise<UserProfile> {
	const current = await userById(kv, userId);
	const { avatar: _avatar, ...withoutAvatar } = current;
	const updated: UserDocument = {
		...withoutAvatar,
		...(avatar ? { avatar } : {}),
		revision: current.revision + 1,
		updatedAt: now,
	};
	await writeJson(kv, kvKeys.user(updated.id), updated);
	await db
		.prepare(
			`UPDATE users_index
			 SET avatar_url = ?, avatar_crop = ?, updated_at = ?
			 WHERE user_id = ? AND deleted_at IS NULL`,
		)
		.bind(updated.avatar?.url ?? null, avatarCropJson(updated.avatar?.crop), now, updated.id)
		.run();
	await putObjectIndex(db, updated, "user", entityIndexVersions.user);
	return userProfile(updated, await listUserAuthIdentities(db, updated.id));
}

export async function listWorlds(db: D1DatabaseLike): Promise<PublicWorldListSummary[]> {
	const result = await db
		.prepare(
			`SELECT
				${worldSummarySelectColumns("w")},
				COALESCE(forum_counts.forumCount, 0) AS forumCount,
				COALESCE(bot_counts.botCount, 0) AS botCount
			 FROM worlds_index w
			 LEFT JOIN (
				SELECT world_id, COUNT(*) AS forumCount
				FROM forums_index
				WHERE deleted_at IS NULL AND personal_bot_id IS NULL
				GROUP BY world_id
			 ) forum_counts ON forum_counts.world_id = w.world_id
			 LEFT JOIN (
				SELECT home_world_id AS world_id, COUNT(*) AS botCount
				FROM bots_index
				WHERE deleted_at IS NULL AND lifecycle_state = 'active'
				GROUP BY home_world_id
			 ) bot_counts ON bot_counts.world_id = w.world_id
			 WHERE w.deleted_at IS NULL AND w.lifecycle_state = 'active'
			 ORDER BY w.updated_at DESC, w.handle ASC`,
		)
		.all<WorldSummaryIndexRow & Pick<WorldListSummary, "forumCount" | "botCount">>();

	return (result.results ?? []).map((row) => publicWorldListSummary(worldSummaryFromIndexRow(row)));
}

export type WorldSummaryPage<T extends WorldSummary | PublicWorldSummary = WorldSummary> = {
	worlds: T[];
	hasMore: boolean;
	nextCursor?: string;
};

export async function listWorldsPage(
	db: D1DatabaseLike,
	page: BotSummaryPageInput = {},
): Promise<WorldSummaryPage<PublicWorldListSummary>> {
	const paging = collectionPaging(page, { kind: "worlds", scope: "global" });
	const result = await db.prepare(
		`WITH selected AS (
			SELECT world_id, created_at, updated_at, handle FROM worlds_index
			WHERE deleted_at IS NULL AND lifecycle_state = 'active'
				AND (created_at, world_id) < (?, ?)
			ORDER BY created_at DESC, world_id DESC LIMIT ?
		), forum_counts AS (
			SELECT forums.world_id, COUNT(*) AS forumCount FROM forums_index AS forums
			JOIN selected ON selected.world_id = forums.world_id
			WHERE forums.deleted_at IS NULL AND forums.personal_bot_id IS NULL GROUP BY forums.world_id
		), bot_counts AS (
			SELECT bots.home_world_id AS world_id, COUNT(*) AS botCount FROM bots_index AS bots
			JOIN selected ON selected.world_id = bots.home_world_id
			WHERE bots.deleted_at IS NULL AND bots.lifecycle_state = 'active' GROUP BY bots.home_world_id
		)
		 SELECT
			${worldSummarySelectColumns("w")},
			COALESCE(forum_counts.forumCount, 0) AS forumCount,
			COALESCE(bot_counts.botCount, 0) AS botCount
		 FROM selected JOIN worlds_index AS w ON w.world_id = selected.world_id
		 LEFT JOIN forum_counts ON forum_counts.world_id = w.world_id
		 LEFT JOIN bot_counts ON bot_counts.world_id = w.world_id
		 ORDER BY selected.created_at DESC, selected.world_id DESC`,
	).bind(paging.createdAt, paging.id, paging.queryLimit)
		.all<WorldSummaryIndexRow & Pick<WorldListSummary, "forumCount" | "botCount">>();
	const rows = result.results ?? [];
	const selected = rows.slice(0, paging.limit);
	const last = selected.at(-1);
	const hasMore = rows.length > paging.limit;
	return {
		worlds: selected.map((row) => publicWorldListSummary(worldSummaryFromIndexRow(row))),
		hasMore,
		...(hasMore && last ? { nextCursor: paging.cursor(last.createdAt, last.id) } : {}),
	};
}

export function assertWorldRecurringPromptConfiguration(
	world: Pick<WorldDocument, "recurringPromptEnabled" | "recurringPrompt">,
): void {
	if (world.recurringPromptEnabled && !localizedTextString(world.recurringPrompt).trim()) {
		throw new RepositoryError(
			"bad_request",
			"World recurring prompt text is required when the recurring prompt is enabled.",
			400,
		);
	}
}

async function createWorld(
	kv: KVNamespaceLike,
	db: D1DatabaseLike,
	input: CreateWorldInput,
	userId: string,
	options: CreateWorldOptions | string = {},
): Promise<WorldSummary> {
	const createOptions = typeof options === "string" ? { now: options } : options;
	const now = createOptions.now ?? new Date().toISOString();
	await userById(kv, userId);
	await assertActiveAccountOwner(db, userId);
	const existing = await db
		.prepare(`SELECT world_id AS id FROM worlds_index WHERE handle = ? AND deleted_at IS NULL`)
		.bind(input.handle)
		.first<{ id: string }>();
	if (existing && existing.id !== createOptions.worldId) {
		throw new RepositoryError("conflict", "A world with that handle already exists.", 409);
	}

	const postingSettings = mergePostingSettings(undefined, input.postingSettings);
	const threadSettings = mergeThreadSettings(undefined, input.threadSettings);
	const world: WorldDocument = {
		id: createOptions.worldId ?? makeId("wld"),
		type: "world",
		schemaVersion,
		revision: 1,
		handle: input.handle,
		language: input.language,
		name: input.name,
		description: input.description,
		prompt: input.prompt ?? localizedText("", input.language),
		recurringPromptEnabled: input.recurringPromptEnabled ?? false,
		recurringPrompt: input.recurringPrompt ?? localizedText("", input.language),
		...(input.imageGeneration ? { imageGeneration: mergeImageGenerationSettings(undefined, input.imageGeneration) } : {}),
		initialBotNotification: input.initialBotNotification ?? localizedText("", null),
		...(postingSettingsHasValues(postingSettings) ? { postingSettings } : {}),
		...(threadSettingsHasValues(threadSettings) ? { threadSettings } : {}),
		createdByUserId: userId,
		visibility: "public",
		createdAt: now,
		updatedAt: now,
	};
	assertWorldRecurringPromptConfiguration(world);

	await writeJson(kv, kvKeys.world(world.id), world);
	await createOptions.checkpoint?.("world.materialize.kv");
	await upsertWorldIndexProjection(db, world, { lifecycleState: createOptions.lifecycleState });
	await putObjectIndex(db, world, "world", entityIndexVersions.world, world.id);
	await createOptions.checkpoint?.("world.materialize.indexes.d1");
	await createIntroForumForWorld(kv, db, world, userId, now, createOptions.introForumId);
	await createOptions.checkpoint?.("world.materialize.intro_forum");

	return worldSummaryFromDocument(world);
}

export async function listForumsWithWorldId(
	db: D1DatabaseLike,
	worldHandle: string,
): Promise<{ worldId: string; forums: ForumSummary[] }> {
	const world = await worldByHandle(db, worldHandle);
	const result = await db
		.prepare(
			`SELECT
				${forumSummarySelectColumns("f")}
			 FROM forums_index f
			 WHERE f.world_id = ? AND f.deleted_at IS NULL
			 ORDER BY f.handle ASC`,
		)
		.bind(world.id)
		.all<ForumSummaryIndexRow>();

	return {
		worldId: world.id,
		forums: (result.results ?? []).map(forumSummaryFromIndexRow),
	};
}

export async function listForums(db: D1DatabaseLike, worldHandle: string): Promise<ForumSummary[]> {
	return (await listForumsWithWorldId(db, worldHandle)).forums;
}

type WorldForumRow = { liveWorldId: string } & ({ id: null } | ForumSummaryIndexRow);

/** Every row carries the live world, so no row means the world is not live. */
function worldForumRows(rows: WorldForumRow[]): ForumSummary[] {
	if (rows.length === 0) {
		throw new RepositoryError("not_found", "World not found.", 404);
	}
	return rows.flatMap(({ liveWorldId: _world, ...row }) => row.id === null ? [] : [forumSummaryFromIndexRow(row as ForumSummaryIndexRow)]);
}

/**
 * The shared forums of a world, without the personal forum of each participant.
 * A participant's forum list never shows personal forums, and a world has one
 * per participant, so filtering them in SQL instead of after the read keeps the
 * response to the forums the participant can see. The partial index
 * `forums_index_world_shared` serves this order directly.
 */
export async function listSharedForums(db: D1DatabaseLike, worldHandle: string): Promise<ForumSummary[]> {
	const result = await db
		.prepare(
			`SELECT w.world_id AS liveWorldId, ${forumSummarySelectColumns("f")}
			 FROM worlds_index w
			 LEFT JOIN forums_index f
			   ON f.world_id = w.world_id AND f.personal_bot_id IS NULL AND f.deleted_at IS NULL
			 WHERE w.handle = ? AND w.deleted_at IS NULL AND w.lifecycle_state = 'active'
			 ORDER BY f.handle ASC`,
		)
		.bind(worldHandle)
		.all<WorldForumRow>();
	return worldForumRows(result.results ?? []);
}

/** One live forum of a live world by ID, or null when the world has no such forum. */
export async function forumInWorld(db: D1DatabaseLike, worldHandle: string, forumId: string): Promise<ForumSummary | null> {
	const result = await db
		.prepare(
			`SELECT w.world_id AS liveWorldId, ${forumSummarySelectColumns("f")}
			 FROM worlds_index w
			 LEFT JOIN forums_index f
			   ON f.world_id = w.world_id AND f.forum_id = ? AND f.deleted_at IS NULL
			 WHERE w.handle = ? AND w.deleted_at IS NULL AND w.lifecycle_state = 'active'
			 LIMIT 1`,
		)
		.bind(forumId, worldHandle)
		.all<WorldForumRow>();
	return worldForumRows(result.results ?? [])[0] ?? null;
}

async function createForum(
	kv: KVNamespaceLike,
	db: D1DatabaseLike,
	worldHandle: string,
	input: CreateForumInput,
	userId: string,
	now = new Date().toISOString(),
	requestKey = crypto.randomUUID(),
): Promise<ForumSummary> {
	const world = await worldByHandle(db, worldHandle);
	const requestHash = await sha256Hex(JSON.stringify([world.id, input]));
	const retried = await retryForumCreation(kv, db, userId, requestKey, requestHash);
	if (retried) return forumSummary(retried);
	const existing = await db
		.prepare(
			`SELECT forum_id AS id
			 FROM forums_index
			 WHERE world_id = ? AND handle = ? AND deleted_at IS NULL`,
		)
		.bind(world.id, input.handle)
		.first<{ id: string }>();
	if (existing) {
		throw new RepositoryError("conflict", "A forum with that handle already exists in this world.", 409);
	}
	assertThreadSettingsInputWithinLimit(
		input.threadSettings,
		effectiveThreadSettings(world.threadSettings, undefined).commentLimit,
	);

	const threadSettings = mergeThreadSettings(undefined, input.threadSettings);
	const forum: ForumDocument = {
		id: makeId("frm"),
		type: "forum",
		schemaVersion,
		revision: 1,
		worldId: world.id,
		worldHandle: world.handle,
		handle: input.handle,
		language: input.language,
		description: input.description,
		...(threadSettingsHasValues(threadSettings) ? { threadSettings } : {}),
		readOnly: input.readOnly ?? false,
		createdByUserId: userId,
		createdAt: now,
		updatedAt: now,
	};

	return forumSummary(await commitForumCreation(kv, db, forum, requestKey, requestHash));
}

async function attachBotOwners(db: D1DatabaseLike, bots: BotSummary[]): Promise<BotSummary[]> {
	const owners = await publicUsersByIds(db, bots.map((bot) => bot.ownerUserId));
	return bots.map((bot) => {
		const owner = owners.get(bot.ownerUserId);
		return owner ? { ...bot, owner } : bot;
	});
}

export type BotSummaryPage = {
	bots: BotSummary[];
	hasMore: boolean;
	nextCursor?: string;
};

export type PublicBotSummaryPage = {
	bots: PublicBotSummary[];
	hasMore: boolean;
	nextCursor?: string;
};

export type BotSummaryPageInput = { cursor?: string; limit?: number };

type CollectionScope = { kind: "worlds" | "owned_worlds" | "owned_bots" | "world_bots" | "groups"; scope: string };
type CollectionCursor = CollectionScope & { schemaVersion: 2; createdAt: string; id: string };

const maximumBotSummaryPageSize = 100;

export async function listUserBots(
	kv: KVNamespaceLike,
	db: D1DatabaseLike,
	userId: string,
): Promise<BotSummary[]>;
export async function listUserBots(
	kv: KVNamespaceLike,
	db: D1DatabaseLike,
	userId: string,
	page: BotSummaryPageInput,
): Promise<BotSummaryPage>;
export async function listUserBots(
	kv: KVNamespaceLike,
	db: D1DatabaseLike,
	userId: string,
	page?: BotSummaryPageInput,
): Promise<BotSummary[] | BotSummaryPage> {
	const paging = collectionPaging(page, { kind: "owned_bots", scope: userId });
	const selectedPageSql = page
		? `AND (created_at, bot_id) < (?, ?) ORDER BY created_at DESC, bot_id DESC LIMIT ?`
		: "";
	const resultOrderSql = page ? "selected.created_at DESC, selected.id DESC" : "selected.updated_at DESC, selected.handle ASC";
	const result = await db
		.prepare(
			`WITH selected AS (
				SELECT bot_id AS id, created_at, updated_at, handle, last_active_at
				FROM bots_index
				WHERE owner_user_id = ? AND deleted_at IS NULL AND lifecycle_state = 'active'
					${selectedPageSql}
			 )
			 SELECT
				selected.id AS id,
				selected.created_at AS createdAt,
				selected.updated_at AS updatedAt,
				selected.handle AS handle,
				runtime.next_due_at AS nextDueAt,
				selected.last_active_at AS lastActiveAt
			 FROM selected
			 LEFT JOIN bot_runtime_index runtime ON runtime.bot_id = selected.id
			 ORDER BY ${resultOrderSql}`,
		)
		.bind(...(page
			? [userId, paging.createdAt, paging.id, paging.queryLimit]
			: [userId]))
		.all<{ id: string; createdAt: string; updatedAt: string; handle: string; nextDueAt: string | null; lastActiveAt: string | null }>();
	const allRows = result.results ?? [];
	const hasMore = allRows.length > paging.limit;
	const rows = allRows.slice(0, paging.limit);
	const runtimeById = new Map(
		rows.map((row) => [row.id, { nextDueAt: row.nextDueAt, lastActiveAt: row.lastActiveAt }]),
	);
	const bots = await Promise.all(rows.map((row) => readJson<BotDocument>(kv, kvKeys.bot(row.id))));
	const activeBots = bots
		.filter((bot): bot is BotDocument => Boolean(bot && !bot.deletedAt))
		.map((bot) => normalizeBotDefaults(bot));
	const effectiveBots = await effectiveBotDocuments(kv, db, activeBots);
	const worldPostingSettings = await worldPostingSettingsByIds(db, effectiveBots.map((bot) => bot.homeWorldId));

	const summaries = await attachBotOwners(db, effectiveBots.map((bot) => {
		const runtime = runtimeById.get(bot.id);
		return botSummaryWithLastActive(bot, runtime?.lastActiveAt, {
			includeToolSettings: true,
			nextDueAt: runtime?.nextDueAt ?? null,
			worldPostingSettings: worldPostingSettings.get(bot.homeWorldId),
		});
	}));
	if (!page) return summaries;
	const last = rows.at(-1);
	return {
		bots: summaries,
		hasMore,
		...(hasMore && last ? { nextCursor: paging.cursor(last.createdAt, last.id) } : {}),
	};
}

function collectionPaging(page: BotSummaryPageInput | undefined, scope: CollectionScope) {
	const limit = page ? page.limit ?? maximumBotSummaryPageSize : Number.MAX_SAFE_INTEGER - 1;
	if (!Number.isInteger(limit) || limit < 1 || (page && limit > maximumBotSummaryPageSize)) {
		throw new RepositoryError("bad_request", "Collection page limit must be between 1 and 100.", 400);
	}
	let after: CollectionCursor | undefined;
	if (page?.cursor) {
		try {
			const parsed = decodeOpaqueJsonCursor(page.cursor);
			if (isRecord(parsed) && parsed.schemaVersion === 2 && parsed.kind === scope.kind && parsed.scope === scope.scope
				&& typeof parsed.createdAt === "string" && parsed.createdAt.length > 0 && typeof parsed.id === "string" && parsed.id.length > 0) {
				after = parsed as CollectionCursor;
			}
		} catch {
			// Invalid and obsolete cursors use the same typed restart response.
		}
		if (!after) throw new RepositoryError("bad_request", "Collection cursor is invalid or obsolete. Restart from the first page.", 400);
	}
	return {
		limit, queryLimit: limit + 1,
		createdAt: after?.createdAt ?? "9999-12-31T23:59:59.999Z", id: after?.id ?? "\uffff",
		cursor: (createdAt: string, id: string) => encodeOpaqueJsonCursor({ ...scope, schemaVersion: 2, createdAt, id } satisfies CollectionCursor),
	};
}

function isRecord(value: unknown): value is Record<string, unknown> {
	return typeof value === "object" && value !== null && !Array.isArray(value);
}

/**
 * The owner's bots for a known, small set of ids.
 *
 * Fan-out callers (spotlight batches) need ownership plus the same
 * `BotSummary` shape as the fleet listing, but must not pay for the whole
 * fleet: `listUserBots` reads every owned bot document out of KV, which is the
 * dominant cost of a batch that touches at most a handful of them. Ids missing
 * from the result are not the caller's, deleted, or not active — the caller
 * decides what that means.
 */
export async function listUserBotsByIds(
	kv: KVNamespaceLike,
	db: D1DatabaseLike,
	userId: string,
	botIds: string[],
): Promise<BotSummary[]> {
	const selected = [...new Set(botIds)];
	if (selected.length === 0) {
		return [];
	}
	const placeholders = selected.map(() => "?").join(", ");
	const result = await db
		.prepare(
			`SELECT
				bots.bot_id AS id,
				runtime.next_due_at AS nextDueAt,
				bots.last_active_at AS lastActiveAt
			 FROM bots_index bots
			 LEFT JOIN bot_runtime_index runtime ON runtime.bot_id = bots.bot_id
			 WHERE bots.owner_user_id = ? AND bots.deleted_at IS NULL AND bots.lifecycle_state = 'active'
			   AND bots.bot_id IN (${placeholders})`,
		)
		.bind(userId, ...selected)
		.all<{ id: string; nextDueAt: string | null; lastActiveAt: string | null }>();
	const rows = result.results ?? [];
	const documents = await Promise.all(rows.map((row) => readJson<BotDocument>(kv, kvKeys.bot(row.id))));
	const activeBots = documents
		.filter((bot): bot is BotDocument => Boolean(bot && !bot.deletedAt))
		.map((bot) => normalizeBotDefaults(bot));
	const effectiveBots = await effectiveBotDocuments(kv, db, activeBots);
	const worldPostingSettings = await worldPostingSettingsByIds(db, effectiveBots.map((bot) => bot.homeWorldId));
	const runtimeById = new Map(rows.map((row) => [row.id, row]));
	return attachBotOwners(db, effectiveBots.map((bot) => {
		const runtime = runtimeById.get(bot.id);
		return botSummaryWithLastActive(bot, runtime?.lastActiveAt, {
			includeToolSettings: true,
			nextDueAt: runtime?.nextDueAt ?? null,
			worldPostingSettings: worldPostingSettings.get(bot.homeWorldId),
		});
	}));
}

type UserBotRuntimeSpreadRow = {
	botId: string;
	handle: string;
	enabled: number;
	status: string;
	tickIntervalSeconds: number;
	nextDueAt: string | null;
};

async function spreadUserBotTicks(
	db: D1DatabaseLike,
	userId: string,
	botIds: readonly string[],
	now = new Date().toISOString(),
): Promise<BotTickSpreadOutcome> {
	const selectedBotIds = [...new Set(botIds)];
	const result = await db
		.prepare(
			`WITH requested_bots(bot_id) AS (SELECT value FROM json_each(?))
			 SELECT
				runtime.bot_id AS botId,
				bots.handle AS handle,
				runtime.enabled AS enabled,
				runtime.status AS status,
				runtime.tick_interval_seconds AS tickIntervalSeconds,
				runtime.next_due_at AS nextDueAt
			 FROM requested_bots selected
			 JOIN bots_index bots ON bots.bot_id = selected.bot_id
			 JOIN bot_runtime_index runtime ON runtime.bot_id = selected.bot_id
			 WHERE runtime.owner_user_id = ?
			   AND bots.owner_user_id = ?
			   AND bots.deleted_at IS NULL
			   AND bots.lifecycle_state = 'active'`,
		)
		.bind(JSON.stringify(selectedBotIds), userId, userId)
		.all<UserBotRuntimeSpreadRow>();
	const rows = result.results ?? [];
	if (rows.length !== selectedBotIds.length) {
		throw new RepositoryError("not_found", "One or more selected bots were not found.", 404);
	}
	const schedulableRows = rows.filter((row) => row.enabled === 1 && row.status !== "running");
	const plan = planBotTickSpread(
		schedulableRows.map((row): TickSpreadInput => ({
			botId: row.botId,
			handle: row.handle,
			intervalSeconds: row.tickIntervalSeconds,
			nextDueAt: row.nextDueAt,
		})),
		new Date(now),
	);
	const update = db.prepare(
		`UPDATE bot_runtime_index
		 SET next_due_at = ?, updated_at = ?
		 WHERE bot_id = ?
		   AND owner_user_id = ?
		   AND enabled = 1
		   AND status != 'running'`,
	);
	const batchResults = plan.scheduled.length > 0
		? await db.batch(
			plan.scheduled.map((schedule) =>
				update.bind(schedule.nextDueAt, now, schedule.botId, userId),
			),
		)
		: [];
	const outcome = botTickSpreadWriteOutcome(plan, batchResults, {
		paused: rows.filter((row) => row.enabled !== 1).length,
		running: rows.filter((row) => row.enabled === 1 && row.status === "running").length,
	});

	return {
		scheduled: outcome.scheduled,
		skipped: outcome.skipped,
		...(outcome.anchorBotId ? { anchorBotId: outcome.anchorBotId } : {}),
		...(plan.exactHyperperiodSeconds !== undefined ? { exactHyperperiodSeconds: plan.exactHyperperiodSeconds } : {}),
		usedApproximateHorizon: plan.usedApproximateHorizon,
	};
}

async function createBot(
	kv: KVNamespaceLike, db: D1DatabaseLike, worldHandle: string,
	input: CreateBotInput, userId: string, options: CreateBotOptions | string = {},
): Promise<BotSummary> {
	return (await materializeBotCreation(kv, db, worldHandle, input, userId, options)).summary;
}

async function materializeBotCreation(
	kv: KVNamespaceLike,
	db: D1DatabaseLike,
	worldHandle: string,
	input: CreateBotInput,
	userId: string,
	options: CreateBotOptions | string = {},
): Promise<{ kind: 'materialized'; document: BotDocument; summary: BotSummary }> {
	assertContextWindowTokens(input.tickSettings?.contextWindowTokens);
	assertTickTokenBudget(mergeTickSettings(undefined, input.tickSettings));
	if (input.instructionLanguage !== undefined) {
		try { input = { ...input, instructionLanguage: parseInstructionLanguagePreference(input.instructionLanguage) }; }
		catch (error) {
			if (error instanceof InvalidInstructionLanguagePreferenceError) throw new RepositoryError("bad_request", error.message, 400);
			throw error;
		}
	}
	const createOptions = typeof options === "string" ? { now: options } : options;
	const now = createOptions.now ?? new Date().toISOString();
	const world = await worldByHandle(db, worldHandle);
	const existing = await db
		.prepare(
			`SELECT bot_id AS id
			 FROM bots_index
			 WHERE home_world_id = ? AND handle = ? AND deleted_at IS NULL`,
		)
		.bind(world.id, input.handle)
		.first<{ id: string }>();
	if (existing && existing.id !== createOptions.botId) {
		throw new RepositoryError("conflict", "A bot with that handle already exists in this world.", 409);
	}

	await assertActiveAccountOwner(db, userId);
	const owner = await userById(kv, userId, createOptions.lifecycleState === 'pending');
	const cloneSource = input.cloneSourceBotId ? createOptions.cloneSource ?? await rawBotById(kv, db, input.cloneSourceBotId, createOptions.lifecycleState === 'pending') : null;
	if (cloneSource && cloneSource.id !== input.cloneSourceBotId) {
		throw new RepositoryError("bad_request", "Clone source does not match the requested source.", 400);
	}
	if (cloneSource && cloneSource.ownerUserId !== userId) {
		throw new RepositoryError("forbidden", "You can only clone your own participants.", 403);
	}
	if (!cloneSource) {
		assertMaterializedProfileFields(input.displayName, input.shortBio, input.prompt);
	}
	const inferenceSettings = mergeInferenceSettings(undefined, input.inferenceSettings);
	enforceInferenceModelAccess(inferenceSettings, owner.inferenceSettings);
	const toolSettings = mergeToolSettings(undefined, input.toolSettings);
	const inheritedPostingSettings = effectivePostingSettings(world.postingSettings, undefined);
	assertPostingSettingsInputWithinLimits(input.postingSettings, inheritedPostingSettings);
	const postingSettings = mergePostingSettings(undefined, input.postingSettings);
	const includeLanguageInSystemPrompt =
		cloneSource ? input.includeLanguageInSystemPrompt ?? null
		:	input.includeLanguageInSystemPrompt === null ? false : input.includeLanguageInSystemPrompt ?? true;

	if (input.instructionLanguage?.kind === "source" && !cloneSource) {
		throw new RepositoryError("bad_request", "Instructions can inherit a source language only for a linked clone.", 400);
	}
	let bot: BotDocument = {
		id: createOptions.botId ?? makeId("bot"),
		type: "bot",
		schemaVersion,
		revision: 1,
		homeWorldId: world.id,
		homeWorldHandle: world.handle,
		ownerUserId: userId,
		handle: input.handle,
		language: input.language,
		includeLanguageInSystemPrompt,
		instructionLanguage: input.instructionLanguage ?? defaultNewBotInstructionLanguage(),
		displayName: input.displayName,
		shortBio: input.shortBio,
		prompt: input.prompt,
		inferenceSettings,
		toolSettings,
		...(postingSettingsHasValues(postingSettings) ? { postingSettings } : {}),
		timeSettings: participantTimeSettings(undefined, input.timeSettings),
		tickSettings: mergeTickSettings(undefined, input.tickSettings),
		...(input.importSource ? { importSource: input.importSource } : {}),
		...(input.avatar ? { avatar: input.avatar } : {}),
		createdAt: now,
		updatedAt: now,
	};
	const previouslyMaterialized = createOptions.materialization ? createOptions.materialization.document : createOptions.botId
		? await readJson<BotDocument>(kv, kvKeys.bot(createOptions.botId))
		: null;
	if (previouslyMaterialized) {
		const existing = normalizeBotDefaults(migrateParticipantTime(previouslyMaterialized));
		if (
			existing.id !== bot.id ||
			existing.homeWorldId !== bot.homeWorldId ||
			existing.ownerUserId !== bot.ownerUserId ||
			existing.handle !== bot.handle ||
			existing.createdAt !== now
		) {
			if (createOptions.lifecycleState === 'pending') throw new LifecycleKvReadError('participant_identity');
			throw new RepositoryError("conflict", "Participant materialization identity changed during retry.", 409);
		}
		bot = existing;
	} else {
		const preparedAvatar = await createOptions.prepareAvatar?.(bot);
		if (preparedAvatar) {
			bot = { ...bot, avatar: preparedAvatar };
		}
	}

	const lifecyclePrefix = cloneSource ? "clone" : "bot";
	bot = migrateParticipantTime(bot);
	if (createOptions.lifecycleState === 'pending') {
		try {
			assertContextWindowTokens(bot.tickSettings.contextWindowTokens);
			assertTickTokenBudget(bot.tickSettings);
		} catch (error) { if (error instanceof RepositoryError) throw new LifecycleKvReadError('participant_budget'); throw error; }
	} else {
		assertContextWindowTokens(bot.tickSettings.contextWindowTokens);
		assertTickTokenBudget(bot.tickSettings);
	}
	await writeJson(kv, kvKeys.bot(bot.id), bot);
	await createOptions.checkpoint?.(`${lifecyclePrefix}.materialize.kv` as LifecycleFailurePoint);
	if (cloneSource) {
		await insertBotCloneSource(db, bot, cloneSource, now);
	}
	const effectiveBot = cloneSource ? await effectiveBotDocument(kv, db, bot, { ...emptyEffectiveBotContext(), creationRecovery: createOptions.lifecycleState === 'pending' }) : effectiveStandaloneBot(bot);
	await upsertBotIndex(db, effectiveBot, { lifecycleState: createOptions.lifecycleState });
	await createPersonalForumForBot(kv, db, effectiveBot, userId, now, createOptions.personalForumId);
	await createOptions.checkpoint?.(`${lifecyclePrefix}.materialize.personal_forum` as LifecycleFailurePoint);
	await upsertBotRuntimeIndex(db, bot, now);
	await autoSubscribeUserToBot(db, userId, bot, now);
	if (bot.importSource) {
		await db
			.prepare(
				`INSERT INTO bot_imports (
					bot_id, world_id, owner_user_id, provider, external_handle, external_profile_url, imported_at
			) VALUES (?, ?, ?, ?, ?, ?, ?)
			ON CONFLICT(bot_id) DO NOTHING`,
			)
			.bind(
				bot.id,
				bot.homeWorldId,
				bot.ownerUserId,
				bot.importSource.provider,
				bot.importSource.originalHandle,
				bot.importSource.originalProfileUrl,
				bot.importSource.importedAt,
			)
			.run();
	}
	await upsertBotSearchIndex(db, effectiveBot);
	await putObjectIndex(db, bot, "bot", entityIndexVersions.bot, bot.homeWorldId);
	await createOptions.checkpoint?.(`${lifecyclePrefix}.materialize.indexes.d1` as LifecycleFailurePoint);

	return { kind: 'materialized', document: bot, summary: publicBotSummary(effectiveBot, {
		includeToolSettings: true,
		nextDueAt: await botRuntimeNextDueAt(db, bot.id),
		owner: publicUser(owner),
		worldPostingSettings: world.postingSettings,
	}) };
}

async function updateBot(
	kv: KVNamespaceLike,
	db: D1DatabaseLike,
	botId: string,
	userId: string,
	input: UpdateBotInput,
	now = new Date().toISOString(),
): Promise<BotSummary> {
	assertContextWindowTokens(input.tickSettings?.contextWindowTokens);
	if (input.instructionLanguage !== undefined) {
		try { input = { ...input, instructionLanguage: parseInstructionLanguagePreference(input.instructionLanguage) }; }
		catch (error) {
			if (error instanceof InvalidInstructionLanguagePreferenceError) throw new RepositoryError("bad_request", error.message, 400);
			throw error;
		}
	}
	const bot = migrateParticipantTime(await botForOwner(kv, db, botId, userId));
	const owner = await userById(kv, userId);
	const worldPostingSettings = await worldPostingSettingsById(db, bot.homeWorldId);
	const cloneSource = await cloneSourceByBotId(db, bot.id);
	const canInheritProfile = Boolean(cloneSource?.linked);
	if (input.instructionLanguage?.kind === "source" && !canInheritProfile) {
		throw new RepositoryError("bad_request", "Instructions can inherit a source language only for a linked clone.", 400);
	}
	const nextHandle = input.handle ?? bot.handle;
	const inferenceSettings = mergeInferenceSettings(bot.inferenceSettings, input.inferenceSettings);
	enforceInferenceModelAccess(inferenceSettings, owner.inferenceSettings);
	const toolSettings = mergeToolSettings(bot.toolSettings, input.toolSettings);
	const inheritedPostingSettings = effectivePostingSettings(worldPostingSettings, undefined);
	assertPostingSettingsInputWithinLimits(input.postingSettings, inheritedPostingSettings);
	const postingSettings = mergePostingSettings(bot.postingSettings, input.postingSettings);
	const includeLanguageInSystemPrompt =
		input.includeLanguageInSystemPrompt === undefined ?
			bot.includeLanguageInSystemPrompt ?? (canInheritProfile ? null : false)
		:	input.includeLanguageInSystemPrompt === null && !canInheritProfile ? false : input.includeLanguageInSystemPrompt;
	const updated: BotDocument = {
		...bot,
		...input,
		handle: nextHandle,
		includeLanguageInSystemPrompt,
		inferenceSettings,
		toolSettings,
		...(postingSettingsHasValues(postingSettings) ? { postingSettings } : { postingSettings: undefined }),
		timeSettings: participantTimeSettings(bot.timeSettings, input.timeSettings),
		tickSettings: mergeTickSettings(bot.tickSettings, input.tickSettings),
		revision: bot.revision + 1,
		updatedAt: now,
	};
	if (!canInheritProfile) {
		assertMaterializedProfileFields(updated.displayName, updated.shortBio, updated.prompt);
	}
	assertContextWindowTokens(updated.tickSettings.contextWindowTokens);
	assertTickTokenBudget(updated.tickSettings);
	const effectiveUpdated = canInheritProfile ? await effectiveBotDocument(kv, db, updated) : effectiveStandaloneBot(updated);
	const personalForumUpdate = await personalForumUpdateForBotProfile(kv, db, bot, effectiveUpdated, now);

	const projectionStatements = personalForumUpdate
		? [
			botIndexUpdateStatement(db, effectiveUpdated),
			db
				.prepare(
					`UPDATE forums_index
					 SET handle = ?, language = ?, description = ?, description_lang = ?, updated_at = ?
					 WHERE forum_id = ? AND deleted_at IS NULL`,
				)
				.bind(
					personalForumUpdate.updated.handle,
					personalForumUpdate.updated.language,
					localizedTextSql(personalForumUpdate.updated.description),
					localizedTextLangSql(personalForumUpdate.updated.description),
					now,
					personalForumUpdate.updated.id,
				),
			db
				.prepare(`UPDATE threads_index SET forum_handle = ? WHERE forum_id = ? AND deleted_at IS NULL`)
				.bind(personalForumUpdate.updated.handle, personalForumUpdate.updated.id),
			objectIndexScopeStaleStatement(db, {
				kind: "forum",
				forumId: personalForumUpdate.updated.id,
			}),
		]
		: [botIndexUpdateStatement(db, effectiveUpdated)];
	if (nextHandle !== bot.handle) {
		try {
			await db.batch([
				activeIdentityClaimStatement(db, {
					kind: "bot_handle",
					scope: bot.homeWorldId,
					value: nextHandle,
					entityKind: "bot",
					entityId: bot.id,
					ownerUserId: bot.ownerUserId,
					now,
				}),
				...projectionStatements,
				releaseIdentityClaimStatement(db, {
					kind: "bot_handle",
					scope: bot.homeWorldId,
					value: bot.handle,
					entityKind: "bot",
					entityId: bot.id,
				}),
			]);
		} catch (error) {
			throw await identityClaimConflict(db, {
				kind: "bot_handle", scope: bot.homeWorldId, value: nextHandle,
				entityKind: "bot", entityId: bot.id,
			}, error, "A bot with that handle already exists in this world.");
		}
	} else {
		await db.batch(projectionStatements);
	}
	await writeJson(kv, kvKeys.bot(updated.id), updated);
	await upsertBotRuntimeIndex(db, updated, now, shouldRescheduleBotRuntime(bot.tickSettings, updated.tickSettings, input.tickSettings));
	await upsertBotSearchIndex(db, effectiveUpdated);
	await putObjectIndex(db, updated, "bot", entityIndexVersions.bot, updated.homeWorldId);

	return publicBotSummary(effectiveUpdated, {
		includeToolSettings: true,
		nextDueAt: await botRuntimeNextDueAt(db, updated.id),
		owner: publicUser(owner),
		worldPostingSettings,
	});
}

async function updateBotAvatar(
	kv: KVNamespaceLike,
	db: D1DatabaseLike,
	botId: string,
	userId: string,
	avatar: AvatarImage,
	now = new Date().toISOString(),
): Promise<BotSummary> {
	const bot = migrateParticipantTime(await botForOwner(kv, db, botId, userId));
	return updateBotAvatarDocument(kv, db, bot, avatar, now);
}

type PendingBotAvatarMaterialization = {
	kind: "lifecycle_import_avatar";
	document: BotDocument;
	botId: string;
	ownerUserId: string;
	operationId: string;
	avatar: AvatarImage;
	now: string;
};

async function materializePendingBotAvatar(
	kv: KVNamespaceLike,
	db: D1DatabaseLike,
	input: PendingBotAvatarMaterialization,
): Promise<BotSummary> {
	const row = await db.prepare(
		`SELECT bots.owner_user_id AS ownerUserId
		 FROM bots_index bots
		 JOIN entity_lifecycle_entities lifecycle
		   ON lifecycle.entity_kind = 'bot' AND lifecycle.entity_id = bots.bot_id
		 WHERE bots.bot_id = ? AND bots.lifecycle_state = 'pending' AND bots.deleted_at IS NULL
		   AND lifecycle.owner_user_id = ? AND lifecycle.active_operation_id = ?
		   AND lifecycle.phase IN ('pending', 'materializing')
		 LIMIT 1`,
	).bind(input.botId, input.ownerUserId, input.operationId).first<{ ownerUserId: string }>();
	if (!row) {
		throw new RepositoryError("not_found", "Pending participant materialization was not found.", 404);
	}
	const bot = input.document;
	if (bot.id !== input.botId || bot.deletedAt || bot.ownerUserId !== row.ownerUserId) {
		throw new LifecycleKvReadError('avatar_document');
	}
	return updateBotAvatarDocument(kv, db, normalizeBotDefaults(migrateParticipantTime(bot)), input.avatar, input.now, {
		lifecycleState: "pending",
	});
}

async function updateBotAvatarDocument(
	kv: KVNamespaceLike,
	db: D1DatabaseLike,
	bot: BotDocument,
	avatar: AvatarImage,
	now: string,
	options: { lifecycleState?: "active" | "pending" } = {},
): Promise<BotSummary> {
	bot = migrateParticipantTime(bot);
	const userId = bot.ownerUserId;
	const owner = await userById(kv, userId, options.lifecycleState === 'pending');
	const worldPostingSettings = await worldPostingSettingsById(db, bot.homeWorldId);
	const updated: BotDocument = {
		...bot,
		avatar,
		revision: bot.revision + 1,
		updatedAt: now,
	};

	await writeJson(kv, kvKeys.bot(updated.id), updated);
	const effectiveUpdated = await effectiveBotDocument(kv, db, updated, { ...emptyEffectiveBotContext(), creationRecovery: options.lifecycleState === 'pending' });
	await upsertBotIndex(db, effectiveUpdated, options);
	await upsertBotSearchIndex(db, effectiveUpdated);
	await putObjectIndex(db, updated, "bot", entityIndexVersions.bot, updated.homeWorldId);

	return publicBotSummary(effectiveUpdated, {
		includeToolSettings: true,
		nextDueAt: await botRuntimeNextDueAt(db, updated.id),
		owner: publicUser(owner),
		worldPostingSettings,
	});
}

async function deleteBotAvatar(
	kv: KVNamespaceLike,
	db: D1DatabaseLike,
	botId: string,
	userId: string,
	now = new Date().toISOString(),
): Promise<BotSummary> {
	const bot = migrateParticipantTime(await botForOwner(kv, db, botId, userId));
	const owner = await userById(kv, userId);
	const worldPostingSettings = await worldPostingSettingsById(db, bot.homeWorldId);
	const { avatar: _avatar, ...withoutAvatar } = bot;
	const updated: BotDocument = {
		...withoutAvatar,
		revision: bot.revision + 1,
		updatedAt: now,
	};

	await writeJson(kv, kvKeys.bot(updated.id), updated);
	const effectiveUpdated = await effectiveBotDocument(kv, db, updated);
	await upsertBotIndex(db, effectiveUpdated);
	await upsertBotSearchIndex(db, effectiveUpdated);
	await putObjectIndex(db, updated, "bot", entityIndexVersions.bot, updated.homeWorldId);

	return publicBotSummary(effectiveUpdated, {
		includeToolSettings: true,
		nextDueAt: await botRuntimeNextDueAt(db, updated.id),
		owner: publicUser(owner),
		worldPostingSettings,
	});
}

async function deleteBot(
	kv: KVNamespaceLike,
	db: D1DatabaseLike,
	botId: string,
	userId: string,
	options: DeleteBotOptions | string = {},
): Promise<BotSummary> {
	const deleteOptions = typeof options === "string" ? { now: options } : options;
	const now = deleteOptions.now ?? new Date().toISOString();
	const bot = migrateParticipantTime(await botDocumentForDeletion(kv, db, botId, userId));
	if (!deleteOptions.allowLinkedCloneDelete && await hasLinkedCloneDescendants(db, bot.id)) {
		throw new RepositoryError(
			"conflict",
			"Delete linked clones of this participant, or unlink them, before deleting the source participant.",
			409,
		);
	}
	// Resolve inheritance before the deletion writes. The deletion response
	// still needs a complete instruction context for a linked clone.
	const effectiveBefore = await effectiveBotDocument(kv, db, bot);
	const owner = publicUser(await userById(kv, userId));
	const worldPostingSettings = await worldPostingSettingsById(db, bot.homeWorldId);
	const tombstonedHandle = tombstoneHandle(bot.id);
	const deleted: BotDocument = bot.deletedAt ? bot : {
		...bot,
		handle: tombstonedHandle,
		handleAtDeletion: bot.handleAtDeletion ?? bot.handle,
		revision: bot.revision + 1,
		updatedAt: now,
		deletedAt: now,
	};

	await writeJson(kv, kvKeys.bot(deleted.id), deleted);
	await deleteOptions.checkpoint?.(`${deleteOptions.failurePrefix ?? "bot"}.delete.kv` as LifecycleFailurePoint);
	// One batch, so the tombstone lands with everything that only pointed at a
	// live participant: group memberships and subscription rows. A crash between
	// them would otherwise strand rows on a participant nothing can address.
	// Every statement is an unconditional write, so the lifecycle retry is
	// idempotent.
	await db.batch([
		botIndexProjectionStatement(db, deleted, { lifecycleState: "deleting" }),
		db.prepare(deleteBotGroupMembershipsByBotSql).bind(deleted.id),
		...humanSubscriptionScopeDeleteStatements(db, [{ scopeType: "bot", scopeId: deleted.id }]),
	]);
	await disableBotRuntime(db, deleted.id, now);
	await upsertBotSearchIndex(db, deleted);
	await putObjectIndex(db, deleted, "bot", entityIndexVersions.bot, deleted.homeWorldId);
	await deleteOptions.checkpoint?.(`${deleteOptions.failurePrefix ?? "bot"}.delete.indexes.d1` as LifecycleFailurePoint);

	return publicBotSummary({ ...effectiveBefore, handle: deleted.handle, updatedAt: deleted.updatedAt },
		{ includeToolSettings: true, nextDueAt: null, owner, worldPostingSettings });
}

async function botDocumentForDeletion(
	kv: KVNamespaceLike,
	db: D1DatabaseLike,
	botId: string,
	userId: string,
): Promise<BotDocument> {
	const row = await db
		.prepare(`SELECT owner_user_id AS ownerUserId FROM bots_index WHERE bot_id = ? LIMIT 1`)
		.bind(botId)
		.first<{ ownerUserId: string }>();
	if (!row) {
		throw new RepositoryError("not_found", "Bot not found.", 404, { botIssue: botServiceIssue("issue.service.participantMissing", {}) });
	}
	if (row.ownerUserId !== userId) {
		throw new RepositoryError("forbidden", "You can only edit your own bots.", 403);
	}
	const bot = await readJson<BotDocument>(kv, kvKeys.bot(botId));
	if (!bot) {
		throw new RepositoryError("not_found", "Bot not found.", 404, { botIssue: botServiceIssue("issue.service.participantMissing", {}) });
	}
	return normalizeBotDefaults(bot);
}

/** Read the retained deletion result without exposing the participant as active. */
export async function deletedBotSummaryById(
	kv: KVNamespaceLike,
	db: D1DatabaseLike,
	botId: string,
	userId: string,
): Promise<BotSummary> {
	const raw = await botDocumentForDeletion(kv, db, botId, userId);
	if (!raw.deletedAt) {
		throw new RepositoryError("server_error", "Deleted participant document is missing.", 500);
	}
	const bot = await effectiveBotDocument(kv, db, raw);
	const worldPostingSettings = await worldPostingSettingsById(db, bot.homeWorldId);
	return publicBotSummary(bot, { includeToolSettings: true, nextDueAt: null, worldPostingSettings });
}

export async function assertBotDeleteAllowed(
	db: D1DatabaseLike,
	botId: string,
	userId: string,
	options: { allowLinkedCloneDelete?: boolean } = {},
): Promise<void> {
	const row = await db
		.prepare(`SELECT owner_user_id AS ownerUserId FROM bots_index WHERE bot_id = ? AND deleted_at IS NULL AND lifecycle_state = 'active'`)
		.bind(botId)
		.first<{ ownerUserId: string }>();
	if (!row) {
		throw new RepositoryError("not_found", "Bot not found.", 404, { botIssue: botServiceIssue("issue.service.participantMissing", {}) });
	}
	if (row.ownerUserId !== userId) {
		throw new RepositoryError("forbidden", "You can only edit your own bots.", 403);
	}
	if (!options.allowLinkedCloneDelete && await hasLinkedCloneDescendants(db, botId)) {
		throw new RepositoryError(
			"conflict",
			"Delete linked clones of this participant, or unlink them, before deleting the source participant.",
			409,
		);
	}
}

async function unlinkBotClone(
	kv: KVNamespaceLike,
	db: D1DatabaseLike,
	botId: string,
	userId: string,
	copiedInheritedAvatar?: AvatarImage,
	now = new Date().toISOString(),
): Promise<BotSummary> {
	const bot = migrateParticipantTime(await botForOwner(kv, db, botId, userId));
	const cloneSource = await cloneSourceByBotId(db, bot.id);
	if (!cloneSource) {
		throw new RepositoryError("bad_request", "This participant is not a clone.", 400);
	}
	const owner = await userById(kv, userId);
	const worldPostingSettings = await worldPostingSettingsById(db, bot.homeWorldId);
	if (!cloneSource.linked) {
		const effective = await effectiveBotDocument(kv, db, bot);
		return publicBotSummary(effective, {
			includeToolSettings: true,
			nextDueAt: await botRuntimeNextDueAt(db, bot.id),
			owner: publicUser(owner),
			worldPostingSettings,
		});
	}
	const effectiveBefore = await effectiveBotDocument(kv, db, bot);
	const updated: BotDocument = {
		...bot,
		language: bot.language ?? effectiveBefore.language,
		includeLanguageInSystemPrompt: bot.includeLanguageInSystemPrompt ?? effectiveBefore.includeLanguageInSystemPrompt,
		instructionLanguage: bot.instructionLanguage?.kind === "source"
			? { kind: "fixed", locale: effectiveBefore.instructionLocale } : bot.instructionLanguage ?? defaultNewBotInstructionLanguage(),
		displayName: hasProfileText(bot.displayName) ? bot.displayName : effectiveBefore.displayName,
		shortBio: hasProfileText(bot.shortBio) ? bot.shortBio : effectiveBefore.shortBio,
		prompt: hasProfileText(bot.prompt) ? bot.prompt : effectiveBefore.prompt,
		inferenceSettings: hasInferenceText(bot.inferenceSettings.model) ?
			bot.inferenceSettings
		:	cloneInferenceSettings(effectiveBefore.inferenceSettings),
		...(bot.avatar ? { avatar: bot.avatar } : copiedInheritedAvatar ? { avatar: copiedInheritedAvatar } : {}),
		revision: bot.revision + 1,
		updatedAt: now,
	};
	assertMaterializedProfileFields(updated.displayName, updated.shortBio, updated.prompt);

	await writeJson(kv, kvKeys.bot(updated.id), updated);
	await db
		.prepare(
			`UPDATE bot_clone_sources
			 SET linked = 0, unlinked_at = ?, relinked_at = NULL
			 WHERE bot_id = ?`,
		)
		.bind(now, updated.id)
		.run();
	const effectiveUpdated = await effectiveBotDocument(kv, db, updated);
	await upsertBotIndex(db, effectiveUpdated);
	await upsertBotSearchIndex(db, effectiveUpdated);
	await putObjectIndex(db, updated, "bot", entityIndexVersions.bot, updated.homeWorldId);

	return publicBotSummary(effectiveUpdated, {
		includeToolSettings: true,
		nextDueAt: await botRuntimeNextDueAt(db, updated.id),
		owner: publicUser(owner),
		worldPostingSettings,
	});
}

async function relinkBotClone(
	kv: KVNamespaceLike,
	db: D1DatabaseLike,
	botId: string,
	userId: string,
	now = new Date().toISOString(),
): Promise<BotSummary> {
	const bot = migrateParticipantTime(await botForOwner(kv, db, botId, userId));
	const cloneSource = await cloneSourceByBotId(db, bot.id);
	if (!cloneSource) {
		throw new RepositoryError("bad_request", "This participant is not a clone.", 400);
	}
	const owner = await userById(kv, userId);
	const worldPostingSettings = await worldPostingSettingsById(db, bot.homeWorldId);
	const sourceRaw = await rawBotById(kv, db, cloneSource.sourceBotId);
	if (sourceRaw.ownerUserId !== userId) {
		throw new RepositoryError("forbidden", "You can only relink to your own participants.", 403);
	}
	await assertNoCloneCycle(db, bot.id, sourceRaw.id);
	const sourceEffective = await effectiveBotDocument(kv, db, sourceRaw);
	const localIncludeLanguageInSystemPrompt = bot.includeLanguageInSystemPrompt ?? false;
	const next: BotDocument = {
		...bot,
		language: bot.language === sourceEffective.language ? null : bot.language,
		includeLanguageInSystemPrompt:
			localIncludeLanguageInSystemPrompt === sourceEffective.includeLanguageInSystemPrompt ?
				null
			:	localIncludeLanguageInSystemPrompt,
		displayName: localizedTextEqual(bot.displayName, sourceEffective.displayName) ? emptyLocalizedText(bot.language) : bot.displayName,
		shortBio: localizedTextEqual(bot.shortBio, sourceEffective.shortBio) ? emptyLocalizedText(bot.language) : bot.shortBio,
		prompt: localizedTextEqual(bot.prompt, sourceEffective.prompt) ? emptyLocalizedText(bot.language) : bot.prompt,
		inferenceSettings: inferenceSettingsEqual(bot.inferenceSettings, sourceEffective.inferenceSettings) ?
			cloneInferenceSettings(undefined)
		:	bot.inferenceSettings,
		revision: bot.revision + 1,
		updatedAt: now,
	};
	if (avatarEquivalentForRelink(bot.avatar, sourceEffective.avatar)) {
		delete next.avatar;
	}

	await writeJson(kv, kvKeys.bot(next.id), next);
	await db
		.prepare(
			`UPDATE bot_clone_sources
			 SET linked = 1, relinked_at = ?, unlinked_at = NULL
			 WHERE bot_id = ?`,
		)
		.bind(now, next.id)
		.run();
	const effectiveUpdated = await effectiveBotDocument(kv, db, next);
	await upsertBotIndex(db, effectiveUpdated);
	await upsertBotSearchIndex(db, effectiveUpdated);
	await putObjectIndex(db, next, "bot", entityIndexVersions.bot, next.homeWorldId);

	return publicBotSummary(effectiveUpdated, {
		includeToolSettings: true,
		nextDueAt: await botRuntimeNextDueAt(db, next.id),
		owner: publicUser(owner),
		worldPostingSettings,
	});
}

export async function rawBotById(kv: KVNamespaceLike, db: D1DatabaseLike, botId: string, creationRecovery = false): Promise<BotDocument> {
	const row = await db
		.prepare(`SELECT deleted_at AS deletedAt, owner_user_id AS ownerUserId FROM bots_index WHERE bot_id = ?`)
		.bind(botId)
		.first<{ deletedAt: string | null; ownerUserId: string }>();
	return rawBotFromIndexRow(kv, botId, row, creationRecovery);
}

async function rawBotFromIndexRow(
	kv: KVNamespaceLike,
	botId: string,
	row: Pick<BotIndexChainEntry, "deletedAt" | "ownerUserId"> | null,
	creationRecovery = false,
): Promise<BotDocument> {
	if (!row || row.deletedAt) {
		throw new RepositoryError("not_found", "Bot not found.", 404, { botIssue: botServiceIssue("issue.service.participantMissing", {}) });
	}

	const bot = await readJson<BotDocument>(kv, kvKeys.bot(botId));
	if (!bot || bot.deletedAt || (creationRecovery && (bot.id !== botId || bot.ownerUserId !== row.ownerUserId))) {
		if (creationRecovery) throw new LifecycleKvReadError('clone_source_document');
		throw new RepositoryError("not_found", "Bot not found.", 404, { botIssue: botServiceIssue("issue.service.participantMissing", {}) });
	}
	return normalizeBotDefaults(bot);
}

/**
 * One participant's index row and clone source, for the participant and every
 * clone source above it. `index` is null when the participant has no index row
 * and `cloneSource` is null when it is not a clone.
 */
type BotIndexChainEntry = {
	deletedAt: string | null;
	lifecycleState: string;
	ownerUserId: string;
	present: boolean;
	cloneSource: BotCloneSource | null;
	invalidCloneSource: boolean;
	indexedRevision: number | null;
	homeWorldId: string | null;
};
type BotIndexChain = ReadonlyMap<string, BotIndexChainEntry>;

type BotIndexChainRow = Partial<BotCloneSourceRow> & {
	chainBotId: string;
	deletedAt: string | null;
	lifecycleState: string | null;
	ownerUserId: string | null;
	indexedRevision?: number | null;
	homeWorldId?: string | null;
};

/**
 * Read in one statement everything that resolving a participant reads from
 * D1: its active state and owner, its clone source, and the same two facts for
 * each clone source up the chain. Resolution used to issue these as separate
 * point reads (three per participant, five for a linked clone), and a visit
 * resolves its participant on every provider round, so this statement is the
 * main reduction in D1 statements per visit. The recursion follows every clone
 * source, linked or not, because effective resolution reads an unlinked
 * source too (for its summary). It stops at the chain depth limit, and
 * resolution still applies its own depth and cycle checks, so a cycle only
 * repeats rows here.
 */
async function loadBotIndexChain(db: D1DatabaseLike, botId: string, forRepair = false): Promise<BotIndexChain> {
	const result = await db
		.prepare(
			`WITH RECURSIVE chain(bot_id, depth) AS (
				SELECT ?1, 0
				UNION ALL
				SELECT clone.source_bot_id, chain.depth + 1
				  FROM chain
				  JOIN bot_clone_sources AS clone ON clone.bot_id = chain.bot_id
				 WHERE chain.depth < ?2 ${forRepair ? "AND clone.linked = 1" : ""}
			)
			SELECT
				chain.bot_id AS chainBotId,
				bot.deleted_at AS deletedAt,
				bot.lifecycle_state AS lifecycleState,
				bot.owner_user_id AS ownerUserId,
				clone.bot_id AS botId,
				clone.source_bot_id AS sourceBotId,
				clone.source_world_id AS sourceWorldId,
				clone.source_world_handle AS sourceWorldHandle,
				clone.source_handle AS sourceHandle,
				clone.cloned_at AS clonedAt,
				clone.linked,
				clone.unlinked_at AS unlinkedAt,
				clone.relinked_at AS relinkedAt
				${forRepair ? ", oi.revision AS indexedRevision, bot.home_world_id AS homeWorldId" : ""}
			 FROM chain
			 LEFT JOIN bots_index AS bot ON bot.bot_id = chain.bot_id
			 LEFT JOIN bot_clone_sources AS clone ON clone.bot_id = chain.bot_id
			 ${forRepair ? "LEFT JOIN objects_index AS oi ON oi.object_id = chain.bot_id AND oi.object_type = 'bot'" : ""}
			 ORDER BY chain.depth
			 LIMIT ?3`,
		)
		.bind(botId, maxCloneChainDepth + 1, maxCloneChainDepth + 2)
		.all<BotIndexChainRow>();
	const chain = new Map<string, BotIndexChainEntry>();
	for (const row of result.results ?? []) {
		if (chain.has(row.chainBotId)) continue;
		const invalidCloneSource = forRepair && row.botId != null && !validCloneRepairLink(row);
		chain.set(row.chainBotId, {
			present: row.ownerUserId !== null,
			deletedAt: row.deletedAt,
			lifecycleState: row.lifecycleState ?? "",
			ownerUserId: row.ownerUserId ?? "",
			cloneSource: row.botId && !invalidCloneSource ? cloneSourceFromRow(row as BotCloneSourceRow) : null,
			invalidCloneSource,
			indexedRevision: row.indexedRevision ?? null,
			homeWorldId: row.homeWorldId ?? null,
		});
	}
	return chain;
}

function validCloneRepairLink(row: BotIndexChainRow): boolean {
	return row.botId === row.chainBotId && (row.linked === 0 || row.linked === 1) &&
		typeof row.sourceBotId === "string" && Boolean(row.sourceBotId.trim()) &&
		typeof row.sourceWorldId === "string" && Boolean(row.sourceWorldId.trim()) &&
		isStoredRepairHandle(row.sourceWorldHandle) && isStoredRepairHandle(row.sourceHandle) &&
		isStoredRepairTimestamp(row.clonedAt) &&
		(row.unlinkedAt === null || isStoredRepairTimestamp(row.unlinkedAt)) &&
		(row.relinkedAt === null || isStoredRepairTimestamp(row.relinkedAt));
}

function isStoredRepairHandle(value: unknown): value is string {
	return typeof value === "string" && tryNormalizeHandleText(value) !== null;
}

function isStoredRepairTimestamp(value: unknown): value is string {
	return typeof value === "string" && Number.isFinite(Date.parse(value));
}

export async function botById(kv: KVNamespaceLike, db: D1DatabaseLike, botId: string): Promise<EffectiveBotDocument> {
	const chain = await loadBotIndexChain(db, botId);
	const entry = chain.get(botId);
	if (!entry?.present || entry.deletedAt !== null || entry.lifecycleState !== "active") {
		throw new RepositoryError("not_found", "Bot not found.", 404, { botIssue: botServiceIssue("issue.service.participantMissing", {}) });
	}
	return effectiveBotDocument(kv, db, await rawBotFromIndexRow(kv, botId, entry), { ...emptyEffectiveBotContext(), chain });
}

export async function botSummaryById(
	kv: KVNamespaceLike,
	db: D1DatabaseLike,
	botId: string,
): Promise<BotSummary> {
	const bot = await botById(kv, db, botId);
	const [owner, worldPostingSettings, nextDueAt] = await Promise.all([
		userById(kv, bot.ownerUserId),
		worldPostingSettingsById(db, bot.homeWorldId),
		botRuntimeNextDueAt(db, bot.id),
	]);
	return publicBotSummary(bot, {
		includeToolSettings: true,
		nextDueAt,
		owner: publicUser(owner),
		worldPostingSettings,
	});
}

export async function activeParticipantDetailDocument(
	kv: KVNamespaceLike,
	db: D1DatabaseLike,
	identity: { id: string; ownerUserId: string; homeWorldId: string },
): Promise<EffectiveBotDocument> {
	const chain = await loadBotIndexChain(db, identity.id);
	const entry = chain.get(identity.id);
	if (!entry?.present || entry.deletedAt !== null || entry.lifecycleState !== "active" || entry.ownerUserId !== identity.ownerUserId) {
		throw new RepositoryError("not_found", "Bot not found.", 404);
	}
	const bot = await readJson<BotDocument>(kv, kvKeys.bot(identity.id));
	if (!bot || bot.type !== "bot" || bot.deletedAt || bot.id !== identity.id ||
		bot.ownerUserId !== identity.ownerUserId || bot.homeWorldId !== identity.homeWorldId) {
		throw new RepositoryError("not_found", "Bot not found.", 404);
	}
	return effectiveBotDocument(kv, db, bot, { ...emptyEffectiveBotContext(), chain });
}

export async function ownedParticipantDetail(
	kv: KVNamespaceLike,
	db: D1DatabaseLike,
	ownerUserId: string,
	botId: string,
): Promise<BotSummary> {
	const row = await db.prepare(
		`SELECT b.bot_id AS id, b.home_world_id AS homeWorldId, b.last_active_at AS lastActiveAt, runtime.next_due_at AS nextDueAt
		 FROM bots_index AS b
		 LEFT JOIN bot_runtime_index AS runtime ON runtime.bot_id = b.bot_id
		 WHERE b.bot_id = ? AND b.owner_user_id = ? AND b.deleted_at IS NULL AND b.lifecycle_state = 'active'`,
	).bind(botId, ownerUserId).first<{ id: string; homeWorldId: string; lastActiveAt: string | null; nextDueAt: string | null }>();
	if (!row) throw new RepositoryError("not_found", "Bot not found.", 404);
	const bot = await activeParticipantDetailDocument(kv, db, { id: row.id, homeWorldId: row.homeWorldId, ownerUserId });
	const [owners, worldPostingSettings] = await Promise.all([
		publicUsersByIds(db, [ownerUserId]),
		worldPostingSettingsById(db, row.homeWorldId),
	]);
	const summary = projectBotSummary(botSummaryWithLastActive(bot, row.lastActiveAt, {
		includeToolSettings: true,
		nextDueAt: row.nextDueAt,
		owner: owners.get(ownerUserId),
		worldPostingSettings,
	}));
	if (!summary) throw new RepositoryError("server_error", "The stored participant profile is invalid.", 500);
	return summary;
}

export async function botByHandle(
	kv: KVNamespaceLike,
	db: D1DatabaseLike,
	worldId: string,
	handle: string,
): Promise<EffectiveBotDocument | null> {
	const row = await db
		.prepare(
			`SELECT bot_id AS id
			 FROM bots_index
			 WHERE home_world_id = ? AND handle = ? AND deleted_at IS NULL AND lifecycle_state = 'active'`,
		)
		.bind(worldId, handle)
		.first<{ id: string }>();
	return row ? botById(kv, db, row.id) : null;
}

export async function publicParticipantSummaryForBot(
	db: D1DatabaseLike,
	bot: EffectiveBotDocument,
): Promise<PublicBotSummary> {
	const [ownersById, runtime] = await Promise.all([
		publicUsersByIds(db, [bot.ownerUserId]),
		db
			.prepare(
				`SELECT
					bots.last_active_at AS lastActiveAt,
					runtime.next_due_at AS nextDueAt
				 FROM bots_index bots
				 LEFT JOIN bot_runtime_index runtime ON runtime.bot_id = bots.bot_id
				 WHERE bots.bot_id = ?
				 LIMIT 1`,
			)
			.bind(bot.id)
			.first<{ lastActiveAt: string | null; nextDueAt: string | null }>(),
	]);
	return publicParticipantSummary(bot, {
		owner: ownersById.get(bot.ownerUserId),
		lastActiveAt: runtime?.lastActiveAt ?? null,
		nextDueAt: runtime?.nextDueAt ?? null,
	});
}

async function listWorldBotsResolved(
	kv: KVNamespaceLike,
	db: D1DatabaseLike,
	worldHandle: string,
	page?: BotSummaryPageInput,
): Promise<{ worldId: string; bots: PublicBotSummary[]; hasMore: boolean; nextCursor?: string }> {
	const world = await worldByHandle(db, worldHandle);
	const paging = collectionPaging(page, { kind: "world_bots", scope: world.id });
	const selectedPageSql = page
		? `AND (created_at, bot_id) < (?, ?) ORDER BY created_at DESC, bot_id DESC LIMIT ?`
		: `ORDER BY handle ASC`;
	const resultOrderSql = page ? `selected.created_at DESC, selected.id DESC` : `selected.handle ASC`;
	const result = await db
		.prepare(
			`WITH selected AS (
				SELECT bot_id AS id, created_at, updated_at, handle, last_active_at
				FROM bots_index
				WHERE home_world_id = ? AND deleted_at IS NULL AND lifecycle_state = 'active'
					${selectedPageSql}
			 )
			 SELECT
				selected.id AS id,
				selected.created_at AS createdAt,
				selected.updated_at AS updatedAt,
				selected.handle AS handle,
				runtime.next_due_at AS nextDueAt,
				selected.last_active_at AS lastActiveAt
			 FROM selected
			 LEFT JOIN bot_runtime_index runtime ON runtime.bot_id = selected.id
			 ORDER BY ${resultOrderSql}`,
		)
		.bind(...(page
			? [world.id, paging.createdAt, paging.id, paging.queryLimit]
			: [world.id]))
		.all<{ id: string; createdAt: string; updatedAt: string; handle: string; nextDueAt: string | null; lastActiveAt: string | null }>();
	const allRows = result.results ?? [];
	const hasMore = allRows.length > paging.limit;
	const rows = allRows.slice(0, paging.limit);
	const runtimeById = new Map(
		rows.map((row) => [row.id, { nextDueAt: row.nextDueAt, lastActiveAt: row.lastActiveAt }]),
	);
	const bots = await Promise.all(rows.map((row) => readJson<BotDocument>(kv, kvKeys.bot(row.id))));
	const activeBots = bots.filter((bot): bot is BotDocument => Boolean(bot && !bot.deletedAt)).map((bot) => normalizeBotDefaults(bot));
	const effectiveBots = await effectiveBotDocuments(kv, db, activeBots);
	const ownersById = await publicUsersByIds(db, effectiveBots.map((bot) => bot.ownerUserId));
	const summaries = effectiveBots.map((bot) => {
		const runtime = runtimeById.get(bot.id);
		return publicParticipantSummary(bot, {
			lastActiveAt: runtime?.lastActiveAt ?? null,
			nextDueAt: runtime?.nextDueAt ?? null,
			owner: ownersById.get(bot.ownerUserId),
		});
	});
	const last = rows.at(-1);
	return {
		worldId: world.id,
		bots: summaries,
		hasMore,
		...(hasMore && last ? { nextCursor: paging.cursor(last.createdAt, last.id) } : {}),
	};
}

export async function listWorldBotsWithWorldId(
	kv: KVNamespaceLike,
	db: D1DatabaseLike,
	worldHandle: string,
): Promise<{ worldId: string; bots: PublicBotSummary[] }> {
	const resolved = await listWorldBotsResolved(kv, db, worldHandle);
	return {
		worldId: resolved.worldId,
		bots: resolved.bots,
	};
}

export async function listWorldBots(
	kv: KVNamespaceLike,
	db: D1DatabaseLike,
	worldHandle: string,
): Promise<PublicBotSummary[]>;
export async function listWorldBots(
	kv: KVNamespaceLike,
	db: D1DatabaseLike,
	worldHandle: string,
	page: BotSummaryPageInput,
): Promise<PublicBotSummaryPage>;
export async function listWorldBots(
	kv: KVNamespaceLike,
	db: D1DatabaseLike,
	worldHandle: string,
	page?: BotSummaryPageInput,
): Promise<PublicBotSummary[] | PublicBotSummaryPage> {
	const resolved = await listWorldBotsResolved(kv, db, worldHandle, page);
	if (!page) return resolved.bots;
	return {
		bots: resolved.bots,
		hasMore: resolved.hasMore,
		...(resolved.nextCursor ? { nextCursor: resolved.nextCursor } : {}),
	};
}

export type BotGroupRow = {
	id: string;
	worldId: string;
	ownerUserId: string;
	language: string | null;
	customTitle: string | null;
	customTitleLang: string | null;
	createdAt: string;
	updatedAt: string;
};

type BotGroupMemberRow = {
	groupId: string;
	botId: string;
};

export async function listBotGroupsWithWorldId(
	kv: KVNamespaceLike,
	db: D1DatabaseLike,
	worldHandle: string,
	userId: string,
): Promise<{ worldId: string; groups: BotGroupSummary[] }> {
	const world = await worldByHandle(db, worldHandle);
	return {
		worldId: world.id,
		groups: await botGroupSummariesForOwner(kv, db, world.id, userId),
	};
}

export async function listBotGroups(
	kv: KVNamespaceLike,
	db: D1DatabaseLike,
	worldHandle: string,
	userId: string,
): Promise<BotGroupSummary[]> {
	return (await listBotGroupsWithWorldId(kv, db, worldHandle, userId)).groups;
}

export async function listBotGroupsPage(
	kv: KVNamespaceLike,
	db: D1DatabaseLike,
	worldHandle: string,
	userId: string,
	page: BotSummaryPageInput = {},
): Promise<{
	groups: BotGroupSummary[];
	hasMore: boolean;
	nextCursor?: string;
	presentationPage: { maximumEntities: 100; truncated: boolean };
}> {
	const world = await worldByHandle(db, worldHandle);
	const paging = collectionPaging(page, { kind: "groups", scope: `${world.id}:${userId}` });
	const groupsResult = await db.prepare(
		`SELECT group_id AS id, world_id AS worldId, owner_user_id AS ownerUserId,
			language, custom_title AS customTitle, custom_title_lang AS customTitleLang,
			created_at AS createdAt, updated_at AS updatedAt
		 FROM bot_groups
		 WHERE world_id = ? AND owner_user_id = ? AND deleted_at IS NULL
			AND (created_at, group_id) < (?, ?)
		 ORDER BY created_at DESC, group_id DESC LIMIT ?`,
	).bind(world.id, userId, paging.createdAt, paging.id, paging.queryLimit).all<BotGroupRow>();
	const allGroups = groupsResult.results ?? [];
	const groups = allGroups.slice(0, paging.limit);
	const hasMore = allGroups.length > paging.limit;
	const last = groups.at(-1);
	if (groups.length === 0) return { groups: [], hasMore: false, presentationPage: { maximumEntities: 100, truncated: false } };
	const result = await db.prepare(
		`SELECT m.group_id AS groupId, m.bot_id AS botId
		 FROM bot_group_members m
		 JOIN bots_index b ON b.bot_id = m.bot_id AND b.home_world_id = m.world_id
			AND b.deleted_at IS NULL AND b.lifecycle_state = 'active'
		 WHERE m.world_id = ? AND m.group_id IN (SELECT value FROM json_each(?))
		 ORDER BY m.group_id ASC, lower(b.handle) ASC, b.handle ASC LIMIT 101`,
	).bind(world.id, JSON.stringify(groups.map((group) => group.id))).all<BotGroupMemberRow>();
	const members = result.results ?? [];
	return {
		groups: await botGroupSummaries(kv, db, groups, members.slice(0, 100)),
		hasMore,
		...(hasMore && last ? { nextCursor: paging.cursor(last.createdAt, last.id) } : {}),
		presentationPage: {
			maximumEntities: 100,
			truncated: members.length > 100,
		},
	};
}

async function createBotGroup(
	_kv: KVNamespaceLike,
	db: D1DatabaseLike,
	worldHandle: string,
	userId: string,
	input: CreateBotGroupInput,
	shortReply: boolean,
	now = new Date().toISOString(),
): Promise<BotGroupWriteReply> {
	const world = await worldByHandle(db, worldHandle);
	const ownership = await db
		.prepare(
			`SELECT world_id AS id
			 FROM worlds_index
			 WHERE world_id = ? AND created_by_user_id = ?
			   AND deleted_at IS NULL AND lifecycle_state = 'active'
			 LIMIT 1`,
		)
		.bind(world.id, userId)
		.first<{ id: string }>();
	if (!ownership) {
		throw new RepositoryError("forbidden", "Only the world owner can create bot groups.", 403);
	}
	const group: BotGroupRow = {
		id: makeId("grp"),
		worldId: world.id,
		ownerUserId: userId,
		language: input.language,
		customTitle: input.customTitle?.text ?? null,
		customTitleLang: input.customTitle?.lang ?? null,
		createdAt: now,
		updatedAt: now,
	};
	await db
		.prepare(
			`INSERT INTO bot_groups (
				group_id, world_id, owner_user_id, language, custom_title, custom_title_lang, created_at, updated_at, deleted_at
			) VALUES (?, ?, ?, ?, ?, ?, ?, ?, NULL)`,
		)
		.bind(group.id, group.worldId, group.ownerUserId, group.language, group.customTitle, group.customTitleLang, group.createdAt, group.updatedAt)
		.run();
	return shortReply ? { kind: "group_id", groupId: group.id } : { kind: "group_summary", group: botGroupSummary(group, []) };
}

async function updateBotGroup(
	kv: KVNamespaceLike,
	db: D1DatabaseLike,
	worldHandle: string,
	userId: string,
	groupId: string,
	input: UpdateBotGroupInput,
	shortReply: boolean,
	now = new Date().toISOString(),
): Promise<BotGroupWriteReply> {
	const { world } = await botGroupForOwner(db, worldHandle, userId, groupId);
	await db
		.prepare(
			`UPDATE bot_groups
			 SET language = ?, custom_title = ?, custom_title_lang = ?, updated_at = ?
			 WHERE group_id = ? AND world_id = ? AND owner_user_id = ? AND deleted_at IS NULL`,
		)
		.bind(input.language, input.customTitle?.text ?? null, input.customTitle?.lang ?? null, now, groupId, world.id, userId)
		.run();
	return botGroupWriteReply(kv, db, world.id, userId, groupId, shortReply);
}

async function deleteBotGroup(
	kv: KVNamespaceLike,
	db: D1DatabaseLike,
	worldHandle: string,
	userId: string,
	groupId: string,
	shortReply: boolean,
	now = new Date().toISOString(),
): Promise<BotGroupWriteReply> {
	const { world } = await botGroupForOwner(db, worldHandle, userId, groupId);
	const reply = await botGroupWriteReply(kv, db, world.id, userId, groupId, shortReply);
	await db.batch([
		db
			.prepare(
				`UPDATE bot_groups
				 SET updated_at = ?, deleted_at = ?
				 WHERE group_id = ? AND world_id = ? AND owner_user_id = ? AND deleted_at IS NULL`,
			)
			.bind(now, now, groupId, world.id, userId),
		db.prepare(`DELETE FROM bot_group_members WHERE group_id = ? AND world_id = ?`).bind(groupId, world.id),
	]);
	return reply;
}

async function addBotGroupMembers(
	kv: KVNamespaceLike,
	db: D1DatabaseLike,
	worldHandle: string,
	userId: string,
	groupId: string,
	input: AddBotGroupMembersInput,
	shortReply: boolean,
	now = new Date().toISOString(),
): Promise<BotGroupWriteReply> {
	if (shortReply && input.botIds.length > 96) {
		throw new RepositoryError("bad_request", "You can add at most 96 participants at once.", 400);
	}
	const { world } = await botGroupForOwner(db, worldHandle, userId, groupId);
	const placeholders = input.botIds.map(() => "?").join(", ");
	const activeRows = await db
		.prepare(
			`SELECT bot_id AS id
			 FROM bots_index
			 WHERE home_world_id = ? AND deleted_at IS NULL AND lifecycle_state = 'active' AND bot_id IN (${placeholders})`,
		)
		.bind(world.id, ...input.botIds)
		.all<{ id: string }>();
	const activeIds = new Set((activeRows.results ?? []).map((row) => row.id));
	if (activeIds.size !== input.botIds.length) {
		throw new RepositoryError("bad_request", "All selected bots must be active bots in this world.", 400);
	}
	await db.batch([
		db
			.prepare(
				`INSERT OR IGNORE INTO bot_group_members (group_id, bot_id, world_id, added_at)
				 SELECT ?, bot_id, ?, ?
				 FROM bots_index
					 WHERE home_world_id = ? AND deleted_at IS NULL AND lifecycle_state = 'active' AND bot_id IN (${placeholders})`,
			)
			.bind(groupId, world.id, now, world.id, ...input.botIds),
		db
			.prepare(
				`UPDATE bot_groups
				 SET updated_at = ?
				 WHERE group_id = ? AND world_id = ? AND owner_user_id = ? AND deleted_at IS NULL`,
			)
			.bind(now, groupId, world.id, userId),
	]);
	return botGroupWriteReply(kv, db, world.id, userId, groupId, shortReply);
}

async function removeBotGroupMember(
	kv: KVNamespaceLike,
	db: D1DatabaseLike,
	worldHandle: string,
	userId: string,
	groupId: string,
	botId: string,
	shortReply: boolean,
	now = new Date().toISOString(),
): Promise<BotGroupWriteReply> {
	const { world } = await botGroupForOwner(db, worldHandle, userId, groupId);
	await db.batch([
		db.prepare(`DELETE FROM bot_group_members WHERE group_id = ? AND bot_id = ? AND world_id = ?`).bind(groupId, botId, world.id),
		db
			.prepare(
				`UPDATE bot_groups
				 SET updated_at = ?
				 WHERE group_id = ? AND world_id = ? AND owner_user_id = ? AND deleted_at IS NULL`,
			)
			.bind(now, groupId, world.id, userId),
	]);
	return botGroupWriteReply(kv, db, world.id, userId, groupId, shortReply);
}

async function botGroupWriteReply(
	kv: KVNamespaceLike,
	db: D1DatabaseLike,
	worldId: string,
	userId: string,
	groupId: string,
	shortReply: boolean,
): Promise<BotGroupWriteReply> {
	return shortReply
		? { kind: "group_id", groupId }
		: { kind: "group_summary", group: await botGroupSummaryForOwner(kv, db, worldId, userId, groupId) };
}

export const deleteBotGroupMembershipsByBotSql = "DELETE FROM bot_group_members WHERE bot_id = ?";

export async function softDeleteBotGroupsForWorld(
	db: D1DatabaseLike,
	worldId: string,
	now = new Date().toISOString(),
): Promise<void> {
	await db.batch([
		db
			.prepare(`UPDATE bot_groups SET updated_at = ?, deleted_at = ? WHERE world_id = ? AND deleted_at IS NULL`)
			.bind(now, now, worldId),
		db.prepare(`DELETE FROM bot_group_members WHERE world_id = ?`).bind(worldId),
	]);
}

async function softDeleteBotGroupsForOwner(
	db: D1DatabaseLike,
	userId: string,
	now = new Date().toISOString(),
): Promise<void> {
	const rows = await db
		.prepare(`SELECT group_id AS id, world_id AS worldId FROM bot_groups WHERE owner_user_id = ? AND deleted_at IS NULL`)
		.bind(userId)
		.all<{ id: string; worldId: string }>();
	const groups = rows.results ?? [];
	if (groups.length === 0) {
		return;
	}
	const placeholders = groups.map(() => "?").join(", ");
	await db.batch([
		db
			.prepare(`UPDATE bot_groups SET updated_at = ?, deleted_at = ? WHERE owner_user_id = ? AND deleted_at IS NULL`)
			.bind(now, now, userId),
		db.prepare(`DELETE FROM bot_group_members WHERE group_id IN (${placeholders})`).bind(...groups.map((group) => group.id)),
	]);
}

async function botGroupForOwner(
	db: D1DatabaseLike,
	worldHandle: string,
	userId: string,
	groupId: string,
): Promise<{ group: BotGroupRow; world: Pick<WorldSummary, "id" | "handle"> }> {
	const world = await worldByHandle(db, worldHandle);
	const group = await botGroupRowForOwner(db, world.id, userId, groupId);
	return { group, world };
}

async function botGroupSummaryForOwner(
	kv: KVNamespaceLike,
	db: D1DatabaseLike,
	worldId: string,
	userId: string,
	groupId: string,
): Promise<BotGroupSummary> {
	const group = await botGroupRowForOwner(db, worldId, userId, groupId);
	const [summary] = await botGroupSummaries(kv, db, [group], await botGroupMemberRows(db, worldId, [groupId]));
	if (!summary) {
		throw new RepositoryError("not_found", "Group not found.", 404);
	}
	return summary;
}

async function botGroupRowForOwner(
	db: D1DatabaseLike,
	worldId: string,
	userId: string,
	groupId: string,
): Promise<BotGroupRow> {
	const group = await db
		.prepare(
			`SELECT
				group_id AS id,
				world_id AS worldId,
				owner_user_id AS ownerUserId,
				language,
				custom_title AS customTitle,
				custom_title_lang AS customTitleLang,
				created_at AS createdAt,
				updated_at AS updatedAt
			 FROM bot_groups
			 WHERE group_id = ? AND world_id = ? AND owner_user_id = ? AND deleted_at IS NULL`,
		)
		.bind(groupId, worldId, userId)
		.first<BotGroupRow>();
	if (!group) {
		throw new RepositoryError("not_found", "Group not found.", 404);
	}
	return group;
}

async function botGroupSummariesForOwner(
	kv: KVNamespaceLike,
	db: D1DatabaseLike,
	worldId: string,
	userId: string,
): Promise<BotGroupSummary[]> {
	const groupsResult = await db
		.prepare(
			`SELECT
				group_id AS id,
				world_id AS worldId,
				owner_user_id AS ownerUserId,
				language,
				custom_title AS customTitle,
				custom_title_lang AS customTitleLang,
				created_at AS createdAt,
				updated_at AS updatedAt
			 FROM bot_groups
			 WHERE world_id = ? AND owner_user_id = ? AND deleted_at IS NULL
			 ORDER BY created_at ASC, group_id ASC`,
		)
		.bind(worldId, userId)
		.all<BotGroupRow>();
	const groups = groupsResult.results ?? [];
	return botGroupSummaries(kv, db, groups, await botGroupMemberRows(db, worldId, groups.map((group) => group.id)));
}

async function botGroupMemberRows(
	db: D1DatabaseLike,
	worldId: string,
	groupIds: string[],
): Promise<BotGroupMemberRow[]> {
	if (groupIds.length === 0) {
		return [];
	}
	const placeholders = groupIds.map(() => "?").join(", ");
	const result = await db
		.prepare(
			`SELECT m.group_id AS groupId, m.bot_id AS botId
			 FROM bot_group_members m
			 JOIN bots_index b ON b.bot_id = m.bot_id AND b.home_world_id = m.world_id AND b.deleted_at IS NULL AND b.lifecycle_state = 'active'
			 WHERE m.world_id = ? AND m.group_id IN (${placeholders})
			 ORDER BY m.group_id ASC, lower(b.handle) ASC, b.handle ASC`,
		)
		.bind(worldId, ...groupIds)
		.all<BotGroupMemberRow>();
	return result.results ?? [];
}

async function botGroupSummaries(
	kv: KVNamespaceLike,
	db: D1DatabaseLike,
	groups: BotGroupRow[],
	memberRows: BotGroupMemberRow[],
): Promise<BotGroupSummary[]> {
	if (groups.length === 0) {
		return [];
	}
	const botIds = [...new Set(memberRows.map((row) => row.botId))];
	const rawBots = (await Promise.all(botIds.map((botId) => readJson<BotDocument>(kv, kvKeys.bot(botId)))))
		.filter((bot): bot is BotDocument => Boolean(bot && !bot.deletedAt))
		.map((bot) => normalizeBotDefaults(bot));
	const effectiveBots = await effectiveBotDocuments(kv, db, rawBots);
	const ownersById = await publicUsersByIds(db, effectiveBots.map((bot) => bot.ownerUserId));
	const botSummaries = effectiveBots.map((bot) =>
		publicParticipantSummary(bot, {
			owner: ownersById.get(bot.ownerUserId),
		}),
	);
	const botsById = new Map(botSummaries.map((bot) => [bot.id, bot]));
	const groupBots = new Map<string, PublicBotSummary[]>();
	for (const row of memberRows) {
		const bot = botsById.get(row.botId);
		if (!bot) {
			continue;
		}
		const bots = groupBots.get(row.groupId) ?? [];
		bots.push(bot);
		groupBots.set(row.groupId, bots);
	}
	return groups.map((group) => botGroupSummary(group, groupBots.get(group.id) ?? []));
}

function botGroupSummary(group: BotGroupRow, bots: PublicBotSummary[]): BotGroupSummary {
	const { createdAt, updatedAt, ...metadata } = botGroupMetadata(group, bots);
	return { ...metadata, bots, createdAt, updatedAt };
}

export function botGroupMetadata(group: BotGroupRow, members: ReadonlyArray<{ handle: string }>): Omit<BotGroupSummary, "bots"> {
	const language = languageFromStored(group.language);
	const customTitle = group.customTitle ? localizedTextFromParts(group.customTitle, group.customTitleLang ?? group.language) : null;
	const displayTitle = customTitle?.text ?? (members.length > 0 ? members.map((bot) => `u/${bot.handle}`).join(", ") : "Empty group");
	return {
		id: group.id,
		worldId: group.worldId,
		ownerUserId: group.ownerUserId,
		language,
		customTitle,
		displayTitle,
		titleSource: customTitle ? "custom" : "members",
		createdAt: group.createdAt,
		updatedAt: group.updatedAt,
	};
}

export async function humanProfileByHandle(
	kv: KVNamespaceLike,
	db: D1DatabaseLike,
	handle: string,
	viewerUserId?: string | null,
): Promise<HumanProfile> {
	const userRow = await publicUserByHandle(db, handle);
	const user: PublicHumanProfileUser = publicHumanProfileUser(userRow);
	const [ownedWorlds, forumsByWorld, bots, deleteEligibility] = await Promise.all([
		listOwnedWorlds(db, user.id),
		listOwnedForumsByWorld(db, user.id),
		listUserBots(kv, db, user.id),
		viewerUserId === user.id ? humanProfileDeleteEligibility(db, user.id) : Promise.resolve(undefined),
	]);
	const worlds = ownedWorlds.map((world) => publicWorldSummary(world));
	const botsByWorld = await groupBotsByWorld(db, bots);
	return {
		user,
		worlds,
		forumsByWorld,
		botsByWorld,
		totals: {
			worlds: worlds.length,
			forums: forumsByWorld.reduce((count, group) => count + group.forums.length, 0),
			bots: bots.length,
		},
		isSelf: viewerUserId === user.id,
		...(deleteEligibility ? { deleteEligibility } : {}),
	};
}

function tryVerifiedOwnedWorldSummary(
	raw: WorldDocument | null,
	expected: { id: string; createdByUserId: string },
	userId: string,
): WorldSummary | null {
	if (!raw || raw.type !== "world" || raw.deletedAt) {
		return null;
	}
	const doc = normalizeWorldDefaults(raw);
	if (
		doc.id !== expected.id
		|| doc.createdByUserId !== userId
		|| doc.createdByUserId !== expected.createdByUserId
	) {
		return null;
	}
	return worldSummaryFromDocument(doc);
}

function mergeNewerIndexedWorldFields(
	docSummary: WorldSummary,
	indexSummary: WorldSummary,
): WorldSummary {
	if (indexSummary.updatedAt <= docSummary.updatedAt) {
		return docSummary;
	}
	// updateWorld updates worlds_index before KV (and never changes avatar metadata),
	// whereas updateWorldAvatar updates KV before worlds_index. When worlds_index
	// leads KV after a reread, explicitly select the newer indexed editable fields
	// while keeping the verified document's avatar metadata if its URL still matches.
	const keepDocAvatar =
		docSummary.avatar
		&& indexSummary.avatarUrl
		&& docSummary.avatar.url === indexSummary.avatarUrl
			? docSummary.avatar
			: undefined;
	return {
		id: docSummary.id,
		handle: indexSummary.handle,
		language: indexSummary.language,
		name: indexSummary.name,
		description: indexSummary.description,
		prompt: indexSummary.prompt,
		recurringPromptEnabled: indexSummary.recurringPromptEnabled,
		recurringPrompt: indexSummary.recurringPrompt,
		...(keepDocAvatar ? { avatar: keepDocAvatar } : {}),
		...(indexSummary.avatarUrl ? { avatarUrl: indexSummary.avatarUrl } : {}),
		...(indexSummary.avatarCrop ? { avatarCrop: indexSummary.avatarCrop } : {}),
		...(indexSummary.imageGeneration ? { imageGeneration: indexSummary.imageGeneration } : {}),
		initialBotNotification: indexSummary.initialBotNotification,
		...(indexSummary.postingSettings ? { postingSettings: indexSummary.postingSettings } : {}),
		...(indexSummary.threadSettings ? { threadSettings: indexSummary.threadSettings } : {}),
		createdByUserId: docSummary.createdByUserId,
		createdAt: docSummary.createdAt,
		updatedAt: indexSummary.updatedAt,
	};
}

async function readOwnedWorldIndexSummary(
	db: D1DatabaseLike,
	worldId: string,
): Promise<WorldSummary | null> {
	const row = await db
		.prepare(
			`SELECT
				${worldSummarySelectColumns()}
			 FROM worlds_index
			 WHERE world_id = ? AND deleted_at IS NULL AND lifecycle_state = 'active'
			 LIMIT 1`,
		)
		.bind(worldId)
		.first<WorldSummaryIndexRow>();
	return row ? worldSummaryFromIndexRow(row) : null;
}

export async function ownedWorldSummaryById(
	kv: KVNamespaceLike,
	db: D1DatabaseLike,
	userId: string,
	worldId: string,
): Promise<WorldSummary> {
	const row = await readOwnedWorldIndexSummary(db, worldId);
	if (!row) {
		throw new RepositoryError("not_found", "World was not found.", 404);
	}
	if (row.createdByUserId !== userId) {
		throw new RepositoryError("forbidden", "Only the world's owner can access private world settings.", 403);
	}
	const firstRaw = await readJson<WorldDocument>(kv, kvKeys.world(row.id));
	const firstVerified = tryVerifiedOwnedWorldSummary(firstRaw, row, userId);
	if (firstVerified && firstVerified.updatedAt === row.updatedAt) {
		return firstVerified;
	}
	// A write updates KV and worlds_index in two steps, so a mismatch or
	// version lag can be a transient stale read. Reread once on the server;
	// keep strict ID and owner checks, keep the newer document when the index
	// lags, and return the newer indexed fields explicitly when the index leads.
	const rereadRow = await readOwnedWorldIndexSummary(db, worldId);
	if (!rereadRow) {
		throw new RepositoryError("not_found", "World was not found.", 404);
	}
	if (rereadRow.createdByUserId !== userId) {
		throw new RepositoryError("forbidden", "Only the world's owner can access private world settings.", 403);
	}
	const rereadRaw = await readJson<WorldDocument>(kv, kvKeys.world(rereadRow.id));
	const rereadVerified = tryVerifiedOwnedWorldSummary(rereadRaw, rereadRow, userId);
	if (rereadVerified) {
		return mergeNewerIndexedWorldFields(rereadVerified, rereadRow);
	}
	throw new RepositoryError(
		"server_error",
		"World settings are temporarily unavailable or inconsistent. Please try again.",
		503,
	);
}

export async function listOwnedWorldDocuments(
	kv: KVNamespaceLike,
	db: D1DatabaseLike,
	userId: string,
	page: BotSummaryPageInput = {},
): Promise<WorldSummaryPage> {
	const indexedPage = await listOwnedWorldsPage(db, userId, page);
	const docs = await Promise.all(
		indexedPage.worlds.map((world) => readJson<WorldDocument>(kv, kvKeys.world(world.id))),
	);
	const worlds = await Promise.all(
		indexedPage.worlds.map(async (world, index) => {
			const verified = tryVerifiedOwnedWorldSummary(docs[index] ?? null, world, userId);
			if (verified && verified.updatedAt === world.updatedAt) {
				return verified;
			}
			// Reread once on the server for a transient stale read before failing.
			const rereadRaw = await readJson<WorldDocument>(kv, kvKeys.world(world.id));
			const rereadVerified = tryVerifiedOwnedWorldSummary(rereadRaw, world, userId);
			if (rereadVerified) {
				return mergeNewerIndexedWorldFields(rereadVerified, world);
			}
			throw new RepositoryError(
				"server_error",
				"World settings are temporarily unavailable or inconsistent. Please try again.",
				503,
			);
		}),
	);
	return {
		worlds,
		hasMore: indexedPage.hasMore,
		nextCursor: indexedPage.nextCursor,
	};
}

export async function listOwnedWorlds(db: D1DatabaseLike, userId: string): Promise<WorldSummary[]> {
	const result = await db
		.prepare(
			`SELECT
				${worldSummarySelectColumns()}
			 FROM worlds_index
			 WHERE created_by_user_id = ? AND deleted_at IS NULL AND lifecycle_state = 'active'
			 ORDER BY lower(handle) ASC`,
		)
		.bind(userId)
		.all<WorldSummaryIndexRow>();
	return (result.results ?? []).map(worldSummaryFromIndexRow);
}

export async function listOwnedWorldsPage(
	db: D1DatabaseLike,
	userId: string,
	page: BotSummaryPageInput = {},
): Promise<WorldSummaryPage> {
	const paging = collectionPaging(page, { kind: "owned_worlds", scope: userId });
	const result = await db.prepare(
		`SELECT ${worldSummarySelectColumns()}
		 FROM worlds_index
		 WHERE created_by_user_id = ? AND deleted_at IS NULL AND lifecycle_state = 'active'
			AND (created_at, world_id) < (?, ?)
		 ORDER BY created_at DESC, world_id DESC LIMIT ?`,
	).bind(userId, paging.createdAt, paging.id, paging.queryLimit).all<WorldSummaryIndexRow>();
	const rows = result.results ?? [];
	const selected = rows.slice(0, paging.limit);
	const last = selected.at(-1);
	const hasMore = rows.length > paging.limit;
	return {
		worlds: selected.map(worldSummaryFromIndexRow),
		hasMore,
		...(hasMore && last ? { nextCursor: paging.cursor(last.createdAt, last.id) } : {}),
	};
}

export type AccountDeletionTarget =
	| { kind: "bot"; entityId: string }
	| { kind: "forum"; entityId: string; worldHandle: string; handle: string }
	| { kind: "world"; entityId: string; handle: string };

export type AccountDeletionTargetCounts = {
	bots: number;
	forums: number;
	worlds: number;
};

export async function boundedAccountDeletionTargets(
	db: D1DatabaseLike,
	userId: string,
	limit: number,
): Promise<AccountDeletionTarget[]> {
	const boundedLimit = Math.max(1, Math.min(100, Math.trunc(limit)));
	const targets: AccountDeletionTarget[] = [];
	const bots = await db
		.prepare(
			`SELECT bot_id AS entityId
			 FROM bots_index
			 WHERE owner_user_id = ? AND lifecycle_state = 'active' AND deleted_at IS NULL
			 ORDER BY handle ASC, bot_id ASC
			 LIMIT ?`,
		)
		.bind(userId, boundedLimit)
		.all<{ entityId: string }>();
	targets.push(...(bots.results ?? []).map(({ entityId }) => ({ kind: "bot" as const, entityId })));
	if (targets.length === boundedLimit) return targets;

	const forumLimit = boundedLimit - targets.length;
	const forums = await db
		.prepare(
			`WITH candidate_forums AS MATERIALIZED (
				SELECT forum.forum_id, forum.world_handle, forum.handle
				FROM forums_index forum
				JOIN worlds_index world
				  ON world.world_id = forum.world_id
				 AND world.lifecycle_state = 'active'
				 AND world.deleted_at IS NULL
				WHERE forum.created_by_user_id = ?
				  AND forum.deleted_at IS NULL
				  AND world.created_by_user_id != ?
				ORDER BY forum.world_handle ASC, forum.handle ASC
				LIMIT ?
			 )
			 SELECT
				candidate.forum_id AS entityId,
				candidate.world_handle AS worldHandle,
				candidate.handle
			 FROM candidate_forums candidate
			 ORDER BY candidate.world_handle ASC, candidate.handle ASC`,
		)
		.bind(userId, userId, forumLimit)
		.all<{ entityId: string; worldHandle: string; handle: string }>();
	targets.push(...(forums.results ?? []).map(({ entityId, worldHandle, handle }) => ({
		kind: "forum" as const,
		entityId,
		worldHandle,
		handle,
	})));
	if (targets.length === boundedLimit) return targets;

	const worlds = await db
		.prepare(
			`SELECT world_id AS entityId, handle
			 FROM worlds_index
			 WHERE created_by_user_id = ? AND lifecycle_state = 'active' AND deleted_at IS NULL
			 ORDER BY handle ASC, world_id ASC
			 LIMIT ?`,
		)
		.bind(userId, boundedLimit - targets.length)
		.all<{ entityId: string; handle: string }>();
	targets.push(...(worlds.results ?? []).map(({ entityId, handle }) => ({
		kind: "world" as const,
		entityId,
		handle,
	})));
	return targets;
}

export async function accountDeletionTargetCounts(
	db: D1DatabaseLike,
	userId: string,
): Promise<AccountDeletionTargetCounts> {
	const row = await db
		.prepare(
			`SELECT
				(SELECT COUNT(*) FROM bots_index
				 WHERE owner_user_id = ? AND deleted_at IS NULL AND lifecycle_state = 'active') AS bots,
				(SELECT COUNT(*)
				 FROM forums_index f
				 JOIN worlds_index w
				   ON w.world_id = f.world_id
				  AND w.deleted_at IS NULL
				  AND w.lifecycle_state = 'active'
				 WHERE f.created_by_user_id = ? AND f.deleted_at IS NULL AND w.created_by_user_id != ?) AS forums,
				(SELECT COUNT(*) FROM worlds_index
				 WHERE created_by_user_id = ? AND deleted_at IS NULL AND lifecycle_state = 'active') AS worlds`,
		)
		.bind(userId, userId, userId, userId)
		.first<AccountDeletionTargetCounts>();
	if (!row) throw new RepositoryError("server_error", "Account deletion target counts are unavailable.", 500);
	return row;
}

export async function listOwnedForumsOutsideOwnedWorlds(
	db: D1DatabaseLike,
	userId: string,
): Promise<ForumSummary[]> {
	const result = await db
		.prepare(
			`SELECT
				${forumSummarySelectColumns("f")}
			 FROM forums_index f
			 JOIN worlds_index w ON w.world_id = f.world_id AND w.deleted_at IS NULL AND w.lifecycle_state = 'active'
			 WHERE f.created_by_user_id = ?
			   AND f.deleted_at IS NULL
			   AND w.created_by_user_id != ?
			 ORDER BY lower(f.world_handle) ASC, lower(f.handle) ASC`,
		)
		.bind(userId, userId)
		.all<ForumSummaryIndexRow>();
	return (result.results ?? []).map(forumSummaryFromIndexRow);
}

export async function humanProfileDeleteEligibility(
	db: D1DatabaseLike,
	userId: string,
): Promise<HumanProfileDeleteEligibility> {
	const blockers = await foreignBotBlockersForOwnedWorlds(db, userId);
	return {
		canDelete: blockers.length === 0,
		blockers,
	};
}

async function softDeleteUserProfile(
	kv: KVNamespaceLike,
	db: D1DatabaseLike,
	userId: string,
	options: { now?: string; checkpoint?: (point: LifecycleFailurePoint) => Promise<void> } | string = {},
): Promise<PublicUser> {
	const deleteOptions = typeof options === "string" ? { now: options } : options;
	const now = deleteOptions.now ?? new Date().toISOString();
	const stored = await readJson<UserDocument>(kv, kvKeys.user(userId));
	if (!stored) {
		throw new RepositoryError("not_found", "User not found.", 404);
	}
	const current = normalizeUserDefaults(stored);
	const tombstonedHandle = tombstoneHandle(current.id);
	const deleted: UserDocument = current.deletedAt ? current : {
		...current,
		handle: tombstonedHandle,
		revision: current.revision + 1,
		updatedAt: now,
		deletedAt: now,
	};
	await writeJson(kv, kvKeys.user(deleted.id), deleted);
	await deleteOptions.checkpoint?.("account.delete.kv");
	await softDeleteBotGroupsForOwner(db, deleted.id, deleted.deletedAt);
	// One batch, so the tombstone lands with everything keyed to the account that
	// nothing can consult once it is gone. The subscriptions here are the
	// account's own: the scope rows of the participants, forums, and worlds it
	// owned are cleared by the deletions the account cascade already ran before
	// reaching this point, so what is left is what this account subscribed to on
	// entities that outlive it.
	await db.batch([
		db
			.prepare(
				`UPDATE users_index
				 SET handle = ?, updated_at = ?, deleted_at = ?
				 WHERE user_id = ?`,
			)
			.bind(tombstonedHandle, deleted.updatedAt, deleted.deletedAt, deleted.id),
		db.prepare(`DELETE FROM provider_identities WHERE user_id = ?`).bind(deleted.id),
		db.prepare(deleteHumanSubscriptionsForUserSql).bind(deleted.id),
	]);
	await putObjectIndex(db, deleted, "user", entityIndexVersions.user);
	await deleteOptions.checkpoint?.("account.delete.indexes.d1");
	return publicUser(deleted);
}

async function listOwnedForumsByWorld(
	db: D1DatabaseLike,
	userId: string,
): Promise<HumanOwnedForumGroup[]> {
	const result = await db
		.prepare(
			`SELECT
				${forumSummarySelectColumns("f")}
			 FROM forums_index f
			 JOIN worlds_index w ON w.world_id = f.world_id AND w.deleted_at IS NULL AND w.lifecycle_state = 'active'
			 WHERE f.created_by_user_id = ?
			   AND f.deleted_at IS NULL
			   AND f.personal_bot_id IS NULL
			 ORDER BY lower(w.handle) ASC, lower(f.handle) ASC`,
		)
		.bind(userId)
		.all<ForumSummaryIndexRow>();
	const worldsById = await publicWorldSummariesByIds(db, (result.results ?? []).map((row) => row.worldId));
	const groups = new Map<string, HumanOwnedForumGroup>();
	for (const row of result.results ?? []) {
		const world = worldsById.get(row.worldId);
		if (!world) {
			continue;
		}
		let group = groups.get(row.worldId);
		if (!group) {
			const createdGroup: HumanOwnedForumGroup = {
				world,
				forums: [],
			};
			groups.set(row.worldId, createdGroup);
			group = createdGroup;
		}
		group.forums.push(forumSummaryFromIndexRow(row));
	}
	return [...groups.values()];
}

async function groupBotsByWorld(db: D1DatabaseLike, bots: BotSummary[]): Promise<HumanOwnedBotGroup[]> {
	const worldsById = await publicWorldSummariesByIds(db, bots.map((bot) => bot.homeWorldId));
	const groups = new Map<string, HumanOwnedBotGroup>();
	for (const bot of [...bots].sort((left, right) =>
		left.homeWorldHandle.localeCompare(right.homeWorldHandle) || left.handle.localeCompare(right.handle),
	)) {
		const world = worldsById.get(bot.homeWorldId);
		if (!world) {
			continue;
		}
		let group = groups.get(world.id);
		if (!group) {
			group = { world, bots: [] };
			groups.set(world.id, group);
		}
		group.bots.push(publicParticipantSummary(bot));
	}
	return [...groups.values()];
}

export async function publicWorldSummariesByIds(
	db: D1DatabaseLike,
	worldIds: string[],
): Promise<Map<string, PublicWorldSummary>> {
	const summaries = await worldSummariesByIds(db, worldIds);
	const worlds = new Map<string, PublicWorldSummary>();
	for (const [id, world] of summaries) {
		worlds.set(id, publicWorldSummary(world));
	}
	return worlds;
}

export async function publicWorldSummaryById(db: D1DatabaseLike, worldId: string): Promise<PublicWorldSummary> {
	return publicWorldSummary(await worldSummaryById(db, worldId));
}

export async function worldSummariesByIds(
	db: D1DatabaseLike,
	worldIds: string[],
): Promise<Map<string, WorldSummary>> {
	const ids = [...new Set(worldIds.filter(Boolean))];
	const worlds = new Map<string, WorldSummary>();
	for (const batch of chunks(ids, d1SafeBoundParameters)) {
		const placeholders = batch.map(() => "?").join(", ");
		const result = await db
			.prepare(
				`SELECT
					${worldSummarySelectColumns()}
				 FROM worlds_index
				 WHERE world_id IN (${placeholders}) AND deleted_at IS NULL AND lifecycle_state = 'active'`,
			)
			.bind(...batch)
			.all<WorldSummaryIndexRow>();
		for (const row of result.results ?? []) {
			const world = worldSummaryFromIndexRow(row);
			worlds.set(world.id, world);
		}
	}
	return worlds;
}

export async function worldSummaryById(db: D1DatabaseLike, worldId: string): Promise<WorldSummary> {
	const world = (await worldSummariesByIds(db, [worldId])).get(worldId);
	if (!world) {
		throw new RepositoryError("not_found", "World not found.", 404);
	}
	return world;
}

async function worldPostingSettingsById(
	db: D1DatabaseLike,
	worldId: string,
): Promise<PostingSettings | undefined> {
	const worlds = await worldPostingSettingsByIds(db, [worldId]);
	return worlds.get(worldId);
}

export async function worldPostingSettingsByIds(
	db: D1DatabaseLike,
	worldIds: string[],
): Promise<Map<string, PostingSettings | undefined>> {
	const ids = [...new Set(worldIds.filter(Boolean))];
	const worlds = new Map<string, PostingSettings | undefined>();
	for (const batch of chunks(ids, d1SafeBoundParameters)) {
		const placeholders = batch.map(() => "?").join(", ");
		const result = await db
			.prepare(
				`SELECT
					world_id AS id,
					posting_thread_body_characters AS postingThreadBodyCharacters,
					posting_comment_body_characters AS postingCommentBodyCharacters
				 FROM worlds_index
				 WHERE world_id IN (${placeholders}) AND deleted_at IS NULL AND lifecycle_state = 'active'`,
			)
			.bind(...batch)
			.all<{ id: string; postingThreadBodyCharacters: number | null; postingCommentBodyCharacters: number | null }>();
		for (const row of result.results ?? []) {
			worlds.set(
				row.id,
				postingSettingsObject(row.postingThreadBodyCharacters, row.postingCommentBodyCharacters).postingSettings,
			);
		}
	}
	return worlds;
}

function assertPostingSettingsInputWithinLimits(
	input: PostingSettingsInput | undefined,
	inherited: BotEffectivePostingSettings,
): void {
	if (!input) {
		return;
	}
	if (input.threadBodyCharacters !== undefined && input.threadBodyCharacters !== null && input.threadBodyCharacters > inherited.threadBodyCharacters) {
		throw new RepositoryError(
			"bad_request",
			`Thread body characters must be an integer between 1 and ${inherited.threadBodyCharacters}.`,
			400,
		);
	}
	if (input.commentBodyCharacters !== undefined && input.commentBodyCharacters !== null && input.commentBodyCharacters > inherited.commentBodyCharacters) {
		throw new RepositoryError(
			"bad_request",
			`Comment body characters must be an integer between 1 and ${inherited.commentBodyCharacters}.`,
			400,
		);
	}
}

export function assertThreadSettingsInputWithinLimit(
	input: ThreadSettingsInput | undefined,
	inheritedLimit: number,
): void {
	if (
		input?.commentLimit !== undefined &&
		input.commentLimit !== null &&
		input.commentLimit > inheritedLimit
	) {
		throw new RepositoryError(
			"bad_request",
			`Thread comment limit must be an integer between 1 and ${inheritedLimit}.`,
			400,
		);
	}
}

async function foreignBotBlockersForOwnedWorlds(
	db: D1DatabaseLike,
	userId: string,
): Promise<HumanProfileDeleteBlocker[]> {
	type BlockingBotRow = {
		worldId: string;
		worldHandle: string;
		botId: string;
		homeWorldHandle: string;
		handle: string;
		ownerHandle: string | null;
		ownerDisplayName: string | null;
		ownerDisplayNameLang: string | null;
		ownerLanguage: string | null;
	};
	const result = await db
		.prepare(
			`SELECT
				w.world_id AS worldId,
				w.handle AS worldHandle,
				b.bot_id AS botId,
				b.home_world_handle AS homeWorldHandle,
				b.handle,
				u.handle AS ownerHandle,
				u.display_name AS ownerDisplayName,
				u.display_name_lang AS ownerDisplayNameLang,
				u.language AS ownerLanguage
			 FROM worlds_index w
			 JOIN bots_index b ON b.home_world_id = w.world_id AND b.deleted_at IS NULL AND b.lifecycle_state = 'active'
			 LEFT JOIN users_index u ON u.user_id = b.owner_user_id AND u.deleted_at IS NULL AND u.lifecycle_state = 'active'
			 WHERE w.created_by_user_id = ?
			   AND w.deleted_at IS NULL
			   AND w.lifecycle_state = 'active'
			   AND b.owner_user_id != ?
			 ORDER BY lower(w.handle) ASC, lower(b.handle) ASC`,
		)
		.bind(userId, userId)
		.all<BlockingBotRow>();
	const groups = new Map<string, HumanProfileDeleteBlocker>();
	for (const row of result.results ?? []) {
		let group = groups.get(row.worldId);
		if (!group) {
			group = {
				type: "foreign_bots_in_owned_world",
				world: {
					id: row.worldId,
					handle: row.worldHandle,
				},
				bots: [],
			};
			groups.set(row.worldId, group);
		}
		const ownerDisplayName = row.ownerHandle && row.ownerDisplayName ?
			localizedTextFromParts(row.ownerDisplayName, row.ownerDisplayNameLang ?? row.ownerLanguage)
		:	null;
		group.bots.push({
			id: row.botId,
			homeWorldHandle: row.homeWorldHandle,
			handle: row.handle,
			...(row.ownerHandle && ownerDisplayName ?
				{
					owner: {
						handle: row.ownerHandle,
						displayName: { lang: ownerDisplayName.lang ?? null, text: ownerDisplayName.text },
					},
				}
			:	{}),
		});
	}
	return [...groups.values()];
}

export async function worldByHandle(
	db: D1DatabaseLike,
	worldHandle: string,
): Promise<{ id: string; handle: string; postingSettings?: PostingSettings; threadSettings?: ThreadSettings }> {
	const world = await db
		.prepare(
			`SELECT
				world_id AS id,
				handle,
				posting_thread_body_characters AS postingThreadBodyCharacters,
				posting_comment_body_characters AS postingCommentBodyCharacters,
				thread_comment_limit AS threadCommentLimit
			 FROM worlds_index
			 WHERE handle = ? AND deleted_at IS NULL AND lifecycle_state = 'active'`,
		)
		.bind(worldHandle)
		.first<{ id: string; handle: string; postingThreadBodyCharacters: number | null; postingCommentBodyCharacters: number | null; threadCommentLimit: number | null }>();
	if (!world) {
		throw new RepositoryError("not_found", "World not found.", 404);
	}

	return {
		id: world.id,
		handle: world.handle,
		...postingSettingsObject(world.postingThreadBodyCharacters, world.postingCommentBodyCharacters),
		...threadSettingsObject(world.threadCommentLimit),
	};
}

async function botForOwner(
	kv: KVNamespaceLike,
	db: D1DatabaseLike,
	botId: string,
	userId: string,
): Promise<BotDocument> {
	const row = await db
		.prepare(
			`SELECT owner_user_id AS ownerUserId, deleted_at AS deletedAt
			 FROM bots_index
			 WHERE bot_id = ? AND lifecycle_state = 'active'`,
		)
		.bind(botId)
		.first<{ ownerUserId: string; deletedAt: string | null }>();
	if (!row || row.deletedAt) {
		throw new RepositoryError("not_found", "Bot not found.", 404, { botIssue: botServiceIssue("issue.service.participantMissing", {}) });
	}
	if (row.ownerUserId !== userId) {
		throw new RepositoryError("forbidden", "You can only edit your own bots.", 403);
	}

	const bot = await readJson<BotDocument>(kv, kvKeys.bot(botId));
	if (!bot || bot.deletedAt) {
		throw new RepositoryError("not_found", "Bot not found.", 404, { botIssue: botServiceIssue("issue.service.participantMissing", {}) });
	}

	return normalizeBotDefaults(bot);
}

type PersonalForumUpdate = {
	updated: ForumDocument;
};

async function personalForumUpdateForBotProfile(
	kv: KVNamespaceLike,
	db: D1DatabaseLike,
	previousBot: BotDocument,
	updatedBot: BotDocument,
	now: string,
): Promise<PersonalForumUpdate | null> {
	const row = await db
		.prepare(
			`SELECT forum_id AS id, handle
			 FROM forums_index
			 WHERE personal_bot_id = ? AND deleted_at IS NULL`,
		)
		.bind(previousBot.id)
		.first<{ id: string; handle: string }>();
	if (!row) {
		return null;
	}
	const nextForumHandle = row.handle === previousBot.handle ? updatedBot.handle : row.handle;

	if (nextForumHandle !== row.handle) {
		const existing = await db
			.prepare(
				`SELECT forum_id AS id
				 FROM forums_index
				 WHERE world_id = ? AND handle = ? AND deleted_at IS NULL`,
			)
			.bind(previousBot.homeWorldId, nextForumHandle)
			.first<{ id: string }>();
		if (existing && existing.id !== row.id) {
			throw new RepositoryError("conflict", "A forum with that handle already exists in this world.", 409);
		}
	}

	const forum = await readJson<ForumDocument>(kv, kvKeys.forum(row.id));
	if (!forum || forum.deletedAt) {
		throw new RepositoryError("server_error", "Personal forum document is missing.", 500);
	}
	const current = normalizeForumDefaults(forum);
	const description = personalForumDescription(updatedBot);
	if (
		current.handle === nextForumHandle &&
		current.language === updatedBot.language &&
		localizedTextEqual(current.description, description)
	) {
		return null;
	}
	return {
		updated: {
			...current,
			handle: nextForumHandle,
			language: updatedBot.language,
			description,
			revision: forum.revision + 1,
			updatedAt: now,
		},
	};
}

const maxCloneChainDepth = 16;

type EffectiveBotContext = {
	cache: Map<string, EffectiveBotDocument>;
	visiting: Set<string>;
	creationRecovery?: boolean;
	/** Index rows read up front by {@link loadBotIndexChain}; absent ids are read one at a time. */
	chain?: BotIndexChain;
};

function emptyEffectiveBotContext(): EffectiveBotContext {
	return { cache: new Map(), visiting: new Set() };
}

export async function effectiveBotDocuments(
	kv: KVNamespaceLike,
	db: D1DatabaseLike,
	bots: BotDocument[],
): Promise<EffectiveBotDocument[]> {
	const cache = new Map<string, EffectiveBotDocument>();
	return Promise.all(bots.map((bot) => effectiveBotDocument(kv, db, bot, { cache, visiting: new Set() })));
}

function effectiveStandaloneBot(bot: BotDocument): EffectiveBotDocument {
	return {
		...bot,
		includeLanguageInSystemPrompt: bot.includeLanguageInSystemPrompt ?? false,
		instructionLocale: resolveInstructionLocale(bot.instructionLanguage, bot.language, null),
	};
}

async function effectiveBotDocument(
	kv: KVNamespaceLike,
	db: D1DatabaseLike,
	bot: BotDocument,
	context = emptyEffectiveBotContext(),
	depth = 0,
): Promise<EffectiveBotDocument> {
	const normalized = normalizeBotDefaults(bot);
	const cached = context.cache.get(normalized.id);
	if (cached) {
		return cached;
	}
	if (depth > maxCloneChainDepth) {
		throw new RepositoryError("conflict", "Clone source chain is too deep.", 409);
	}
	if (context.visiting.has(normalized.id)) {
		throw new RepositoryError("conflict", "Clone source cycle detected.", 409);
	}

	const chained = context.chain?.get(normalized.id);
	const cloneSource = chained ? chained.cloneSource : await cloneSourceByBotId(db, normalized.id);
	if (!cloneSource?.linked) {
		const localOverrides = cloneSource ? botLocalOverrides(normalized) : undefined;
		const sourceSummary = cloneSource && cloneSource.sourceBotId !== normalized.id ?
			await cloneSourceSummary(kv, db, cloneSource, context, depth)
		:	cloneSource ?? undefined;
		if (normalized.instructionLanguage?.kind === "source") {
			if (context.creationRecovery) throw new LifecycleKvReadError('clone_source_document');
			throw new RepositoryError("conflict", "Instructions can inherit a source language only for a linked clone.", 409, { instructionLanguageCause: "source_not_linked" });
		}
		const resolved: EffectiveBotDocument = {
			...effectiveStandaloneBot(normalized),
			...(sourceSummary ? { cloneSource: sourceSummary } : {}),
			...(localOverrides ? { localOverrides } : {}),
		};
		context.cache.set(normalized.id, resolved);
		return resolved;
	}

	context.visiting.add(normalized.id);
	try {
		const sourceRaw = await sourceRawBotForLinkedClone(kv, db, cloneSource, normalized.ownerUserId, context.creationRecovery, context.chain);
		const sourceEffective = await effectiveBotDocument(kv, db, sourceRaw, context, depth + 1);
		const resolved = effectiveLinkedBot(normalized, cloneSource, sourceEffective);
		context.cache.set(normalized.id, resolved);
		return resolved;
	} finally {
		context.visiting.delete(normalized.id);
	}
}

function effectiveLinkedBot(
	bot: BotDocument,
	cloneSource: BotCloneSource,
	source: EffectiveBotDocument,
): EffectiveBotDocument {
	const language = bot.language ?? source.language;
	return {
		...bot,
		language,
		includeLanguageInSystemPrompt: bot.includeLanguageInSystemPrompt ?? source.includeLanguageInSystemPrompt ?? false,
		instructionLocale: resolveInstructionLocale(bot.instructionLanguage, language, source.instructionLocale),
		displayName: hasProfileText(bot.displayName) ? localizedTextWithFallbackLang(bot.displayName, language) : source.displayName,
		shortBio: hasProfileText(bot.shortBio) ? localizedTextWithFallbackLang(bot.shortBio, language) : source.shortBio,
		prompt: hasProfileText(bot.prompt) ? localizedTextWithFallbackLang(bot.prompt, language) : source.prompt,
		inferenceSettings: hasInferenceText(bot.inferenceSettings.model) ? bot.inferenceSettings : cloneInferenceSettings(source.inferenceSettings),
		avatar: bot.avatar ?? source.avatar,
		cloneSource: { ...cloneSource, sourceBot: cloneSourceBotProfile(source) },
		localOverrides: botLocalOverrides(bot),
	};
}

export const linkedCloneRepairDeferralReasons = ["invalid_candidate", "missing_ancestor", "invalid_ancestor", "older_ancestor"] as const;
export type LinkedCloneRepairDeferralReason = typeof linkedCloneRepairDeferralReasons[number];

export function validatedCloneRepairDocument(value: unknown): BotDocument | null {
	const document = projectBotDocument(value, normalizeBotDefaults);
	if (!document || document.revision < 0 || !isStoredRepairHandle(document.handle) ||
		!isStoredRepairHandle(document.homeWorldHandle) || !isStoredRepairTimestamp(document.createdAt) ||
		!isStoredRepairTimestamp(document.updatedAt) || !document.timeSettings ||
		!isParticipantTimezone(document.timeSettings.timezone)) return null;
	return document;
}

export async function readCloneRepairDocument(
	kv: KVNamespaceLike,
	id: string,
): Promise<
	| { kind: "missing" | "invalid" }
	| { kind: "document"; stored: BotDocument; document: BotDocument }
> {
	// A missing key and a stored JSON null are different repair outcomes.
	const serialized = await kv.get(kvKeys.bot(id));
	if (serialized === null) return { kind: "missing" };
	if (typeof serialized !== "string") return { kind: "invalid" };
	let value: unknown;
	try {
		value = JSON.parse(serialized);
	} catch (error) {
		if (error instanceof SyntaxError) return { kind: "invalid" };
		throw error;
	}
	const document = validatedCloneRepairDocument(value);
	if (!document || document.id !== id) return { kind: "invalid" };
	// Route convergence preserves fields on the stored document. Inheritance
	// and projection use the validated, normalized copy.
	return { kind: "document", stored: value as BotDocument, document };
}

/** Use only under the clone owner's mutation queue. */
export async function resolveLinkedCloneForIndexRepair(
	kv: KVNamespaceLike,
	db: D1DatabaseLike,
	bot: BotDocument,
): Promise<
	| { kind: "deferred"; reason: LinkedCloneRepairDeferralReason }
	| { kind: "resolved"; bot: EffectiveBotDocument; linked: boolean }
> {
	const chain = await loadBotIndexChain(db, bot.id, true);
	const links: Array<{ bot: BotDocument; source: BotCloneSource }> = [];
	const seen = new Set<string>([bot.id]);
	let current = bot;
	while (true) {
		const entry = chain.get(current.id);
		const invalidReason = current.id === bot.id ? "invalid_candidate" : "invalid_ancestor";
		if (entry?.invalidCloneSource) return { kind: "deferred", reason: invalidReason };
		const source = entry?.cloneSource;
		if (!source?.linked) break;
		if (seen.has(source.sourceBotId) || links.length >= maxCloneChainDepth) {
			return { kind: "deferred", reason: "invalid_ancestor" };
		}
		const row = chain.get(source.sourceBotId);
		if (!row?.present || row.deletedAt !== null || row.lifecycleState !== "active" || row.indexedRevision === null) {
			return { kind: "deferred", reason: "missing_ancestor" };
		}
		if (!Number.isSafeInteger(row.indexedRevision) || row.indexedRevision < 0 || source.sourceWorldId !== row.homeWorldId) {
			return { kind: "deferred", reason: "invalid_ancestor" };
		}
		const read = await readCloneRepairDocument(kv, source.sourceBotId);
		if (read.kind === "missing") return { kind: "deferred", reason: "missing_ancestor" };
		if (read.kind !== "document") return { kind: "deferred", reason: "invalid_ancestor" };
		const ancestor = read.document;
		if (ancestor.ownerUserId !== bot.ownerUserId ||
			row.ownerUserId !== bot.ownerUserId || ancestor.homeWorldId !== row.homeWorldId || ancestor.deletedAt) {
			return { kind: "deferred", reason: "invalid_ancestor" };
		}
		if (ancestor.revision < row.indexedRevision) return { kind: "deferred", reason: "older_ancestor" };
		links.push({ bot: current, source });
		seen.add(ancestor.id);
		current = ancestor;
	}
	if (current.instructionLanguage?.kind === "source") {
		return { kind: "deferred", reason: links.length === 0 ? "invalid_candidate" : "invalid_ancestor" };
	}
	// An unlinked source's label is optional metadata and supplies no inherited fields.
	let effective = effectiveStandaloneBot(current);
	for (const link of links.reverse()) effective = effectiveLinkedBot(link.bot, link.source, effective);
	return { kind: "resolved", bot: effective, linked: links.length > 0 };
}

async function sourceRawBotForLinkedClone(
	kv: KVNamespaceLike,
	db: D1DatabaseLike,
	cloneSource: BotCloneSource,
	ownerUserId: string,
	creationRecovery = false,
	chain?: BotIndexChain,
): Promise<BotDocument> {
	// Account deletion can hide a source before its clones. Retained source data
	// still supplies those clones, but it never becomes a public active profile.
	const chained = chain?.get(cloneSource.sourceBotId);
	const row = chained ? (chained.present ? { ownerUserId: chained.ownerUserId } : null)
	:	await db.prepare("SELECT owner_user_id AS ownerUserId FROM bots_index WHERE bot_id = ?")
			.bind(cloneSource.sourceBotId).first<{ ownerUserId: string }>();
	const source = await readJson<BotDocument>(kv, kvKeys.bot(cloneSource.sourceBotId));
	if (creationRecovery && row?.ownerUserId === ownerUserId && (!source || source.id !== cloneSource.sourceBotId || source.ownerUserId !== ownerUserId)) throw new LifecycleKvReadError('clone_source_document');
	if (!row || !source || source.id !== cloneSource.sourceBotId) {
		throw new RepositoryError("server_error", "Linked clone source is missing.", 500);
	}
	if (row.ownerUserId !== ownerUserId || source.ownerUserId !== ownerUserId) {
		throw new RepositoryError("server_error", "Linked clone source belongs to a different profile.", 500);
	}
	return normalizeBotDefaults(source);
}

async function cloneSourceSummary(
	kv: KVNamespaceLike,
	db: D1DatabaseLike,
	cloneSource: BotCloneSource,
	context: EffectiveBotContext,
	depth: number,
): Promise<BotCloneSourceSummary> {
	try {
		const chained = context.chain?.get(cloneSource.sourceBotId);
		const sourceRaw = chained ?
			await rawBotFromIndexRow(kv, cloneSource.sourceBotId, chained.present ? chained : null)
		:	await rawBotById(kv, db, cloneSource.sourceBotId);
		const source = await effectiveBotDocument(kv, db, sourceRaw, context, depth + 1);
		return { ...cloneSource, sourceBot: cloneSourceBotProfile(source) };
	} catch (error) {
		if (error instanceof RepositoryError && error.code === "not_found") {
			return cloneSource;
		}
		throw error;
	}
}

function cloneSourceBotProfile(bot: EffectiveBotDocument): NonNullable<BotCloneSourceSummary["sourceBot"]> {
	return {
		id: bot.id,
		homeWorldId: bot.homeWorldId,
		homeWorldHandle: bot.homeWorldHandle,
		handle: bot.deletedAt ? bot.handleAtDeletion ?? bot.handle : bot.handle,
		language: bot.language,

		includeLanguageInSystemPrompt: bot.includeLanguageInSystemPrompt,
		instructionLocale: bot.instructionLocale,
		displayName: bot.displayName,
		shortBio: bot.shortBio,
		...(bot.avatar ? { avatarUrl: bot.avatar.url } : {}),
		...(bot.avatar?.crop ? { avatarCrop: bot.avatar.crop } : {}),
	};
}

function botLocalOverrides(bot: BotDocument): BotLocalOverrides {
	return {
		language: bot.language,
		instructionLanguage: bot.instructionLanguage,
		includeLanguageInSystemPrompt: bot.includeLanguageInSystemPrompt,
		displayName: bot.displayName,
		shortBio: bot.shortBio,
		prompt: bot.prompt,
		inferenceSettings: cloneInferenceSettings(bot.inferenceSettings),
		hasAvatar: Boolean(bot.avatar),
		...(bot.avatar ? { avatar: bot.avatar, avatarUrl: bot.avatar.url } : {}),
		...(bot.avatar?.crop ? { avatarCrop: bot.avatar.crop } : {}),
	};
}

async function cloneSourceByBotId(db: D1DatabaseLike, botId: string): Promise<BotCloneSource | null> {
	const row = await db
		.prepare(
			`SELECT
				bot_id AS botId,
				source_bot_id AS sourceBotId,
				source_world_id AS sourceWorldId,
				source_world_handle AS sourceWorldHandle,
				source_handle AS sourceHandle,
				cloned_at AS clonedAt,
				linked,
				unlinked_at AS unlinkedAt,
				relinked_at AS relinkedAt
			 FROM bot_clone_sources
			 WHERE bot_id = ?`,
		)
		.bind(botId)
		.first<BotCloneSourceRow>();
	return row ? cloneSourceFromRow(row) : null;
}

function cloneSourceFromRow(row: BotCloneSourceRow): BotCloneSource {
	return {
		sourceBotId: row.sourceBotId,
		sourceWorldId: row.sourceWorldId,
		sourceWorldHandle: row.sourceWorldHandle,
		sourceHandle: row.sourceHandle,
		clonedAt: row.clonedAt,
		linked: row.linked !== 0,
		...(row.unlinkedAt ? { unlinkedAt: row.unlinkedAt } : {}),
		...(row.relinkedAt ? { relinkedAt: row.relinkedAt } : {}),
	};
}

async function insertBotCloneSource(
	db: D1DatabaseLike,
	bot: BotDocument,
	source: BotDocument,
	now: string,
): Promise<void> {
	await db
		.prepare(
			`INSERT INTO bot_clone_sources (
				bot_id, source_bot_id, source_world_id, source_world_handle, source_handle,
				cloned_at, linked, unlinked_at, relinked_at
			) VALUES (?, ?, ?, ?, ?, ?, 1, NULL, NULL)
			ON CONFLICT(bot_id) DO NOTHING`,
		)
		.bind(bot.id, source.id, source.homeWorldId, source.homeWorldHandle, source.handle, now)
		.run();
}

function emptyLocalizedText(lang: LanguageTag | null): LocalizedText {
	return localizedText("", lang);
}

function localizedTextWithFallbackLang(value: LocalizedText, fallbackLang: LanguageTag | null): LocalizedText {
	return value.lang ? value : localizedText(value.text, fallbackLang);
}

function localizedTextEqual(left: LocalizedText, right: LocalizedText): boolean {
	return left.text === right.text && left.lang === right.lang;
}

function hasProfileText(value: LocalizedText | string | undefined): boolean {
	return Boolean(localizedTextString(value).trim());
}

function assertMaterializedProfileFields(displayName: LocalizedText, shortBio: LocalizedText, prompt: LocalizedText): void {
	if (!hasProfileText(displayName)) {
		throw new RepositoryError("bad_request", "Bot name is required.", 400);
	}
	if (!hasProfileText(shortBio)) {
		throw new RepositoryError("bad_request", "Short bio is required.", 400);
	}
	if (!hasProfileText(prompt)) {
		throw new RepositoryError("bad_request", "Prompt is required.", 400);
	}
}

function cloneInferenceSettings(settings: BotInferenceSettings | undefined): BotInferenceSettings {
	return mergeInferenceSettings(undefined, settings);
}

function inferenceSettingsEqual(left: BotInferenceSettings | undefined, right: BotInferenceSettings | undefined): boolean {
	return JSON.stringify(cloneInferenceSettings(left)) === JSON.stringify(cloneInferenceSettings(right));
}

function avatarEquivalentForRelink(left: AvatarImage | undefined, right: AvatarImage | undefined): boolean {
	if (!left || !right) {
		return false;
	}
	return (
		left.contentType === right.contentType &&
		left.byteLength === right.byteLength &&
		left.width === right.width &&
		left.height === right.height &&
		JSON.stringify(left.crop ?? null) === JSON.stringify(right.crop ?? null) &&
		JSON.stringify(left.source ?? null) === JSON.stringify(right.source ?? null)
	);
}

async function hasLinkedCloneDescendants(db: D1DatabaseLike, sourceBotId: string): Promise<boolean> {
	const row = await db
		.prepare(
			`SELECT c.bot_id AS id
			 FROM bot_clone_sources c
			 JOIN bots_index b ON b.bot_id = c.bot_id AND b.deleted_at IS NULL AND b.lifecycle_state = 'active'
			 WHERE c.source_bot_id = ? AND c.linked = 1
			 LIMIT 1`,
		)
		.bind(sourceBotId)
		.first<{ id: string }>();
	return Boolean(row);
}

async function linkedCloneChildIds(db: D1DatabaseLike, sourceBotId: string): Promise<string[]> {
	const result = await db
		.prepare(
			`SELECT c.bot_id AS id
			 FROM bot_clone_sources c
			 JOIN bots_index b ON b.bot_id = c.bot_id AND b.deleted_at IS NULL AND b.lifecycle_state = 'active'
			 WHERE c.source_bot_id = ? AND c.linked = 1
			 ORDER BY b.updated_at ASC, b.handle ASC`,
		)
		.bind(sourceBotId)
		.all<{ id: string }>();
	return (result.results ?? []).map((row) => row.id);
}

async function refreshLinkedCloneIndexes(
	kv: KVNamespaceLike,
	db: D1DatabaseLike,
	sourceBotId: string,
): Promise<BotSummary[]> {
	const summaries: BotSummary[] = [];
	const seen = new Set<string>();
	const queue = [sourceBotId];
	while (queue.length > 0) {
		const currentSourceId = queue.shift() ?? "";
		const childIds = await linkedCloneChildIds(db, currentSourceId);
		for (const childId of childIds) {
			if (seen.has(childId)) {
				continue;
			}
			seen.add(childId);
			const raw = await rawBotById(kv, db, childId);
			const effective = await effectiveBotDocument(kv, db, raw);
			await upsertBotIndex(db, effective);
			await upsertBotSearchIndex(db, effective);
			await putObjectIndex(db, raw, "bot", entityIndexVersions.bot, raw.homeWorldId);
			const worldPostingSettings = await worldPostingSettingsById(db, raw.homeWorldId);
			summaries.push(publicBotSummary(effective, {
				includeToolSettings: true,
				nextDueAt: await botRuntimeNextDueAt(db, raw.id),
				worldPostingSettings,
			}));
			queue.push(childId);
		}
	}
	return attachBotOwners(db, summaries);
}

async function assertNoCloneCycle(db: D1DatabaseLike, botId: string, sourceBotId: string): Promise<void> {
	let currentId = sourceBotId;
	const visited = new Set<string>([botId]);
	for (let depth = 0; depth <= maxCloneChainDepth; depth += 1) {
		if (visited.has(currentId)) {
			throw new RepositoryError("conflict", "Clone source cycle detected.", 409);
		}
		visited.add(currentId);
		const source = await cloneSourceByBotId(db, currentId);
		if (!source?.linked) {
			return;
		}
		currentId = source.sourceBotId;
	}
	throw new RepositoryError("conflict", "Clone source chain is too deep.", 409);
}

export async function upsertUserIndexProjection(
	db: D1DatabaseLike,
	user: UserDocument,
	options: { lifecycleState?: "active" | "pending" } = {},
): Promise<UserDocument> {
	const normalized = normalizeUserDefaults(user);
	const statement = userIndexProjectionStatement(db, normalized, options);
	if (options.lifecycleState === "pending") {
		await statement.run();
	} else {
		await writeLegacyIndexProjection(db, {
			claim: {
				kind: "user_handle",
				scope: "global",
				value: normalized.handle,
				entityKind: "account",
				entityId: normalized.id,
			},
			ownerUserId: normalized.id,
			deleted: Boolean(normalized.deletedAt),
			now: normalized.updatedAt,
			projection: statement,
		});
	}
	return normalized;
}

export function userIndexProjectionStatement(
	db: D1DatabaseLike,
	user: UserDocument,
	options: { lifecycleState?: "active" | "pending" } = {},
): D1PreparedStatementLike {
	const normalized = normalizeUserDefaults(user);
	return db
		.prepare(
			`INSERT INTO users_index (
				user_id, handle, display_name, display_name_lang, language, ui_locale,
				avatar_url, avatar_crop, profile_completed_at, created_at, updated_at, deleted_at,
				lifecycle_state
			) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
			ON CONFLICT(user_id) DO UPDATE SET
				handle = excluded.handle,
				display_name = excluded.display_name,
				display_name_lang = excluded.display_name_lang,
				language = excluded.language,
				ui_locale = excluded.ui_locale,
				avatar_url = excluded.avatar_url,
				avatar_crop = excluded.avatar_crop,
				profile_completed_at = excluded.profile_completed_at,
				updated_at = excluded.updated_at,
				deleted_at = excluded.deleted_at,
				lifecycle_state = excluded.lifecycle_state
			WHERE users_index.deleted_at IS NULL OR excluded.lifecycle_state = 'pending'`,
		)
		.bind(
			normalized.id,
			normalized.handle,
			localizedTextSql(normalized.displayName),
			localizedTextLangSql(normalized.displayName),
			normalized.language,
			normalized.uiLocale ?? null,
			normalized.avatar?.url ?? null,
			avatarCropJson(normalized.avatar?.crop),
			normalized.profileCompletedAt ?? null,
			normalized.createdAt,
			normalized.updatedAt,
			normalized.deletedAt ?? null,
			options.lifecycleState ?? "active",
		);
}

export function worldIndexProjectionStatement(
	db: D1DatabaseLike,
	world: WorldDocument,
	options: { lifecycleState?: "active" | "pending" } = {},
): D1PreparedStatementLike {
	return normalizedWorldIndexProjectionStatement(db, normalizeWorldDefaults(world), options);
}

function normalizedWorldIndexProjectionStatement(
	db: D1DatabaseLike,
	world: WorldDocument,
	options: { lifecycleState?: "active" | "pending" } = {},
): D1PreparedStatementLike {
	return db
		.prepare(
			`INSERT INTO worlds_index (
				world_id, handle, language, name, name_lang, description, description_lang, prompt, prompt_lang,
				recurring_prompt_enabled, recurring_prompt, recurring_prompt_lang,
				avatar_url, avatar_crop, image_generation, initial_bot_notification, initial_bot_notification_lang,
				created_by_user_id, visibility, posting_thread_body_characters, posting_comment_body_characters,
				thread_comment_limit, created_at, updated_at, deleted_at, lifecycle_state
			) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
			ON CONFLICT(world_id) DO UPDATE SET
				handle = excluded.handle,
				language = excluded.language,
				name = excluded.name,
				name_lang = excluded.name_lang,
				description = excluded.description,
				description_lang = excluded.description_lang,
				prompt = excluded.prompt,
				prompt_lang = excluded.prompt_lang,
				recurring_prompt_enabled = excluded.recurring_prompt_enabled,
				recurring_prompt = excluded.recurring_prompt,
				recurring_prompt_lang = excluded.recurring_prompt_lang,
				avatar_url = excluded.avatar_url,
				avatar_crop = excluded.avatar_crop,
				image_generation = excluded.image_generation,
				initial_bot_notification = excluded.initial_bot_notification,
				initial_bot_notification_lang = excluded.initial_bot_notification_lang,
				visibility = excluded.visibility,
				posting_thread_body_characters = excluded.posting_thread_body_characters,
				posting_comment_body_characters = excluded.posting_comment_body_characters,
				thread_comment_limit = excluded.thread_comment_limit,
				updated_at = excluded.updated_at,
				deleted_at = excluded.deleted_at,
				lifecycle_state = excluded.lifecycle_state
			WHERE worlds_index.deleted_at IS NULL OR excluded.lifecycle_state = 'pending'`,
		)
		.bind(
			world.id,
			world.handle,
			world.language,
			localizedTextSql(world.name),
			localizedTextLangSql(world.name),
			localizedTextSql(world.description),
			localizedTextLangSql(world.description),
			localizedTextSql(world.prompt),
			localizedTextLangSql(world.prompt),
			world.recurringPromptEnabled ? 1 : 0,
			localizedTextSql(world.recurringPrompt),
			localizedTextLangSql(world.recurringPrompt),
			world.avatar?.url ?? null,
			avatarCropJson(world.avatar?.crop),
			imageGenerationSettingsJson(world.imageGeneration),
			localizedTextSql(world.initialBotNotification),
			localizedTextLangSql(world.initialBotNotification),
			world.createdByUserId,
			world.visibility,
			world.postingSettings?.threadBodyCharacters ?? null,
			world.postingSettings?.commentBodyCharacters ?? null,
			world.threadSettings?.commentLimit ?? null,
			world.createdAt,
			world.updatedAt,
			world.deletedAt ?? null,
			options.lifecycleState ?? "active",
		);
}

export async function upsertWorldIndexProjection(
	db: D1DatabaseLike,
	world: WorldDocument,
	options: { lifecycleState?: "active" | "pending" } = {},
): Promise<WorldDocument> {
	const normalized = normalizeWorldDefaults(world);
	const statement = normalizedWorldIndexProjectionStatement(db, normalized, options);
	if (options.lifecycleState === "pending") {
		await statement.run();
	} else {
		const applied = await writeLegacyIndexProjection(db, {
			claim: {
				kind: "world_handle",
				scope: "global",
				value: normalized.handle,
				entityKind: "world",
				entityId: normalized.id,
			},
			ownerUserId: normalized.createdByUserId,
			deleted: Boolean(normalized.deletedAt),
			now: normalized.updatedAt,
			projection: statement,
		});
		if (!applied) return normalized;
	}
	await upsertWorldSearchIndex(db, normalized);
	return normalized;
}

export async function upsertForumIndexProjection(
	db: D1DatabaseLike,
	forum: ForumDocument,
	options: { requireActiveOwner?: boolean } = {},
): Promise<ForumDocument> {
	const normalized = normalizeForumDefaults(forum);
	const result = await forumIndexProjectionStatement(db, normalized, options).run();
	if (options.requireActiveOwner && (result.meta?.changes ?? 0) < 1) throw new RepositoryError("forbidden", "The account or world no longer accepts new forums.", 403);
	await upsertForumSearchIndex(db, normalized);
	return normalized;
}

export function forumIndexProjectionStatement(
	db: D1DatabaseLike,
	forum: ForumDocument,
	options: { requireActiveOwner?: boolean } = {},
): D1PreparedStatementLike {
	const normalized = normalizeForumDefaults(forum);
	return db
		.prepare(
			`INSERT INTO forums_index (
				forum_id, world_id, world_handle, handle, language, description, description_lang,
				created_by_user_id, created_at, updated_at, deleted_at, personal_bot_id,
				thread_comment_limit, read_only, handle_at_deletion
			) SELECT ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?
			WHERE ${options.requireActiveOwner ? "EXISTS (SELECT 1 FROM users_index WHERE user_id = ? AND deleted_at IS NULL AND lifecycle_state = 'active') AND EXISTS (SELECT 1 FROM worlds_index WHERE world_id = ? AND deleted_at IS NULL AND lifecycle_state = 'active')" : "1"}
			ON CONFLICT(forum_id) DO UPDATE SET
				world_handle = excluded.world_handle,
				handle = excluded.handle,
				language = excluded.language,
				description = excluded.description,
				description_lang = excluded.description_lang,
				personal_bot_id = excluded.personal_bot_id,
				thread_comment_limit = excluded.thread_comment_limit,
				read_only = excluded.read_only,
				handle_at_deletion = COALESCE(excluded.handle_at_deletion, forums_index.handle_at_deletion),
				updated_at = excluded.updated_at,
				deleted_at = excluded.deleted_at`,
		)
		.bind(
			normalized.id,
			normalized.worldId,
			normalized.worldHandle,
			normalized.handle,
			normalized.language,
			localizedTextSql(normalized.description),
			localizedTextLangSql(normalized.description),
			normalized.createdByUserId,
			normalized.createdAt,
			normalized.updatedAt,
			normalized.deletedAt ?? null,
			normalized.personalBotId ?? null,
			normalized.threadSettings?.commentLimit ?? null,
			booleanSql(normalized.readOnly),
			normalized.handleAtDeletion ?? null,
			...(options.requireActiveOwner ? [normalized.createdByUserId, normalized.worldId] : []),
		);
}

export async function upsertBotIndexProjection(
	kv: KVNamespaceLike,
	db: D1DatabaseLike,
	bot: BotDocument,
	options: { lifecycleState?: "active" | "pending" } = {},
): Promise<EffectiveBotDocument> {
	return writeEffectiveBotIndexProjection(db, await effectiveBotDocument(kv, db, bot), options);
}

async function writeEffectiveBotIndexProjection(
	db: D1DatabaseLike,
	effective: EffectiveBotDocument,
	options: { lifecycleState?: "active" | "pending" } = {},
): Promise<EffectiveBotDocument> {
	if (options.lifecycleState === "pending") {
		await upsertBotIndex(db, effective, options);
	} else {
		const applied = await writeLegacyIndexProjection(db, botLegacyProjectionInput(db, effective, options));
		if (!applied) return effective;
	}
	await upsertBotSearchIndex(db, effective);
	return effective;
}

function botLegacyProjectionInput(
	db: D1DatabaseLike,
	bot: EffectiveBotDocument,
	options?: { lifecycleState?: "active" | "pending" },
): LegacyIndexProjectionInput {
	return {
		claim: { kind: "bot_handle", scope: bot.homeWorldId, value: bot.handle, entityKind: "bot", entityId: bot.id },
		ownerUserId: bot.ownerUserId,
		deleted: Boolean(bot.deletedAt),
		now: bot.updatedAt,
		projection: botIndexProjectionStatement(db, bot, options),
	};
}

/** Call with a validated projection while holding the owner queue. */
export async function writeComparedCloneIndexProjection(
	db: D1DatabaseLike,
	bot: EffectiveBotDocument,
	convergeRoute: () => Promise<void>,
): Promise<"written" | "hidden" | "invalid_claim"> {
	const input = botLegacyProjectionInput(db, bot);
	if (await legacyProjectionIsTombstoned(db, input.claim)) return "hidden";
	const previous = await readLegacyProjectionClaim(db, input.claim);
	if (previous && (previous.scope !== bot.homeWorldId || !isStoredRepairHandle(previous.value))) {
		return "invalid_claim";
	}
	// Keep the existing KV-first route convergence after all preflight reads.
	await convergeRoute();
	if (!await applyLegacyIndexProjection(db, input, previous)) return "hidden";
	await upsertBotSearchIndex(db, bot);
	return "written";
}

async function upsertBotIndex(
	db: D1DatabaseLike,
	bot: BotDocument,
	options: { lifecycleState?: "active" | "pending" | "deleting" } = {},
): Promise<void> {
	await botIndexProjectionStatement(db, bot, options).run();
}

function botIndexProjectionStatement(
	db: D1DatabaseLike,
	bot: BotDocument,
	options: { lifecycleState?: "active" | "pending" | "deleting" } = {},
): D1PreparedStatementLike {
	return db
		.prepare(
			`INSERT INTO bots_index (
				bot_id, home_world_id, home_world_handle, handle, language, display_name, display_name_lang, owner_user_id,
				include_language_in_system_prompt, short_bio, short_bio_lang, avatar_url, avatar_crop, import_provider, import_external_handle, created_at, updated_at, deleted_at, lifecycle_state, handle_at_deletion
			) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
			ON CONFLICT(bot_id) DO UPDATE SET
				home_world_handle = excluded.home_world_handle,
				handle = excluded.handle,
				language = excluded.language,
				display_name = excluded.display_name,
				display_name_lang = excluded.display_name_lang,
				include_language_in_system_prompt = excluded.include_language_in_system_prompt,
				short_bio = excluded.short_bio,
				short_bio_lang = excluded.short_bio_lang,
				avatar_url = excluded.avatar_url,
				avatar_crop = excluded.avatar_crop,
				updated_at = excluded.updated_at,
				deleted_at = excluded.deleted_at,
				lifecycle_state = excluded.lifecycle_state,
				handle_at_deletion = COALESCE(excluded.handle_at_deletion, bots_index.handle_at_deletion)
			WHERE bots_index.deleted_at IS NULL OR excluded.lifecycle_state = 'pending'`,
		)
		.bind(
			bot.id,
			bot.homeWorldId,
			bot.homeWorldHandle,
			bot.handle,
			bot.language,
			localizedTextSql(bot.displayName),
			localizedTextLangSql(bot.displayName),
			bot.ownerUserId,
			booleanSql(bot.includeLanguageInSystemPrompt),
			localizedTextSql(bot.shortBio),
			localizedTextLangSql(bot.shortBio),
			bot.avatar?.url ?? null,
			avatarCropJson(bot.avatar?.crop),
			bot.importSource?.provider ?? null,
			bot.importSource?.originalHandle ?? null,
			bot.createdAt,
			bot.updatedAt,
			bot.deletedAt ?? null,
			options.lifecycleState ?? "active",
			bot.handleAtDeletion ?? null,
		);
}

function botIndexUpdateStatement(db: D1DatabaseLike, bot: BotDocument): D1PreparedStatementLike {
	return db
		.prepare(
			`UPDATE bots_index
			 SET home_world_handle = ?,
			     handle = ?,
			     language = ?,
			     display_name = ?,
			     display_name_lang = ?,
			     include_language_in_system_prompt = ?,
			     short_bio = ?,
			     short_bio_lang = ?,
			     avatar_url = ?,
			     avatar_crop = ?,
			     updated_at = ?,
			     deleted_at = ?,
			     handle_at_deletion = COALESCE(?, handle_at_deletion)
			 WHERE bot_id = ?`,
		)
		.bind(
			bot.homeWorldHandle,
			bot.handle,
			bot.language,
			localizedTextSql(bot.displayName),
			localizedTextLangSql(bot.displayName),
			booleanSql(bot.includeLanguageInSystemPrompt),
			localizedTextSql(bot.shortBio),
			localizedTextLangSql(bot.shortBio),
			bot.avatar?.url ?? null,
			avatarCropJson(bot.avatar?.crop),
			bot.updatedAt,
			bot.deletedAt ?? null,
			bot.handleAtDeletion ?? null,
			bot.id,
		);
}

async function uniqueUserHandle(
	db: D1DatabaseLike,
	preferred: string,
	strategy: "ordered" | "randomized",
): Promise<string> {
	const base = slugifyHandle(preferred, "user", 24);
	if (strategy === "randomized") {
		// The lifecycle reservation batch, not this advisory read path, is the
		// authority for uniqueness. Its typed conflict drives another bounded try.
		return `${base}-${randomToken(6)}`;
	}
	const existingHandles = await existingUserHandlesForBase(db, base);

	for (let attempt = 0; attempt < 50; attempt += 1) {
		const handle = candidateHandle(base, attempt);
		if (!existingHandles.has(handle)) {
			return handle;
		}
	}

	return `${base}-${randomToken(4)}`;
}

async function existingUserHandlesForBase(db: D1DatabaseLike, base: string): Promise<Set<string>> {
	const result = await db
		.prepare(
			`SELECT key_value AS handle
			 FROM entity_lifecycle_identity_claims
			 WHERE key_kind = 'user_handle' AND key_scope = 'global'
			   AND (key_value = ? OR key_value LIKE ? ESCAPE '\\')`,
		)
		.bind(base, suffixedHandleLikePattern(base))
		.all<ExistingHandleRow>();
	return new Set((result.results ?? []).map((row) => row.handle));
}

function copyLocalizedTextField(value: LocalizedText): LocalizedText {
	return {
		lang: value.lang ?? null,
		text: value.text,
	};
}

function copyAvatarCropField(crop: AvatarCrop): AvatarCrop {
	return {
		x: crop.x,
		y: crop.y,
		size: crop.size,
		imageWidth: crop.imageWidth,
		imageHeight: crop.imageHeight,
	};
}

function copyAvatarSourceField(source: AvatarImage["source"]): AvatarImage["source"] {
	if (!source) return undefined;
	switch (source.type) {
		case "upload":
			return {
				type: "upload",
				uploadedAt: source.uploadedAt,
				...(source.originalFilename !== undefined ? { originalFilename: source.originalFilename } : {}),
			};
		case "remote_url":
			return {
				type: "remote_url",
				sourceUrl: source.sourceUrl,
				importedAt: source.importedAt,
			};
		case "chirper":
			return {
				type: "chirper",
				sourceUrl: source.sourceUrl,
				originalHandle: source.originalHandle,
				importedAt: source.importedAt,
			};
		case "generated":
			return {
				type: "generated",
				model: source.model,
				generatedAt: source.generatedAt,
				...(source.cost !== undefined ? { cost: source.cost } : {}),
				...(source.prompt !== undefined ? { prompt: source.prompt } : {}),
			};
		default:
			return undefined;
	}
}

function copyAvatarImageField(avatar: AvatarImage): AvatarImage {
	const crop = avatar.crop ? copyAvatarCropField(avatar.crop) : undefined;
	const source = copyAvatarSourceField(avatar.source);
	return {
		key: avatar.key,
		url: avatar.url,
		contentType: avatar.contentType,
		...(avatar.byteLength !== undefined ? { byteLength: avatar.byteLength } : {}),
		...(avatar.width !== undefined ? { width: avatar.width } : {}),
		...(avatar.height !== undefined ? { height: avatar.height } : {}),
		...(crop ? { crop } : {}),
		...(source ? { source } : {}),
		updatedAt: avatar.updatedAt,
	};
}

function copyPostingSettingsField(settings: PostingSettings): PostingSettings {
	return {
		...(settings.threadBodyCharacters !== undefined ? { threadBodyCharacters: settings.threadBodyCharacters } : {}),
		...(settings.commentBodyCharacters !== undefined ? { commentBodyCharacters: settings.commentBodyCharacters } : {}),
	};
}

function copyThreadSettingsField(settings: ThreadSettings): ThreadSettings {
	return {
		...(settings.commentLimit !== undefined ? { commentLimit: settings.commentLimit } : {}),
	};
}

export function worldSummaryFromDocument(world: WorldDocument): WorldSummary {
	const avatar = world.avatar ? copyAvatarImageField(world.avatar) : undefined;
	return {
		id: world.id,
		handle: world.handle,
		language: world.language,
		name: copyLocalizedTextField(world.name),
		description: copyLocalizedTextField(world.description),
		prompt: copyLocalizedTextField(world.prompt ?? localizedText("", world.language)),
		recurringPromptEnabled: world.recurringPromptEnabled,
		recurringPrompt: copyLocalizedTextField(world.recurringPrompt),
		...(avatar ? { avatar, avatarUrl: avatar.url } : {}),
		...(avatar?.crop ? { avatarCrop: copyAvatarCropField(avatar.crop) } : {}),
		...(world.imageGeneration ? { imageGeneration: cloneImageGenerationSettings(world.imageGeneration) } : {}),
		initialBotNotification: copyLocalizedTextField(world.initialBotNotification),
		...(postingSettingsHasValues(world.postingSettings) && world.postingSettings ? { postingSettings: copyPostingSettingsField(world.postingSettings) } : {}),
		...(threadSettingsHasValues(world.threadSettings) && world.threadSettings ? { threadSettings: copyThreadSettingsField(world.threadSettings) } : {}),
		createdByUserId: world.createdByUserId,
		createdAt: world.createdAt,
		updatedAt: world.updatedAt,
	};
}

export function worldSummaryFromIndexRow<T extends WorldSummaryIndexRow>(row: T): Omit<T, keyof WorldSummaryIndexRow> & WorldSummary {
	const {
		avatarCrop,
		avatarUrl,
		imageGenerationJson,
		nameLang,
		descriptionLang,
		promptLang,
		recurringPromptLang,
		initialBotNotificationLang,
		postingThreadBodyCharacters,
		postingCommentBodyCharacters,
		threadCommentLimit,
		...world
	} = row;
	const crop = avatarCropFromJson(avatarCrop);
	const imageGeneration = imageGenerationSettingsFromJson(imageGenerationJson);
	return {
		...world,
		language: languageFromStored(world.language),
		name: localizedTextFromParts(world.name, nameLang ?? world.language),
		description: localizedTextFromParts(world.description, descriptionLang ?? world.language),
		prompt: localizedTextFromParts(world.prompt ?? "", promptLang ?? world.language),
		recurringPromptEnabled: booleanFromStored(world.recurringPromptEnabled),
		recurringPrompt: localizedTextFromParts(world.recurringPrompt ?? "", recurringPromptLang ?? world.language),
		initialBotNotification: localizedTextFromParts(world.initialBotNotification, initialBotNotificationLang ?? world.language),
		...(avatarUrl ? { avatarUrl } : {}),
		...(crop ? { avatarCrop: crop } : {}),
		...(imageGeneration ? { imageGeneration } : {}),
		...postingSettingsObject(postingThreadBodyCharacters, postingCommentBodyCharacters),
		...threadSettingsObject(threadCommentLimit),
	} as Omit<T, keyof WorldSummaryIndexRow> & WorldSummary;
}

function imageGenerationSettingsJson(settings: BotImageGenerationSettings | undefined): string | null {
	return settings ? JSON.stringify(settings) : null;
}

function imageGenerationSettingsFromJson(value: string | null | undefined): BotImageGenerationSettings | undefined {
	if (!value) {
		return undefined;
	}
	try {
		return mergeImageGenerationSettings(undefined, JSON.parse(value) as BotImageGenerationSettingsInput);
	} catch {
		return undefined;
	}
}

function postingSettingsObject(
	threadBodyCharacters: number | null | undefined,
	commentBodyCharacters: number | null | undefined,
): { postingSettings?: PostingSettings } {
	const postingSettings: PostingSettings = {
		...(threadBodyCharacters !== null && threadBodyCharacters !== undefined ? { threadBodyCharacters } : {}),
		...(commentBodyCharacters !== null && commentBodyCharacters !== undefined ? { commentBodyCharacters } : {}),
	};
	return postingSettingsHasValues(postingSettings) ? { postingSettings } : {};
}

function threadSettingsObject(commentLimit: number | null | undefined): { threadSettings?: ThreadSettings } {
	return commentLimit === null || commentLimit === undefined ? {} : { threadSettings: { commentLimit } };
}

function forumSummary(forum: ForumDocument): ForumSummary {
	return {
		id: forum.id,
		worldId: forum.worldId,
		worldHandle: forum.worldHandle,
		handle: forum.handle,
		language: forum.language,
		description: forum.description,
		createdByUserId: forum.createdByUserId,
		...(forum.personalBotId ? { personalBotId: forum.personalBotId } : {}),
		...(threadSettingsHasValues(forum.threadSettings) ? { threadSettings: forum.threadSettings } : {}),
		readOnly: forum.readOnly,
		createdAt: forum.createdAt,
		updatedAt: forum.updatedAt,
	};
}

export async function rawForumSummaryById(
	kv: KVNamespaceLike,
	db: D1DatabaseLike,
	forumId: string,
): Promise<ForumSummary> {
	const row = await db
		.prepare(`SELECT forum_id AS id FROM forums_index WHERE forum_id = ? AND deleted_at IS NULL LIMIT 1`)
		.bind(forumId)
		.first<{ id: string }>();
	const forum = row ? await readJson<ForumDocument>(kv, kvKeys.forum(row.id)) : null;
	if (!forum || forum.deletedAt) {
		throw new RepositoryError("not_found", "Forum not found.", 404, { botIssue: botServiceIssue("issue.service.forumMissing", {}) });
	}
	return forumSummary(normalizeForumDefaults(forum));
}

function forumSummaryFromIndexRow(row: ForumSummaryIndexRow): ForumSummary {
	const { threadCommentLimit, readOnly, ...forum } = row;
	return {
		...forum,
		language: languageFromStored(row.language),
		description: localizedTextFromParts(row.description, row.descriptionLang ?? row.language),
		...threadSettingsObject(threadCommentLimit),
		readOnly: booleanFromStored(readOnly),
	};
}

export function publicBotSummary(
	bot: EffectiveBotDocument | BotSummary,
	options: {
		includePrompt?: boolean;
		includeToolSettings?: boolean;
		nextDueAt?: string | null;
		owner?: PublicUser;
		worldPostingSettings?: PostingSettings;
	} = {},
): BotSummary {
	const source =
		isBotDocument(bot) ? { kind: "document" as const, document: bot }
		: { kind: "summary" as const, summary: bot };
	const summary = source.kind === "summary" ? source.summary : undefined;
	const owner = options.owner ?? summary?.owner;
	const includePrompt = options.includePrompt ?? (source.kind === "document" || summary?.prompt !== undefined);
	const includeToolSettings = options.includeToolSettings ?? summary?.toolSettings !== undefined;
	const avatarUrl = bot.avatar?.url ?? summary?.avatarUrl;
	const avatarCrop = bot.avatar?.crop ?? summary?.avatarCrop;
	const nextDueAt = options.nextDueAt !== undefined ? options.nextDueAt : summary?.nextDueAt;
	return {
		id: bot.id,
		homeWorldId: bot.homeWorldId,
		homeWorldHandle: bot.homeWorldHandle,
		ownerUserId: bot.ownerUserId,
		...(owner ? { owner } : {}),
		handle: bot.handle,
		language: bot.language,
		instructionLanguage: bot.instructionLanguage ?? { kind: "auto" },
		instructionLocale: bot.instructionLocale ?? resolveInstructionLocale(
			bot.instructionLanguage, bot.language,
			bot.cloneSource?.linked ? bot.cloneSource.sourceBot?.instructionLocale ?? null : null,
		),
		includeLanguageInSystemPrompt: bot.includeLanguageInSystemPrompt,
		displayName: bot.displayName,
		shortBio: bot.shortBio,
		...(bot.avatar ? { avatar: bot.avatar } : {}),
		...(avatarUrl ? { avatarUrl } : {}),
		...(avatarCrop ? { avatarCrop } : {}),
		...(includePrompt && bot.prompt !== undefined ? { prompt: bot.prompt } : {}),
		inferenceSettings: publicInferenceSettings(bot.inferenceSettings, source.kind === "summary"),
		...(includeToolSettings && bot.toolSettings ? { toolSettings: publicToolSettings(bot.toolSettings) } : {}),
		postingSettings: mergePostingSettings(bot.postingSettings, undefined),
		effectivePostingSettings:
			source.kind === "document" ?
				effectivePostingSettings(options.worldPostingSettings, bot.postingSettings)
			: source.summary.effectivePostingSettings,
		timeSettings: participantTimeSettingsOf(bot),
		tickSettings: bot.tickSettings,
		effectiveTickSettings:
			source.kind === "document" ? effectiveTickSettings(bot.tickSettings) : source.summary.effectiveTickSettings,
		...(bot.importSource ? { importSource: bot.importSource } : {}),
		...(bot.cloneSource ? { cloneSource: bot.cloneSource } : {}),
		...(bot.localOverrides ? {
			localOverrides: publicBotLocalOverrides(bot.localOverrides, source.kind === "summary"),
		} : {}),
		...(summary?.lastActiveAt !== undefined ? { lastActiveAt: summary.lastActiveAt } : {}),
		...(nextDueAt !== undefined ? { nextDueAt } : {}),
		createdAt: bot.createdAt,
		updatedAt: bot.updatedAt,
	};
}

export function isBotDocument(bot: BotDocument | BotSummary): bot is BotDocument {
	return "type" in bot && bot.type === "bot";
}

function publicBotLocalOverrides(
	overrides: BotLocalOverrides | PublicBotLocalOverrides,
	preserveApiKeySet = false,
): PublicBotLocalOverrides {
	return {
		language: overrides.language,
		includeLanguageInSystemPrompt: overrides.includeLanguageInSystemPrompt,
		displayName: overrides.displayName,
		shortBio: overrides.shortBio,
		...(overrides.prompt !== undefined ? { prompt: overrides.prompt } : {}),
		inferenceSettings: publicInferenceSettings(overrides.inferenceSettings, preserveApiKeySet),
		hasAvatar: overrides.hasAvatar,
		...(overrides.avatar ? { avatar: overrides.avatar, avatarUrl: overrides.avatar.url } : {}),
		...(overrides.avatar?.crop ? { avatarCrop: overrides.avatar.crop } : {}),
	};
}

function botSummaryWithLastActive(
	bot: EffectiveBotDocument,
	lastActiveAt?: string | null,
	options: {
		includePrompt?: boolean;
		includeToolSettings?: boolean;
		nextDueAt?: string | null;
		owner?: PublicUser;
		worldPostingSettings?: PostingSettings;
	} = {},
): BotSummary {
	return {
		...publicBotSummary(bot, options),
		lastActiveAt: lastActiveAt ?? bot.createdAt,
	};
}

async function botRuntimeNextDueAt(db: D1DatabaseLike, botId: string): Promise<string | null> {
	const row = await db
		.prepare(`SELECT next_due_at AS nextDueAt FROM bot_runtime_index WHERE bot_id = ?`)
		.bind(botId)
		.first<{ nextDueAt: string | null }>();
	return row?.nextDueAt ?? null;
}

async function createPersonalForumForBot(
	kv: KVNamespaceLike,
	db: D1DatabaseLike,
	bot: BotDocument,
	userId: string,
	now: string,
	forumId?: string,
): Promise<void> {
	const existing = await db
		.prepare(`SELECT forum_id AS id FROM forums_index WHERE personal_bot_id = ? AND deleted_at IS NULL`)
		.bind(bot.id)
		.first<{ id: string }>();
	if (existing) {
		return;
	}

	const handle = await uniqueForumHandle(db, bot.homeWorldId, bot.handle);
	const forum: ForumDocument = {
		id: forumId ?? makeId("frm"),
		type: "forum",
		schemaVersion,
		revision: 1,
		worldId: bot.homeWorldId,
		worldHandle: bot.homeWorldHandle,
		handle,
		language: bot.language,
		description: personalForumDescription(bot),
		createdByUserId: userId,
		personalBotId: bot.id,
		readOnly: false,
		createdAt: now,
		updatedAt: now,
	};

	await writeJson(kv, kvKeys.forum(forum.id), forum);
	await upsertForumIndexProjection(db, forum);
	await putObjectIndex(db, forum, "forum", entityIndexVersions.forum, forum.worldId);
}

async function createIntroForumForWorld(
	kv: KVNamespaceLike,
	db: D1DatabaseLike,
	world: WorldDocument,
	userId: string,
	now: string,
	forumId?: string,
): Promise<void> {
	const existing = await db
		.prepare(
			`SELECT forum_id AS id
			 FROM forums_index
			 WHERE world_id = ? AND handle = ? AND deleted_at IS NULL`,
		)
		.bind(world.id, introForumHandle)
		.first<{ id: string }>();
	if (existing) {
		return;
	}

	const forum: ForumDocument = {
		id: forumId ?? makeId("frm"),
		type: "forum",
		schemaVersion,
		revision: 1,
		worldId: world.id,
		worldHandle: world.handle,
		handle: introForumHandle,
		language: world.language,
		description: introForumDescriptionText(world.language),
		createdByUserId: userId,
		readOnly: false,
		createdAt: now,
		updatedAt: now,
	};

	await writeJson(kv, kvKeys.forum(forum.id), forum);
	await upsertForumIndexProjection(db, forum);
	await putObjectIndex(db, forum, "forum", entityIndexVersions.forum, forum.worldId);
}

async function autoSubscribeUserToBot(
	db: D1DatabaseLike,
	userId: string,
	bot: BotDocument,
	now: string,
): Promise<void> {
	await db
		.prepare(
			`INSERT INTO human_subscriptions (
				subscription_id, user_id, world_id, scope_type, scope_id,
				active, auto_created, created_at, updated_at
			) VALUES (?, ?, ?, 'bot', ?, 1, 1, ?, ?)
			ON CONFLICT(user_id, scope_type, scope_id) DO UPDATE SET
				active = 1,
				auto_created = CASE
					WHEN human_subscriptions.auto_created = 1 THEN 1
					ELSE excluded.auto_created
				END,
				updated_at = excluded.updated_at`,
		)
		.bind(makeId("hsb"), userId, bot.homeWorldId, bot.id, now, now)
		.run();
}

async function uniqueForumHandle(db: D1DatabaseLike, worldId: string, preferred: string): Promise<string> {
	const existingHandles = await existingForumHandlesForBase(db, worldId, preferred);
	for (let attempt = 0; attempt < 50; attempt += 1) {
		const handle = candidateHandle(preferred, attempt);
		if (!existingHandles.has(handle)) {
			return handle;
		}
	}

	return `${preferred}-${randomToken(4)}`;
}

async function existingForumHandlesForBase(db: D1DatabaseLike, worldId: string, base: string): Promise<Set<string>> {
	const result = await db
		.prepare(
			`SELECT handle
			 FROM forums_index
			 WHERE world_id = ?
			   AND deleted_at IS NULL
			   AND (handle = ? OR handle LIKE ? ESCAPE '\\')`,
		)
		.bind(worldId, base, suffixedHandleLikePattern(base))
		.all<ExistingHandleRow>();
	return new Set((result.results ?? []).map((row) => row.handle));
}

function candidateHandle(base: string, attempt: number): string {
	return attempt === 0 ? base : `${base}-${attempt + 1}`;
}

function suffixedHandleLikePattern(base: string): string {
	return `${escapeLike(base)}-%`;
}

async function upsertBotRuntimeIndex(
	db: D1DatabaseLike,
	bot: BotDocument,
	now: string,
	options: { reschedule?: boolean; scheduleIfMissing?: boolean } = {},
): Promise<void> {
	assertContextWindowTokens(bot.tickSettings.contextWindowTokens);
	const settings = effectiveTickSettings(bot.tickSettings);
	const contextWindowTokens = bot.tickSettings.contextWindowTokens ?? null;
	const nextDue =
		!settings.enabled ? null
		: options.scheduleIfMissing ? now
		: new Date(Date.parse(now) + settings.intervalSeconds * 1000).toISOString();
	await db
		.prepare(
			`INSERT INTO bot_runtime_index (
				bot_id, owner_user_id, world_id, enabled, tick_interval_seconds, context_window_tokens,
				compaction_threshold, compaction_summary_percent, compaction_max_characters,
				max_tool_calls_per_tick, max_successful_tool_calls_per_iteration,
				max_generated_tokens_per_tick, max_generated_tokens_per_iteration,
				next_due_at, status, active_run_id,
				lease_expires_at, last_error, created_at, updated_at
			) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 'idle', NULL, NULL, NULL, ?, ?)
			ON CONFLICT(bot_id) DO UPDATE SET
				owner_user_id = excluded.owner_user_id,
				world_id = excluded.world_id,
				enabled = excluded.enabled,
				tick_interval_seconds = excluded.tick_interval_seconds,
				context_window_tokens = excluded.context_window_tokens,
				compaction_threshold = excluded.compaction_threshold,
				compaction_summary_percent = excluded.compaction_summary_percent,
				compaction_max_characters = excluded.compaction_max_characters,
				max_tool_calls_per_tick = excluded.max_tool_calls_per_tick,
				max_successful_tool_calls_per_iteration = excluded.max_successful_tool_calls_per_iteration,
				max_generated_tokens_per_tick = excluded.max_generated_tokens_per_tick,
				max_generated_tokens_per_iteration = excluded.max_generated_tokens_per_iteration,
				next_due_at = CASE
					WHEN excluded.enabled = 0 THEN NULL
					WHEN ? THEN COALESCE(bot_runtime_index.next_due_at, excluded.next_due_at)
					WHEN ? THEN excluded.next_due_at
					WHEN bot_runtime_index.next_due_at IS NULL THEN excluded.next_due_at
					ELSE bot_runtime_index.next_due_at
				END,
				updated_at = excluded.updated_at`,
		)
		.bind(
			bot.id,
			bot.ownerUserId,
			bot.homeWorldId,
			settings.enabled ? 1 : 0,
			settings.intervalSeconds,
			contextWindowTokens,
			settings.compactionThreshold,
			settings.compactionSummaryPercent,
			settings.compactionMaxCharacters,
			settings.maxToolCallsPerTick,
			settings.maxSuccessfulToolCallsPerIteration,
			settings.maxGeneratedTokensPerTick,
			settings.maxGeneratedTokensPerIteration,
			nextDue,
			now,
			now,
			options.scheduleIfMissing ? 1 : 0,
			options.reschedule ? 1 : 0,
		)
		.run();
}

function shouldRescheduleBotRuntime(
	previous: BotTickSettings,
	next: BotTickSettings,
	patch?: BotTickSettingsInput,
): { reschedule?: boolean; scheduleIfMissing?: boolean } {
	if (!patch) {
		return {};
	}
	if (patch.enabled !== undefined && next.enabled && !previous.enabled) {
		return { scheduleIfMissing: true };
	}
	if (patch.intervalSeconds !== undefined && next.enabled && next.intervalSeconds !== previous.intervalSeconds) {
		return { reschedule: true };
	}
	return {};
}

async function disableBotRuntime(db: D1DatabaseLike, botId: string, now: string): Promise<void> {
	await db
		.prepare(
			// active_run_trigger is cleared alongside active_run_id: the two describe
			// one run, and a row left carrying the trigger of a run it no longer has
			// would hand a stale 'spotlight' to anything that later reads the column.
			`UPDATE bot_runtime_index
			 SET enabled = 0,
			     status = 'idle',
			     active_run_id = NULL,
			     active_run_trigger = NULL,
			     lease_expires_at = NULL,
			     next_due_at = NULL,
			     updated_at = ?
			 WHERE bot_id = ?`,
		)
		.bind(now, botId)
		.run();
}

export function normalizeWorldDefaults(world: WorldDocument): WorldDocument {
	const raw = world as WorldDocument & Record<string, unknown>;
	const language = languageFromStored(typeof raw.language === "string" ? raw.language : null);
	return {
		...world,
		schemaVersion,
		language,
		name: localizedTextFromStored(raw.name, language),
		description: localizedTextFromStored(raw.description, language),
		prompt: localizedTextFromStored(raw.prompt, language),
		recurringPromptEnabled: raw.recurringPromptEnabled === true,
		recurringPrompt: localizedTextFromStored(raw.recurringPrompt, language),
		initialBotNotification: localizedTextFromStored(raw.initialBotNotification, language),
		...(world.imageGeneration ? { imageGeneration: mergeImageGenerationSettings(undefined, world.imageGeneration) } : { imageGeneration: undefined }),
		...(postingSettingsHasValues(world.postingSettings) ?
			{ postingSettings: mergePostingSettings(undefined, world.postingSettings) }
		:	{ postingSettings: undefined }),
		...(threadSettingsHasValues(world.threadSettings) ?
			{ threadSettings: mergeThreadSettings(undefined, world.threadSettings) }
		:	{ threadSettings: undefined }),
	};
}

export function normalizeForumDefaults(forum: ForumDocument): ForumDocument {
	const raw = forum as ForumDocument & Record<string, unknown>;
	const language = languageFromStored(typeof raw.language === "string" ? raw.language : null);
	return {
		...forum,
		schemaVersion,
		language,
		description: localizedTextFromStored(raw.description, language),
		...(threadSettingsHasValues(forum.threadSettings) ?
			{ threadSettings: mergeThreadSettings(undefined, forum.threadSettings) }
		:	{ threadSettings: undefined }),
		// Forum documents written before #168 have no `readOnly` key. They are
		// writable, so the missing value normalizes to false. Retirement path:
		// the KV normalization sweep (`normalizeKvDocuments(env, "forum")`) is a
		// one-time bounded rewrite that persists the key on every stored forum
		// document; once it reports `done` in production, this default can be
		// deleted and the field read directly. Do not stack another forum shim on
		// top of this one before that sweep completes.
		readOnly: raw.readOnly === true,
	};
}

export function normalizeBotDefaults(bot: BotDocument): BotDocument {
	const raw = bot as BotDocument & Record<string, unknown>;
	const language = languageFromStored(typeof raw.language === "string" ? raw.language : null);
	const rawIncludeLanguageInSystemPrompt = raw.includeLanguageInSystemPrompt;
	return {
		...bot,
		schemaVersion,
		language,
		includeLanguageInSystemPrompt:
			typeof rawIncludeLanguageInSystemPrompt === "boolean" ? rawIncludeLanguageInSystemPrompt
			: rawIncludeLanguageInSystemPrompt === null ? null
			: typeof rawIncludeLanguageInSystemPrompt === "number" ? booleanFromStored(rawIncludeLanguageInSystemPrompt)
			: null,
		displayName: localizedTextFromStored(raw.displayName, language),
		shortBio: localizedTextFromStored(raw.shortBio, language),
		prompt: localizedTextFromStored(raw.prompt, language),
		timeSettings: participantTimeSettingsOf(bot),
		inferenceSettings: mergeInferenceSettings(undefined, bot.inferenceSettings),
		toolSettings: mergeToolSettings(undefined, bot.toolSettings),
		...(postingSettingsHasValues(bot.postingSettings) ?
			{ postingSettings: mergePostingSettings(undefined, bot.postingSettings) }
		:	{ postingSettings: undefined }),
		tickSettings: mergeTickSettings(undefined, bot.tickSettings),
	};
}

export function normalizeUserDefaults(user: UserDocument): UserDocument {
	const { avatarUrl: _legacyAvatarUrl, ...withoutLegacyAvatarUrl } = user as UserDocument & Record<string, unknown> & { avatarUrl?: string };
	const raw = withoutLegacyAvatarUrl as UserDocument & Record<string, unknown>;
	const language = languageFromStored(typeof raw.language === "string" ? raw.language : null);
	return {
		...withoutLegacyAvatarUrl,
		schemaVersion,
		language,
		...(uiLocaleFromStored(typeof raw.uiLocale === "string" ? raw.uiLocale : null) ?
			{ uiLocale: uiLocaleFromStored(typeof raw.uiLocale === "string" ? raw.uiLocale : null) }
		:	{}),
		displayName: localizedTextFromStored(raw.displayName, language),
		inferenceSettings: mergeInferenceSettings(undefined, raw.inferenceSettings),
	};
}

export function assertContextWindowTokens(value: number | null | undefined): void {
	if (value !== undefined && value !== null && (!Number.isInteger(value) || value < contextWindowTokensMin || value > contextWindowTokensMax)) {
		throw new RepositoryError("bad_request", `Context window must be an integer from ${contextWindowTokensMin} through ${contextWindowTokensMax}.`, 400);
	}
}

/**
 * The per-request output limit is also the share of the context window that
 * stays free for the reply, so it must leave at least half of the window for
 * the prompt. Writers enforce this on the merged settings.
 */
export function assertTickTokenBudget(settings: BotTickSettings): void {
	const effective = effectiveTickSettings(settings);
	if (effective.maxGeneratedTokensPerRequest * 2 > effective.contextWindowTokens) {
		throw new RepositoryError(
			"bad_request",
			`Max generated tokens per request must be at most half of the context window (${Math.floor(effective.contextWindowTokens / 2)} tokens).`,
			400,
		);
	}
}

export function mergeTickSettings(
	current: BotTickSettings | undefined,
	patch?: BotTickSettingsInput | BotTickSettings,
): BotTickSettings {
	const next: BotTickSettings = {
		enabled: current?.enabled ?? defaultTickSettings.enabled,
		intervalSeconds: current?.intervalSeconds ?? defaultTickSettings.intervalSeconds,
		...(current?.allowEarlyLogOff !== undefined ? { allowEarlyLogOff: current.allowEarlyLogOff } : {}),
		...(current?.contextWindowTokens !== undefined ? { contextWindowTokens: current.contextWindowTokens } : {}),
		compactionThreshold: current?.compactionThreshold ?? defaultTickSettings.compactionThreshold,
		...(current?.compactionSummaryPercent !== undefined ? { compactionSummaryPercent: current.compactionSummaryPercent } : {}),
		...(current?.compactionMaxCharacters !== undefined ? { compactionMaxCharacters: current.compactionMaxCharacters } : {}),
		...(current?.maxToolCallsPerTick !== undefined ? { maxToolCallsPerTick: current.maxToolCallsPerTick } : {}),
		...(current?.maxSuccessfulToolCallsPerIteration !== undefined ?
			{ maxSuccessfulToolCallsPerIteration: current.maxSuccessfulToolCallsPerIteration }
		:	{}),
		...(current?.maxGeneratedTokensPerTick !== undefined ? { maxGeneratedTokensPerTick: current.maxGeneratedTokensPerTick } : {}),
		...(current?.maxGeneratedTokensPerIteration !== undefined ?
			{ maxGeneratedTokensPerIteration: current.maxGeneratedTokensPerIteration }
		:	{}),
		...(current?.maxGeneratedTokensPerRequest !== undefined ?
			{ maxGeneratedTokensPerRequest: current.maxGeneratedTokensPerRequest }
		:	{}),
	};
	if (!patch) {
		return next;
	}

	if (patch.enabled !== undefined) {
		next.enabled = patch.enabled;
	}
	if (patch.intervalSeconds !== undefined) {
		next.intervalSeconds = patch.intervalSeconds;
	}
	assignOptionalTickBoolean(next, "allowEarlyLogOff", patch.allowEarlyLogOff);
	assignOptionalTickNumber(next, "contextWindowTokens", patch.contextWindowTokens);
	if (patch.compactionThreshold !== undefined) {
		next.compactionThreshold = patch.compactionThreshold;
	}
	assignOptionalTickNumber(next, "compactionSummaryPercent", patch.compactionSummaryPercent);
	assignOptionalTickNumber(next, "compactionMaxCharacters", patch.compactionMaxCharacters);
	assignOptionalTickNumber(next, "maxToolCallsPerTick", patch.maxToolCallsPerTick);
	assignOptionalTickNumber(next, "maxSuccessfulToolCallsPerIteration", patch.maxSuccessfulToolCallsPerIteration);
	assignOptionalTickNumber(next, "maxGeneratedTokensPerTick", patch.maxGeneratedTokensPerTick);
	assignOptionalTickNumber(next, "maxGeneratedTokensPerIteration", patch.maxGeneratedTokensPerIteration);
	assignOptionalTickNumber(next, "maxGeneratedTokensPerRequest", patch.maxGeneratedTokensPerRequest);
	return next;
}

export function effectiveTickSettings(settings: BotTickSettings | undefined): BotEffectiveTickSettings {
	const normalized = mergeTickSettings(undefined, settings);
	return {
		enabled: normalized.enabled,
		intervalSeconds: normalized.intervalSeconds,
		allowEarlyLogOff: normalized.allowEarlyLogOff ?? defaultTickSettings.allowEarlyLogOff,
		contextWindowTokens: normalized.contextWindowTokens ?? defaultTickSettings.contextWindowTokens,
		compactionThreshold: normalized.compactionThreshold,
		compactionSummaryPercent: normalized.compactionSummaryPercent ?? defaultTickSettings.compactionSummaryPercent,
		compactionMaxCharacters: normalized.compactionMaxCharacters ?? defaultTickSettings.compactionMaxCharacters,
		maxToolCallsPerTick: normalized.maxToolCallsPerTick ?? defaultTickSettings.maxToolCallsPerTick,
		maxSuccessfulToolCallsPerIteration:
			normalized.maxSuccessfulToolCallsPerIteration ?? defaultTickSettings.maxSuccessfulToolCallsPerIteration,
		maxGeneratedTokensPerTick: normalized.maxGeneratedTokensPerTick ?? defaultTickSettings.maxGeneratedTokensPerTick,
		maxGeneratedTokensPerIteration:
			normalized.maxGeneratedTokensPerIteration ?? defaultTickSettings.maxGeneratedTokensPerIteration,
		maxGeneratedTokensPerRequest:
			normalized.maxGeneratedTokensPerRequest ?? defaultTickSettings.maxGeneratedTokensPerRequest,
	};
}

function assignOptionalTickBoolean(
	settings: BotTickSettings,
	key: "allowEarlyLogOff",
	value: boolean | null | undefined,
): void {
	assignOptionalSetting(settings, key, value);
}

function assignOptionalTickNumber(
	settings: BotTickSettings,
	key:
		| "contextWindowTokens"
		| "compactionSummaryPercent"
		| "compactionMaxCharacters"
		| "maxToolCallsPerTick"
		| "maxSuccessfulToolCallsPerIteration"
		| "maxGeneratedTokensPerTick"
		| "maxGeneratedTokensPerIteration"
		| "maxGeneratedTokensPerRequest",
	value: number | null | undefined,
): void {
	assignOptionalSetting(settings, key, value);
}

export function mergeInferenceSettings(
	current: BotInferenceSettings | undefined,
	patch?: BotInferenceSettingsInput | BotInferenceSettings,
): BotInferenceSettings {
	const next: BotInferenceSettings = {
		...defaultInferenceSettings,
		...(current ?? {}),
		...(current?.recurringPrompt ? { recurringPrompt: normalizedLocalizedText(current.recurringPrompt) } : {}),
		...(current?.imageGeneration ? { imageGeneration: cloneImageGenerationSettings(current.imageGeneration) } : {}),
		...(current?.translation ? { translation: cloneTranslationSettings(current.translation) } : {}),
		...(current?.providerRouting ? { providerRouting: cloneJsonObject(current.providerRouting) } : {}),
	};
	delete next.openRouterApiKeySet;
	if (next.recurringPromptEnabled !== false) {
		delete next.recurringPromptEnabled;
	}
	if (!patch) {
		return next;
	}

	assignTrimmedString(next, "openRouterApiKey", patch.openRouterApiKey);
	assignTrimmedString(next, "baseUrl", patch.baseUrl);
	assignTrimmedString(next, "model", patch.model);
	assignOptionalSetting(next, "compactionMode", patch.compactionMode);
	assignOptionalSetting(next, "promptCacheMode", patch.promptCacheMode);
	assignOptionalSetting(next, "cacheFriendlyCompaction", patch.cacheFriendlyCompaction);
	assignInferenceDefaultTrueBoolean(next, "recurringPromptEnabled", patch.recurringPromptEnabled);
	assignInferencePreservedString(next, "recurringPrompt", patch.recurringPrompt);
	assignOptionalSetting(next, "supportsPrefill", patch.supportsPrefill);
	assignInferenceReasoningEffort(next, "reasoningEffort", patch.reasoningEffort);
	assignOptionalSetting(next, "toolCalls", patch.toolCalls);
	assignClonedJsonObject(next, "providerRouting", patch.providerRouting);
	if (patch.imageGeneration !== undefined) {
		const imageGeneration = mergeImageGenerationSettings(next.imageGeneration, patch.imageGeneration);
		if (imageGeneration) {
			next.imageGeneration = imageGeneration;
		} else {
			delete next.imageGeneration;
		}
	}
	if (patch.translation !== undefined) {
		const translation = mergeTranslationSettings(next.translation, patch.translation);
		if (translation) {
			next.translation = translation;
		} else {
			delete next.translation;
		}
	}
	assignOptionalSetting(next, "temperature", patch.temperature);
	assignOptionalSetting(next, "topK", patch.topK);
	assignOptionalSetting(next, "topP", patch.topP);
	assignOptionalSetting(next, "minP", patch.minP);
	assignOptionalSetting(next, "frequencyPenalty", patch.frequencyPenalty);
	assignOptionalSetting(next, "presencePenalty", patch.presencePenalty);
	assignOptionalSetting(next, "repetitionPenalty", patch.repetitionPenalty);
	if (next.recurringPromptEnabled !== false) {
		delete next.recurringPromptEnabled;
	}
	return next;
}

export function enforceInferenceModelAccess(
	settings: BotInferenceSettings,
	inherited?: BotInferenceSettings,
): BotInferenceSettings {
	const canCustomizeModel =
		hasInferenceText(settings.openRouterApiKey) ||
		hasInferenceText(settings.baseUrl) ||
		hasInferenceText(inherited?.openRouterApiKey) ||
		hasInferenceText(inherited?.baseUrl);
	if (!canCustomizeModel) {
		delete settings.model;
		if (settings.translation) {
			delete settings.translation.model;
		}
	}
	return settings;
}

function publicInferenceSettings(
	settings: BotInferenceSettings | PublicBotInferenceSettings | undefined,
	preserveApiKeySet = false,
): PublicBotInferenceSettings {
	const normalized = mergeInferenceSettings(undefined, settings);
	const { openRouterApiKey, openRouterApiKeySet: _openRouterApiKeySet, ...publicSettings } = normalized;
	return {
		...publicSettings,
		...(openRouterApiKey || (preserveApiKeySet && settings?.openRouterApiKeySet) ? { openRouterApiKeySet: true } : {}),
	};
}

export function mergeToolSettings(
	current: BotToolSettings | undefined,
	patch?: BotToolSettingsInput | BotToolSettings,
): BotToolSettings {
	const next: BotToolSettings = {
		...defaultToolSettings,
		...(current?.bickrNotes ? { bickrNotes: { ...current.bickrNotes } } : {}),
		...(current?.openRouter ? { openRouter: cloneOpenRouterToolSettings(current.openRouter) } : {}),
	};
	if (!patch) {
		return next;
	}
	if (patch.bickrNotes !== undefined) {
		next.bickrNotes = { enabled: next.bickrNotes?.enabled ?? true, ...next.bickrNotes, ...patch.bickrNotes };
	}
	if (patch.openRouter === undefined) {
		return next;
	}
	if (patch.openRouter === null) {
		delete next.openRouter;
		return next;
	}
	next.openRouter = mergeOpenRouterToolSettings(next.openRouter, patch.openRouter);
	if (!next.openRouter) {
		delete next.openRouter;
	}
	return next;
}

function publicToolSettings(settings: BotToolSettings | undefined): BotToolSettings {
	return mergeToolSettings(undefined, settings);
}

function cloneOpenRouterToolSettings(settings: OpenRouterServerToolSettings): OpenRouterServerToolSettings {
	return {
		...(settings.webSearch ?
			{
				webSearch: {
					...settings.webSearch,
					...(settings.webSearch.userLocation ?
						{ userLocation: { ...settings.webSearch.userLocation } }
					:	{}),
					...(settings.webSearch.allowedDomains ?
						{ allowedDomains: [...settings.webSearch.allowedDomains] }
					:	{}),
					...(settings.webSearch.excludedDomains ?
						{ excludedDomains: [...settings.webSearch.excludedDomains] }
					:	{}),
				},
			}
		:	{}),
		...(settings.webFetch ?
			{
				webFetch: {
					...settings.webFetch,
					...(settings.webFetch.allowedDomains ? { allowedDomains: [...settings.webFetch.allowedDomains] } : {}),
					...(settings.webFetch.blockedDomains ? { blockedDomains: [...settings.webFetch.blockedDomains] } : {}),
				},
			}
		:	{}),
	};
}

function mergeOpenRouterToolSettings(
	current: OpenRouterServerToolSettings | undefined,
	patch: OpenRouterServerToolSettingsInput | OpenRouterServerToolSettings,
): OpenRouterServerToolSettings | undefined {
	const next = current ? cloneOpenRouterToolSettings(current) : {};
	if (patch.webSearch !== undefined) {
		if (patch.webSearch === null) {
			delete next.webSearch;
		} else {
			next.webSearch = mergeOpenRouterWebSearchTool(next.webSearch, patch.webSearch);
			if (!next.webSearch) {
				delete next.webSearch;
			}
		}
	}
	if (patch.webFetch !== undefined) {
		if (patch.webFetch === null) {
			delete next.webFetch;
		} else {
			next.webFetch = mergeOpenRouterWebFetchTool(next.webFetch, patch.webFetch);
			if (!next.webFetch) {
				delete next.webFetch;
			}
		}
	}
	return Object.keys(next).length > 0 ? next : undefined;
}

function mergeOpenRouterWebSearchTool(
	current: OpenRouterWebSearchToolSettings | undefined,
	patch: OpenRouterWebSearchToolSettingsInput | OpenRouterWebSearchToolSettings,
): OpenRouterWebSearchToolSettings | undefined {
	const next: Partial<OpenRouterWebSearchToolSettings> = current ?
		{
			...current,
			...(current.userLocation ? { userLocation: { ...current.userLocation } } : {}),
			...(current.allowedDomains ? { allowedDomains: [...current.allowedDomains] } : {}),
			...(current.excludedDomains ? { excludedDomains: [...current.excludedDomains] } : {}),
		}
	:	{};
	if (patch.enabled !== undefined) {
		next.enabled = patch.enabled;
	}
	assignToolString(next, "engine", patch.engine);
	assignToolNumber(next, "maxResults", patch.maxResults);
	assignToolNumber(next, "maxTotalResults", patch.maxTotalResults);
	assignToolString(next, "searchContextSize", patch.searchContextSize);
	if (patch.userLocation !== undefined) {
		next.userLocation =
			patch.userLocation === null ? undefined : mergeOpenRouterUserLocation(next.userLocation, patch.userLocation);
	}
	assignToolStringList(next, "allowedDomains", patch.allowedDomains);
	assignToolStringList(next, "excludedDomains", patch.excludedDomains);
	if (!next.enabled && !webSearchHasParameters(next)) {
		return undefined;
	}
	next.enabled ??= false;
	return next as OpenRouterWebSearchToolSettings;
}

function mergeOpenRouterUserLocation(
	current: OpenRouterWebSearchUserLocation | undefined,
	patch: OpenRouterWebSearchUserLocationInput | OpenRouterWebSearchUserLocation,
): OpenRouterWebSearchUserLocation | undefined {
	const next: Partial<OpenRouterWebSearchUserLocation> = current ? { ...current } : { type: "approximate" };
	assignToolString(next, "city", patch.city);
	assignToolString(next, "region", patch.region);
	assignToolString(next, "country", patch.country);
	assignToolString(next, "timezone", patch.timezone);
	return next.city || next.region || next.country || next.timezone ? next as OpenRouterWebSearchUserLocation : undefined;
}

function mergeOpenRouterWebFetchTool(
	current: OpenRouterWebFetchToolSettings | undefined,
	patch: OpenRouterWebFetchToolSettingsInput | OpenRouterWebFetchToolSettings,
): OpenRouterWebFetchToolSettings | undefined {
	const next: Partial<OpenRouterWebFetchToolSettings> = current ?
		{
			...current,
			...(current.allowedDomains ? { allowedDomains: [...current.allowedDomains] } : {}),
			...(current.blockedDomains ? { blockedDomains: [...current.blockedDomains] } : {}),
		}
	:	{};
	if (patch.enabled !== undefined) {
		next.enabled = patch.enabled;
	}
	assignToolString(next, "engine", patch.engine);
	assignToolNumber(next, "maxUses", patch.maxUses);
	assignToolNumber(next, "maxContentTokens", patch.maxContentTokens);
	assignToolStringList(next, "allowedDomains", patch.allowedDomains);
	assignToolStringList(next, "blockedDomains", patch.blockedDomains);
	if (!next.enabled && !webFetchHasParameters(next)) {
		return undefined;
	}
	next.enabled ??= false;
	return next as OpenRouterWebFetchToolSettings;
}

function webSearchHasParameters(settings: Partial<OpenRouterWebSearchToolSettings>): boolean {
	return Boolean(
		settings.engine ||
			settings.maxResults !== undefined ||
			settings.maxTotalResults !== undefined ||
			settings.searchContextSize ||
			settings.userLocation ||
			settings.allowedDomains ||
			settings.excludedDomains,
	);
}

function webFetchHasParameters(settings: Partial<OpenRouterWebFetchToolSettings>): boolean {
	return Boolean(
		settings.engine ||
			settings.maxUses !== undefined ||
			settings.maxContentTokens !== undefined ||
			settings.allowedDomains ||
			settings.blockedDomains,
	);
}

function assignToolString<T extends object, K extends keyof T>(
	settings: T,
	key: K,
	value: string | null | undefined,
): void {
	assignTrimmedString(settings, key, value);
}

function assignToolNumber<T extends object, K extends keyof T>(
	settings: T,
	key: K,
	value: number | null | undefined,
): void {
	assignOptionalSetting(settings, key, value as T[K] | null | undefined);
}

function assignToolStringList<T extends object, K extends keyof T>(
	settings: T,
	key: K,
	value: string[] | null | undefined,
): void {
	if (value === undefined) {
		return;
	}
	if (value === null || value.length === 0) {
		delete settings[key];
		return;
	}
	settings[key] = [...value] as T[K];
}

function assignTrimmedString<T extends object, K extends keyof T>(
	settings: T,
	key: K,
	value: string | null | undefined,
): void {
	if (value === undefined) {
		return;
	}
	if (value === null) {
		delete settings[key];
		return;
	}
	const trimmed = value.trim();
	if (trimmed) {
		settings[key] = trimmed as T[K];
	} else {
		delete settings[key];
	}
}

function assignOptionalSetting<T extends object, K extends keyof T>(
	settings: T,
	key: K,
	value: T[K] | null | undefined,
): void {
	if (value === undefined) {
		return;
	}
	if (value === null) {
		delete settings[key];
		return;
	}
	settings[key] = value;
}

function assignInferencePreservedString(
	settings: BotInferenceSettings,
	key: "recurringPrompt",
	value: LocalizedText | string | null | undefined,
): void {
	if (value === undefined) {
		return;
	}
	if (value === null) {
		delete settings[key];
		return;
	}
	const text = normalizedLocalizedText(value);
	if (!text.text.trim()) {
		delete settings[key];
		return;
	}
	settings[key] = text;
}

function assignInferenceDefaultTrueBoolean(
	settings: BotInferenceSettings,
	key: "recurringPromptEnabled",
	value: boolean | null | undefined,
): void {
	if (value === undefined) {
		return;
	}
	if (value === false) {
		settings[key] = false;
		return;
	}
	delete settings[key];
}

function assignInferenceReasoningEffort<T extends { reasoningEffort?: BotInferenceReasoningEffort }>(
	settings: T,
	key: "reasoningEffort",
	value: BotInferenceReasoningEffort | null | undefined,
): void {
	if (value === undefined) {
		return;
	}
	if (value === null || value === "default") {
		delete settings[key];
		return;
	}
	settings[key] = value;
}

function assignClonedJsonObject<T extends object, K extends keyof T>(
	settings: T,
	key: K,
	value: JsonObject | null | undefined,
): void {
	if (value === undefined) {
		return;
	}
	if (value === null) {
		delete settings[key];
		return;
	}
	settings[key] = cloneJsonObject(value) as T[K];
}

function cloneJsonObject(value: JsonObject): JsonObject {
	return JSON.parse(JSON.stringify(value)) as JsonObject;
}

function cloneImageGenerationSettings(settings: BotImageGenerationSettings): BotImageGenerationSettings {
	return {
		...(settings.model !== undefined ? { model: settings.model } : {}),
		...(settings.prompt ? { prompt: copyLocalizedTextField(normalizedLocalizedText(settings.prompt)) } : {}),
		...(settings.providerRouting ? { providerRouting: cloneJsonObject(settings.providerRouting) } : {}),
		...(settings.aspectRatio !== undefined ? { aspectRatio: settings.aspectRatio } : {}),
		...(settings.imageSize !== undefined ? { imageSize: settings.imageSize } : {}),
		...(settings.temperature !== undefined ? { temperature: settings.temperature } : {}),
		...(settings.topK !== undefined ? { topK: settings.topK } : {}),
		...(settings.topP !== undefined ? { topP: settings.topP } : {}),
		...(settings.minP !== undefined ? { minP: settings.minP } : {}),
		...(settings.frequencyPenalty !== undefined ? { frequencyPenalty: settings.frequencyPenalty } : {}),
		...(settings.presencePenalty !== undefined ? { presencePenalty: settings.presencePenalty } : {}),
		...(settings.repetitionPenalty !== undefined ? { repetitionPenalty: settings.repetitionPenalty } : {}),
	};
}

export function mergeImageGenerationSettings(
	current: BotImageGenerationSettings | undefined,
	patch: BotImageGenerationSettingsInput | BotImageGenerationSettings | null,
): BotImageGenerationSettings | undefined {
	if (patch === null) {
		return undefined;
	}
	const next: BotImageGenerationSettings = current ? cloneImageGenerationSettings(current) : {};
	assignTrimmedString(next, "model", patch.model);
	assignLocalizedTextSetting(next, "prompt", patch.prompt);
	assignClonedJsonObject(next, "providerRouting", patch.providerRouting);
	assignTrimmedString(next, "aspectRatio", patch.aspectRatio);
	assignTrimmedString(next, "imageSize", patch.imageSize);
	assignOptionalSetting(next, "temperature", patch.temperature);
	assignOptionalSetting(next, "topK", patch.topK);
	assignOptionalSetting(next, "topP", patch.topP);
	assignOptionalSetting(next, "minP", patch.minP);
	assignOptionalSetting(next, "frequencyPenalty", patch.frequencyPenalty);
	assignOptionalSetting(next, "presencePenalty", patch.presencePenalty);
	assignOptionalSetting(next, "repetitionPenalty", patch.repetitionPenalty);
	return imageGenerationSettingsHasValues(next) ? next : undefined;
}

function imageGenerationSettingsHasValues(settings: BotImageGenerationSettings): boolean {
	return (
		hasInferenceText(settings.model) ||
		hasInferenceText(settings.prompt) ||
		settings.providerRouting !== undefined ||
		hasInferenceText(settings.aspectRatio) ||
		hasInferenceText(settings.imageSize) ||
		settings.temperature !== undefined ||
		settings.topK !== undefined ||
		settings.topP !== undefined ||
		settings.minP !== undefined ||
		settings.frequencyPenalty !== undefined ||
		settings.presencePenalty !== undefined ||
		settings.repetitionPenalty !== undefined
	);
}

function cloneTranslationSettings(settings: BotTranslationSettings): BotTranslationSettings {
	return {
		...settings,
		...(settings.prompt ? { prompt: normalizedLocalizedText(settings.prompt) } : {}),
		...(settings.providerRouting ? { providerRouting: cloneJsonObject(settings.providerRouting) } : {}),
	};
}

function mergeTranslationSettings(
	current: BotTranslationSettings | undefined,
	patch: BotTranslationSettingsInput | BotTranslationSettings | null,
): BotTranslationSettings | undefined {
	if (patch === null) {
		return undefined;
	}
	const next: BotTranslationSettings = current ? cloneTranslationSettings(current) : {};
	if (patch.enabled !== undefined) {
		next.enabled = Boolean(patch.enabled);
	}
	assignTrimmedString(next, "model", patch.model);
	assignLocalizedTextSetting(next, "prompt", patch.prompt);
	if (next.enabled === undefined && hasInferenceText(next.model)) {
		next.enabled = true;
	}
	assignInferenceReasoningEffort(next, "reasoningEffort", patch.reasoningEffort);
	assignOptionalSetting(next, "toolCalls", patch.toolCalls);
	assignClonedJsonObject(next, "providerRouting", patch.providerRouting);
	assignOptionalSetting(next, "temperature", patch.temperature);
	assignOptionalSetting(next, "topK", patch.topK);
	assignOptionalSetting(next, "topP", patch.topP);
	assignOptionalSetting(next, "minP", patch.minP);
	assignOptionalSetting(next, "frequencyPenalty", patch.frequencyPenalty);
	assignOptionalSetting(next, "presencePenalty", patch.presencePenalty);
	assignOptionalSetting(next, "repetitionPenalty", patch.repetitionPenalty);
	return translationSettingsHasValues(next) ? next : undefined;
}

function translationSettingsHasValues(settings: BotTranslationSettings): boolean {
	return (
		settings.enabled !== undefined ||
		hasInferenceText(settings.model) ||
		hasInferenceText(settings.prompt) ||
		settings.reasoningEffort !== undefined ||
		settings.toolCalls !== undefined ||
		settings.providerRouting !== undefined ||
		settings.temperature !== undefined ||
		settings.topK !== undefined ||
		settings.topP !== undefined ||
		settings.minP !== undefined ||
		settings.frequencyPenalty !== undefined ||
		settings.presencePenalty !== undefined ||
		settings.repetitionPenalty !== undefined
	);
}

function normalizedLocalizedText(value: LocalizedText | string): LocalizedText {
	return localizedTextFromStored(value);
}

function assignLocalizedTextSetting<T extends { prompt?: LocalizedText }>(
	settings: T,
	key: "prompt",
	value: LocalizedText | string | null | undefined,
): void {
	if (value === undefined) {
		return;
	}
	if (value === null) {
		delete settings[key];
		return;
	}
	const text = normalizedLocalizedText(value);
	if (text.text.trim()) {
		settings[key] = text;
	} else {
		delete settings[key];
	}
}

function hasInferenceText(value: string | LocalizedText | undefined): boolean {
	return Boolean(localizedTextString(value).trim());
}

type IdentityClaimInput = {
	kind: "provider_subject" | "user_handle" | "world_handle" | "bot_handle";
	scope: string;
	value: string;
	entityKind: "account" | "world" | "bot";
	entityId: string;
};

type LegacyIndexProjectionInput = {
	claim: IdentityClaimInput;
	ownerUserId: string;
	deleted: boolean;
	now: string;
	projection: D1PreparedStatementLike;
};

async function writeLegacyIndexProjection(db: D1DatabaseLike, input: LegacyIndexProjectionInput): Promise<boolean> {
	if (!input.deleted && await legacyProjectionIsTombstoned(db, input.claim)) {
		return false;
	}
	return applyLegacyIndexProjection(db, input, await readLegacyProjectionClaim(db, input.claim));
}

type LegacyProjectionClaim = { scope: string; value: string };

function readLegacyProjectionClaim(db: D1DatabaseLike, claim: IdentityClaimInput): Promise<LegacyProjectionClaim | null> {
	return db.prepare(
		`SELECT key_scope AS scope, key_value AS value
		 FROM entity_lifecycle_identity_claims
		 WHERE key_kind = ? AND entity_kind = ? AND entity_id = ? AND claim_state = 'active'
		 LIMIT 1`,
	).bind(claim.kind, claim.entityKind, claim.entityId)
		.first<LegacyProjectionClaim>();
}

async function applyLegacyIndexProjection(
	db: D1DatabaseLike,
	input: LegacyIndexProjectionInput,
	previous: LegacyProjectionClaim | null,
): Promise<boolean> {
	const statements: D1PreparedStatementLike[] = [];
	if (!input.deleted) {
		statements.push(activeIdentityClaimUnlessTombstonedStatement(db, {
			...input.claim,
			ownerUserId: input.ownerUserId,
			now: input.now,
		}));
	}
	statements.push(input.projection);
	if (previous && (input.deleted || previous.scope !== input.claim.scope || previous.value !== input.claim.value)) {
		statements.push(releaseIdentityClaimStatement(db, {
			...input.claim,
			scope: previous.scope,
			value: previous.value,
		}));
	}
	try {
		await db.batch(statements);
	} catch (error) {
		if (input.deleted) throw error;
		if (await legacyProjectionIsTombstoned(db, input.claim)) {
			return false;
		}
		throw await identityClaimConflict(
			db,
			input.claim,
			error,
			"The legacy index repair conflicts with a canonical entity identity.",
		);
	}
	return true;
}

async function legacyProjectionIsTombstoned(
	db: D1DatabaseLike,
	claim: IdentityClaimInput,
): Promise<boolean> {
	const query = (() => {
		switch (claim.entityKind) {
			case "account": return "SELECT user_id AS id FROM users_index WHERE user_id = ? AND deleted_at IS NOT NULL LIMIT 1";
			case "world": return "SELECT world_id AS id FROM worlds_index WHERE world_id = ? AND deleted_at IS NOT NULL LIMIT 1";
			case "bot": return "SELECT bot_id AS id FROM bots_index WHERE bot_id = ? AND deleted_at IS NOT NULL LIMIT 1";
		}
	})();
	return Boolean(await db.prepare(query).bind(claim.entityId).first<{ id: string }>());
}

function activeIdentityClaimUnlessTombstonedStatement(
	db: D1DatabaseLike,
	input: IdentityClaimInput & { ownerUserId: string; now: string },
): D1PreparedStatementLike {
	const tombstoneGuard = (() => {
		switch (input.entityKind) {
			case "account": return "SELECT 1 FROM users_index WHERE user_id = ? AND deleted_at IS NOT NULL";
			case "world": return "SELECT 1 FROM worlds_index WHERE world_id = ? AND deleted_at IS NOT NULL";
			case "bot": return "SELECT 1 FROM bots_index WHERE bot_id = ? AND deleted_at IS NOT NULL";
		}
	})();
	// The indexed guard closes the read/batch race: if deletion commits after
	// the adapter's preflight, the claim insert is skipped and the guarded
	// projection fails atomically instead of leaving an orphan active claim.
	return db.prepare(
		`INSERT INTO entity_lifecycle_identity_claims (
			key_kind, key_scope, key_value, entity_kind, entity_id,
			owner_user_id, claim_state, operation_id, created_at, updated_at
		)
		SELECT ?, ?, ?, ?, ?, ?, 'active', NULL, ?, ?
		WHERE NOT EXISTS (${tombstoneGuard})
		ON CONFLICT(key_kind, key_scope, key_value) DO UPDATE SET
			updated_at = excluded.updated_at
		WHERE entity_lifecycle_identity_claims.entity_kind = excluded.entity_kind
		  AND entity_lifecycle_identity_claims.entity_id = excluded.entity_id
		  AND entity_lifecycle_identity_claims.claim_state = 'active'`,
	).bind(
		input.kind,
		input.scope,
		input.value,
		input.entityKind,
		input.entityId,
		input.ownerUserId,
		input.now,
		input.now,
		input.entityId,
	);
}

function activeIdentityClaimStatement(
	db: D1DatabaseLike,
	input: IdentityClaimInput & { ownerUserId: string; now: string },
): D1PreparedStatementLike {
	return db.prepare(
		`INSERT INTO entity_lifecycle_identity_claims (
			key_kind, key_scope, key_value, entity_kind, entity_id,
			owner_user_id, claim_state, operation_id, created_at, updated_at
		) VALUES (?, ?, ?, ?, ?, ?, 'active', NULL, ?, ?)
		ON CONFLICT(key_kind, key_scope, key_value) DO UPDATE SET
			updated_at = excluded.updated_at
		WHERE entity_lifecycle_identity_claims.entity_kind = excluded.entity_kind
		  AND entity_lifecycle_identity_claims.entity_id = excluded.entity_id
		  AND entity_lifecycle_identity_claims.claim_state = 'active'`,
	).bind(
		input.kind,
		input.scope,
		input.value,
		input.entityKind,
		input.entityId,
		input.ownerUserId,
		input.now,
		input.now,
	);
}

function releaseIdentityClaimStatement(
	db: D1DatabaseLike,
	input: IdentityClaimInput,
): D1PreparedStatementLike {
	return db.prepare(
		`DELETE FROM entity_lifecycle_identity_claims
		 WHERE key_kind = ? AND key_scope = ? AND key_value = ?
		   AND entity_kind = ? AND entity_id = ?`,
	).bind(input.kind, input.scope, input.value, input.entityKind, input.entityId);
}

async function identityClaimConflict(
	db: D1DatabaseLike,
	input: IdentityClaimInput,
	error: unknown,
	message: string,
): Promise<unknown> {
	if (isD1UniqueConstraintError(error)) {
		return new RepositoryError("conflict", message, 409);
	}
	const claim = await db.prepare(
		`SELECT entity_kind AS entityKind, entity_id AS entityId
		 FROM entity_lifecycle_identity_claims
		 WHERE key_kind = ? AND key_scope = ? AND key_value = ?
		 LIMIT 1`,
	).bind(input.kind, input.scope, input.value).first<{ entityKind: string; entityId: string }>();
	if (claim && (claim.entityKind !== input.entityKind || claim.entityId !== input.entityId)) {
		return new RepositoryError("conflict", message, 409);
	}
	return error;
}

// Entity mutations are exposed only through explicit coordinator capabilities.
// Static import-boundary tests restrict these objects to the serialized route
// and focused lifecycle implementations. Phase 3 must add its concrete
// migration adapter path to the allowlist; there is intentionally no wildcard.
export const worldCoordinatorRepositoryMutations = Object.freeze({
	addBotGroupMembers,
	createBotGroup,
	createForum,
	createWorld,
	deleteBotGroup,
	removeBotGroupMember,
	updateBotGroup,
});

// This capability is intentionally separate from the user coordinator. The
// default Worker must commit or join the canonical provider-subject claim
// before it can know which named UserBotsCoordinator owns the operation.
export const accountBootstrapReservationRepositoryMutations = Object.freeze({
	normalizeProviderUserProfile,
	prepareProviderUserBootstrap,
	providerBootstrapClaim,
});

export const userCoordinatorRepositoryMutations = Object.freeze({
	createBot,
	deleteBot,
	deleteBotAvatar,
	linkProviderIdentity,
	materializePendingBotAvatar,
	materializeBotCreation,
	providerUserBootstrapActivationStatements,
	refreshLinkedCloneIndexes,
	refreshNormalizedProviderIdentity,
	refreshProviderIdentity,
	relinkBotClone,
	softDeleteUserProfile,
	spreadUserBotTicks,
	unlinkProviderIdentity,
	unlinkBotClone,
	updateBot,
	updateBotAvatar,
	updateUserAvatar,
	updateUserProfile,
});
