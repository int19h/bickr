import {
	avatarCropFromJson,
	localizedTextFromStored,
	type BotGroupList,
	type BotGroupListMember,
	type BotListItem,
	type BotListTick,
	type OwnedBotListItem,
	type ParticipantListCollection,
	type PublicParticipantOwner,
} from "./model";
import { botGroupMetadata, type BotGroupRow, worldByHandle } from "./repository";
import { RepositoryError } from "./repository-error";
import type { D1DatabaseLike, D1Result } from "./storage";

const participantLimit = 1000;
const groupLimit = 500;
const memberLimit = 1000;
const membershipLimit = 99000;

type ParticipantProfileRow = {
	id: string;
	handle: string;
	homeWorldHandle: string;
	displayName: string;
	displayNameLang: string | null;
	avatarUrl: string | null;
	avatarCrop: string | null;
};

type ParticipantListRow = ParticipantProfileRow & {
	homeWorldId: string;
	ownerUserId: string;
	ownerHandle: string | null;
	ownerDisplayName: string | null;
	ownerLanguage: string | null;
	shortBio: string;
	shortBioLang: string | null;
	createdAt: string;
	updatedAt: string;
	lastActiveAt: string | null;
	nextDueAt: string | null;
	enabled: number | null;
};

type OwnedParticipantListRow = ParticipantListRow & { linkedSourceBotId: string | null };

export const matchingParticipantRuntime = `LEFT JOIN bot_runtime_index AS runtime
	ON runtime.bot_id = b.bot_id AND runtime.owner_user_id = b.owner_user_id AND runtime.world_id = b.home_world_id`;

export function participantTickState(enabled: number | null): BotListTick {
	if (enabled === 1) return "enabled";
	if (enabled === 0) return "paused";
	return "unknown";
}

export function indexedParticipantOwner(
	id: string,
	handle: string | null,
	text: string | null,
	lang: string | null,
): PublicParticipantOwner | undefined {
	return handle === null ? undefined : { id, handle, displayName: localizedTextFromStored({ text: text ?? "", lang }) };
}

const participantProfileColumns = `b.bot_id AS id, b.handle, b.home_world_handle AS homeWorldHandle,
	b.display_name AS displayName, b.display_name_lang AS displayNameLang,
	b.avatar_url AS avatarUrl, b.avatar_crop AS avatarCrop`;

const participantListColumns = `${participantProfileColumns},
	b.home_world_id AS homeWorldId, b.owner_user_id AS ownerUserId,
	u.handle AS ownerHandle, u.display_name AS ownerDisplayName, COALESCE(u.display_name_lang, u.language) AS ownerLanguage,
	b.short_bio AS shortBio, b.short_bio_lang AS shortBioLang,
	b.created_at AS createdAt, b.updated_at AS updatedAt, b.last_active_at AS lastActiveAt,
	runtime.enabled, runtime.next_due_at AS nextDueAt`;

const participantListJoins = `${matchingParticipantRuntime}
	LEFT JOIN users_index AS u ON u.user_id = b.owner_user_id AND u.deleted_at IS NULL AND u.lifecycle_state = 'active'`;

function participantListItem(row: ParticipantListRow): BotListItem {
	const member = participantGroupMember(row);
	const owner = indexedParticipantOwner(row.ownerUserId, row.ownerHandle, row.ownerDisplayName, row.ownerLanguage);
	const tick = participantTickState(row.enabled);
	return {
		id: member.id,
		handle: member.handle,
		homeWorldHandle: member.homeWorldHandle,
		displayName: member.displayName,
		...(member.avatarUrl ? { avatarUrl: member.avatarUrl } : {}),
		...(member.avatarCrop ? { avatarCrop: member.avatarCrop } : {}),
		homeWorldId: row.homeWorldId,
		ownerUserId: row.ownerUserId,
		...(owner ? { owner } : {}),
		shortBio: localizedTextFromStored({ text: row.shortBio, lang: row.shortBioLang }),
		createdAt: row.createdAt,
		updatedAt: row.updatedAt,
		tick,
	};
}

function participantListActivity(row: ParticipantListRow) {
	return {
		lastActiveAt: row.lastActiveAt ?? row.createdAt,
		nextDueAt: participantTickState(row.enabled) === "unknown" ? null : row.nextDueAt,
	};
}

export async function listOwnedParticipantItems(db: D1DatabaseLike, ownerId: string): Promise<{ bots: OwnedBotListItem[] }> {
	const result = await db.prepare(
		`WITH owned AS MATERIALIZED (
			SELECT bot_id, handle, home_world_handle, display_name, display_name_lang, avatar_url, avatar_crop,
			       home_world_id, owner_user_id, short_bio, short_bio_lang, created_at, updated_at, last_active_at
			FROM bots_index
			WHERE owner_user_id = ? AND deleted_at IS NULL AND lifecycle_state = 'active'
			LIMIT ?
		 )
		 SELECT ${participantListColumns}, clone.source_bot_id AS linkedSourceBotId
		 FROM owned AS b
		 ${participantListJoins}
		 LEFT JOIN bot_clone_sources AS clone ON clone.bot_id = b.bot_id AND clone.linked = 1
		 ORDER BY b.updated_at DESC, b.handle ASC, b.bot_id ASC`,
	).bind(ownerId, participantLimit + 1).all<OwnedParticipantListRow>();
	const bots = boundedRows(result, "owner_participants", participantLimit).map((row) => ({
		...participantListItem(row),
		...participantListActivity(row),
		linkedSourceBotId: row.linkedSourceBotId,
	}));
	return { bots };
}

export async function listWorldParticipantItems(db: D1DatabaseLike, worldHandle: string): Promise<{ worldId: string; bots: BotListItem[] }> {
	const world = await worldByHandle(db, worldHandle);
	const result = await db.prepare(
		`SELECT ${participantListColumns}
		 FROM bots_index AS b
		 ${participantListJoins}
		 WHERE b.home_world_id = ? AND b.deleted_at IS NULL AND b.lifecycle_state = 'active'
		 ORDER BY b.handle ASC, b.bot_id ASC
		 LIMIT ?`,
	).bind(world.id, participantLimit + 1).all<ParticipantListRow>();
	return {
		worldId: world.id,
		bots: boundedRows(result, "world_participants", participantLimit).map((row) => ({
			...participantListItem(row),
			...(row.enabled === 1 ? participantListActivity(row) : {}),
		})),
	};
}

type MembershipResult =
	| { kind: "count"; membershipCount: number }
	| { kind: "group"; groupId: string; memberIdsJson: string };

const activeGroupMemberships = `FROM bot_groups AS g
	JOIN bot_group_members AS m ON m.group_id = g.group_id AND m.world_id = g.world_id
	JOIN bots_index AS b ON b.bot_id = m.bot_id AND b.home_world_id = m.world_id
		AND b.deleted_at IS NULL AND b.lifecycle_state = 'active'
	WHERE g.world_id = ? AND g.owner_user_id = ? AND g.deleted_at IS NULL`;

// Every complete result fits before sorting. If the bounded input is
// incomplete, the membership count alone is enough to reject the response.
const boundedGroupMemberships = `WITH memberships AS MATERIALIZED (
	SELECT m.group_id AS groupId, m.bot_id AS botId, b.handle
	${activeGroupMemberships}
	LIMIT ?
)`;

export async function listParticipantGroups(db: D1DatabaseLike, worldHandle: string, ownerId: string): Promise<BotGroupList> {
	const world = await worldByHandle(db, worldHandle);
	// D1 runs the batch in one transaction, so membership and profile rows
	// describe the same snapshot as the group metadata and all three caps.
	const [groupResult, memberResult, membershipResult] = await db.batch([
		db.prepare(
			`SELECT group_id AS id, world_id AS worldId, owner_user_id AS ownerUserId,
			        language, custom_title AS customTitle, custom_title_lang AS customTitleLang,
			        created_at AS createdAt, updated_at AS updatedAt
			 FROM bot_groups
			 WHERE world_id = ? AND owner_user_id = ? AND deleted_at IS NULL
			 ORDER BY created_at ASC, group_id ASC
			 LIMIT ?`,
		).bind(world.id, ownerId, groupLimit + 1),
		db.prepare(
			`${boundedGroupMemberships}, members AS (
				SELECT DISTINCT botId AS id FROM memberships
				LIMIT ?
			 )
			 SELECT ${participantProfileColumns}
			 FROM members JOIN bots_index AS b ON b.bot_id = members.id
			 ORDER BY b.handle ASC, b.bot_id ASC`,
		).bind(world.id, ownerId, membershipLimit + 1, memberLimit + 1),
		// D1 sends one ordered array per group instead of 99,000 row objects.
		// A group larger than the member cap cannot fit in any successful reply.
		db.prepare(
			`${boundedGroupMemberships}, fitting_groups AS MATERIALIZED (
				SELECT groupId FROM memberships GROUP BY groupId HAVING count(*) <= ? LIMIT ?
			 )
			 SELECT 'count' AS kind, count(*) AS membershipCount, NULL AS groupId, NULL AS memberIdsJson FROM memberships
			 UNION ALL
			 SELECT 'group', NULL, m.groupId, json_group_array(m.botId ORDER BY lower(m.handle), m.handle, m.botId)
			 FROM memberships AS m JOIN fitting_groups AS g ON g.groupId = m.groupId
			 GROUP BY m.groupId`,
		).bind(world.id, ownerId, membershipLimit + 1, memberLimit, groupLimit + 1),
	]);
	const groupRows = boundedRows(groupResult as D1Result<BotGroupRow>, "groups", groupLimit);
	const memberRows = boundedRows(memberResult as D1Result<ParticipantProfileRow>, "group_members", memberLimit);
	const memberships = (membershipResult as D1Result<MembershipResult>).results ?? [];
	const memberIdsByGroup = new Map<string, string[]>();
	for (const row of memberships) {
		if (row.kind === "count" && row.membershipCount > membershipLimit) {
			throw new RepositoryError("list_overflow", "The list exceeds its limit.", 409, {
				listOverflow: { collection: "group_memberships", cap: membershipLimit },
			});
		}
		if (row.kind === "group") memberIdsByGroup.set(row.groupId, JSON.parse(row.memberIdsJson) as string[]);
	}
	const members = memberRows.map(participantGroupMember);
	const membersById = new Map(members.map((member) => [member.id, member]));
	const groups = groupRows.map((row) => {
		const groupMembers = (memberIdsByGroup.get(row.id) ?? []).map((id) => membersById.get(id)!);
		return { ...botGroupMetadata(row, groupMembers), memberIds: groupMembers.map(({ id }) => id) };
	});
	return { worldId: world.id, groups, members };
}

function participantGroupMember(row: ParticipantProfileRow): BotGroupListMember {
	const avatarCrop = avatarCropFromJson(row.avatarCrop);
	return {
		id: row.id,
		handle: row.handle,
		homeWorldHandle: row.homeWorldHandle,
		displayName: localizedTextFromStored({ text: row.displayName, lang: row.displayNameLang }),
		...(row.avatarUrl ? { avatarUrl: row.avatarUrl } : {}),
		...(avatarCrop ? { avatarCrop } : {}),
	};
}

function boundedRows<T>(result: D1Result<T>, collection: ParticipantListCollection, cap: number): T[] {
	const rows = result.results ?? [];
	if (rows.length > cap) {
		throw new RepositoryError("list_overflow", "The list exceeds its limit.", 409, { listOverflow: { collection, cap } });
	}
	return rows;
}
