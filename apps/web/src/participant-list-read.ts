import type { BotGroupList, BotGroupListMember, BotListItem, BotListTick, ParticipantListCollection } from "@bickr/shared/model";
import type { ApiFailure } from "./api";
import { createRequestIdentity } from "./use-request-identity";

export type ParticipantListRead =
	| { kind: "pending"; recovering?: boolean }
	| { kind: "current" | "stale" | "denied" }
	| { kind: "failed"; message: string }
	| { kind: "over-limit"; collection: ParticipantListCollection; cap: number };

export function ownerListDenied(read: ParticipantListRead): boolean {
	return read.kind === "denied" || (read.kind === "pending" && read.recovering === true);
}

export function participantListFailure(result: ApiFailure): ParticipantListRead {
	const overflow = result.details?.listOverflow;
	if (result.error === "list_overflow" && overflow) {
		console.warn("Participant list overflow", overflow);
		return { kind: "over-limit", ...overflow };
	}
	if (result.status === 401 || result.status === 403 || result.error === "unauthorized" || result.error === "forbidden") {
		return { kind: "denied" };
	}
	return { kind: "failed", message: result.message };
}

export function worldListRequests() {
	const requests = new Map<string, ReturnType<typeof createRequestIdentity>>();
	return {
		begin(world: string) {
			const identity = requests.get(world) ?? createRequestIdentity();
			requests.set(world, identity);
			return identity.begin();
		},
		invalidate(world: string) {
			requests.get(world)?.invalidate();
		},
		clear() {
			for (const identity of requests.values()) identity.invalidate();
			requests.clear();
		},
	};
}


export type ParticipantGroup = Omit<BotGroupList["groups"][number], "memberIds"> & { bots: BotGroupListMember[] };

export function groupListRows(list: BotGroupList): ParticipantGroup[] | null {
	if (!Array.isArray(list.groups) || !Array.isArray(list.members)) return null;
	const members = new Map(list.members.map((member) => [member.id, member]));
	const groups: ParticipantGroup[] = [];
	for (const { memberIds, ...group } of list.groups) {
		if (group.worldId !== list.worldId || !Array.isArray(memberIds)) return null;
		const bots: BotGroupListMember[] = [];
		for (const id of memberIds) {
			const member = members.get(id);
			if (!member) return null;
			bots.push(member);
		}
		groups.push({ ...group, bots });
	}
	return groups;
}

export function participantTicks(ids: readonly string[], rows: readonly BotListItem[]): Record<string, BotListTick | null> {
	const tickById = new Map(rows.map((row) => [row.id, row.tick]));
	return Object.fromEntries(ids.map((id) => [id, tickById.get(id) ?? null]));
}

export function participantTicksChanged(before: Record<string, BotListTick | null>, after: Record<string, BotListTick | null>): boolean {
	return Object.keys(before).some((id) => before[id] !== after[id]);
}
