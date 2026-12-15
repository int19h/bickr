import { copyPublicAvatarCrop, copyPublicLocalizedText, type PublicParticipantDetail } from "./model";
import { indexedParticipantOwner, matchingParticipantRuntime, participantTickState } from "./participant-lists";
import { activeParticipantDetailDocument } from "./repository";
import { RepositoryError } from "./repository-error";
import type { D1DatabaseLike, KVNamespaceLike } from "./storage";

type PublicParticipantRouteRow = {
	id: string;
	homeWorldId: string;
	homeWorldHandle: string;
	ownerUserId: string;
	ownerHandle: string | null;
	ownerDisplayName: string | null;
	ownerLanguage: string | null;
	enabled: number | null;
	intervalSeconds: number | null;
	sourceHandle: string | null;
	sourceWorldHandle: string | null;
	activeSourceHandle: string | null;
	activeSourceWorldHandle: string | null;
};

export async function publicParticipantDetail(
	kv: KVNamespaceLike,
	db: D1DatabaseLike,
	worldHandle: string,
	handle: string,
): Promise<PublicParticipantDetail> {
	const row = await db.prepare(
		`SELECT b.bot_id AS id, w.world_id AS homeWorldId, w.handle AS homeWorldHandle,
		        b.owner_user_id AS ownerUserId, u.handle AS ownerHandle, u.display_name AS ownerDisplayName,
		        COALESCE(u.display_name_lang, u.language) AS ownerLanguage, runtime.enabled, runtime.tick_interval_seconds AS intervalSeconds,
		        clone.source_handle AS sourceHandle, clone.source_world_handle AS sourceWorldHandle,
		        source.handle AS activeSourceHandle, source_world.handle AS activeSourceWorldHandle
		 FROM worlds_index AS w
		 JOIN bots_index AS b ON b.home_world_id = w.world_id AND b.deleted_at IS NULL AND b.lifecycle_state = 'active'
		 ${matchingParticipantRuntime}
		 LEFT JOIN users_index AS u ON u.user_id = b.owner_user_id AND u.deleted_at IS NULL AND u.lifecycle_state = 'active'
		 LEFT JOIN bot_clone_sources AS clone ON clone.bot_id = b.bot_id
		 LEFT JOIN bots_index AS source ON source.bot_id = clone.source_bot_id AND source.owner_user_id = b.owner_user_id
		     AND source.deleted_at IS NULL AND source.lifecycle_state = 'active'
		 LEFT JOIN worlds_index AS source_world ON source_world.world_id = source.home_world_id
		     AND source_world.deleted_at IS NULL AND source_world.lifecycle_state = 'active'
		 WHERE w.handle = ? AND w.deleted_at IS NULL AND w.lifecycle_state = 'active' AND b.handle = ?`,
	).bind(worldHandle, handle).first<PublicParticipantRouteRow>();
	if (!row) throw new RepositoryError("not_found", "Bot not found.", 404);

	const bot = await activeParticipantDetailDocument(kv, db, row);
	const owner = indexedParticipantOwner(row.ownerUserId, row.ownerHandle, row.ownerDisplayName, row.ownerLanguage);
	const tick = participantTickState(row.enabled);
	const cloneSource = row.activeSourceHandle && row.activeSourceWorldHandle && bot.cloneSource?.sourceBot
		? { handle: row.activeSourceHandle, worldHandle: row.activeSourceWorldHandle, available: true }
		: row.sourceHandle && row.sourceWorldHandle
			? { handle: row.sourceHandle, worldHandle: row.sourceWorldHandle, available: false }
			: undefined;
	return {
		id: row.id,
		handle,
		homeWorldId: row.homeWorldId,
		homeWorldHandle: row.homeWorldHandle,
		ownerUserId: row.ownerUserId,
		...(owner ? { owner } : {}),
		displayName: copyPublicLocalizedText(bot.displayName),
		shortBio: copyPublicLocalizedText(bot.shortBio),
		...(bot.avatar?.url ? { avatarUrl: bot.avatar.url } : {}),
		...(bot.avatar?.crop ? { avatarCrop: copyPublicAvatarCrop(bot.avatar.crop) } : {}),
		...(cloneSource ? { cloneSource } : {}),
		...(bot.importSource?.originalHandle ? { importSource: { originalHandle: bot.importSource.originalHandle } } : {}),
		tick,
		tickIntervalSeconds: row.intervalSeconds,
		createdAt: bot.createdAt,
		updatedAt: bot.updatedAt,
	};
}
