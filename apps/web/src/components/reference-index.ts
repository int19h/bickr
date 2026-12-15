import type { ForumSummary } from "@bickr/shared/model";
import type { ReferenceBot, ReferenceData, ReferenceHuman, WorldView } from "./content";

const indices = new WeakMap<ReferenceData, ReferenceIndex>();
type ReferenceIndex = {
	worlds: Map<string, WorldView>;
	forums: Map<string, Map<string, ForumSummary>>;
	bots: Map<string, ReferenceBot>;
	botsByHandle: Map<string, ReferenceBot>;
	worldBots: Map<string, Map<string, ReferenceBot>>;
	humans: Map<string, ReferenceHuman>;
	ownedWorlds: Map<string, string[]>;
};

function byHandle<T extends { handle: string }>(items: readonly T[]): Map<string, T> {
	const index = new Map<string, T>();
	for (const item of items) if (!index.has(item.handle)) index.set(item.handle, item);
	return index;
}

/** ReferenceData is an immutable render snapshot. Build each index once per snapshot. */
export function referenceIndex(data: ReferenceData): ReferenceIndex {
	const cached = indices.get(data);
	if (cached) return cached;
	const bots = new Map<string, ReferenceBot>();
	for (const bot of data.bots) bots.set(bot.id, bot);
	for (const list of Object.values(data.botsByWorld)) for (const bot of list) bots.set(bot.id, bot);
	const ownedWorlds = new Map<string, string[]>();
	for (const world of data.worlds) {
		const handles = ownedWorlds.get(world.createdByUserId) ?? [];
		handles.push(`w/${world.handle}`);
		ownedWorlds.set(world.createdByUserId, handles);
	}
	const index: ReferenceIndex = {
		worlds: byHandle(data.worlds), humans: byHandle(data.humans), bots,
		botsByHandle: byHandle([...bots.values()]),
		forums: new Map(Object.entries(data.forumsByWorld).map(([world, list]) => [world, byHandle(list)])),
		worldBots: new Map(Object.entries(data.botsByWorld).map(([world, list]) => [world, byHandle(list)])),
		ownedWorlds,
	};
	indices.set(data, index);
	return index;
}

export function referenceBot(data: ReferenceData, name: string, explicitWorld?: string): ReferenceBot | undefined {
	const index = referenceIndex(data);
	const world = explicitWorld ?? data.activeWorldHandle;
	return (world ? index.worldBots.get(world)?.get(name) : undefined)
		?? (explicitWorld ? undefined : index.botsByHandle.get(name));
}
