import { isOwnerEdit, parseOwnerEdit, worldEditFields, type OwnerEdit } from "./owner-edit";
import type {
	AddBotGroupMembersInput,
	AvatarCrop,
	AvatarImage,
	AvatarImageSource,
	BotGroupSummary,
	CreateBotGroupInput,
	UpdateBotGroupInput,
	UpdateWorldInput,
	WorldSummary,
} from "./model";
import { projectBotGroupSummary, projectWorldSummary } from "./internal-documents";
import {
	InputError,
	normalizeHandle,
	parseAddBotGroupMembersInput,
	parseCreateBotGroupInput,
	parseUpdateBotGroupInput,
	parseUpdateWorldInput,
} from "./validation";

export type OwnerWorldMutation =
	| { kind: "world_update"; worldHandle: string; input: UpdateWorldInput | OwnerEdit }
	| { kind: "avatar_update"; worldHandle: string; avatar?: AvatarImage }
	| (OwnerGroupMutation & { shortReply?: true });

type OwnerGroupMutation =
	| { kind: "bot_group_create"; worldHandle: string; input: CreateBotGroupInput }
	| { kind: "bot_group_update"; worldHandle: string; groupId: string; input: UpdateBotGroupInput }
	| { kind: "bot_group_delete"; worldHandle: string; groupId: string }
	| { kind: "bot_group_members_add"; worldHandle: string; groupId: string; input: AddBotGroupMembersInput }
	| { kind: "bot_group_member_remove"; worldHandle: string; groupId: string; botId: string };

export type BotGroupWriteReply =
	| { kind: "group_summary"; group: BotGroupSummary }
	| { kind: "group_id"; groupId: string };

export type BotGroupMutationOperation = "bot_group_created" | "bot_group_updated" | "bot_group_deleted";

export type OwnerWorldMutationResult =
	| { kind: "world_updated"; world: WorldSummary }
	| { kind: BotGroupMutationOperation; group: BotGroupSummary }
	| { kind: "bot_group_short"; operation: BotGroupMutationOperation; worldId: string; groupId: string };

export function shortGroupReplyFromUrl(url: URL): { shortReply?: true } {
	return url.searchParams.get("reply") === "short" ? { shortReply: true } : {};
}

export function parseOwnerWorldMutation(value: unknown): OwnerWorldMutation {
	const record = requiredRecord(value, "Owner world mutation");
	const worldHandle = normalizeHandle(requiredString(record.worldHandle, "World handle"));
	switch (record.kind) {
		case "world_update":
			return {
				kind: record.kind, worldHandle,
				input: isOwnerEdit(record.input) ? parseOwnerEdit(record.input, worldEditFields) : parseUpdateWorldInput(record.input),
			};
		case "avatar_update":
			return {
				kind: record.kind,
				worldHandle,
				...(record.avatar === undefined ? {} : { avatar: parseAvatarImage(record.avatar) }),
			};
		case "bot_group_create":
			return { kind: record.kind, worldHandle, input: parseCreateBotGroupInput(record.input), ...parseShortGroupReply(record) };
		case "bot_group_update":
			return {
				kind: record.kind,
				worldHandle,
				groupId: requiredString(record.groupId, "Group id"),
				input: parseUpdateBotGroupInput(record.input),
				...parseShortGroupReply(record),
			};
		case "bot_group_delete":
			return { kind: record.kind, worldHandle, groupId: requiredString(record.groupId, "Group id"), ...parseShortGroupReply(record) };
		case "bot_group_members_add":
			return {
				kind: record.kind,
				worldHandle,
				groupId: requiredString(record.groupId, "Group id"),
				input: parseAddBotGroupMembersInput(record.input),
				...parseShortGroupReply(record),
			};
		case "bot_group_member_remove":
			return {
				kind: record.kind,
				worldHandle,
				groupId: requiredString(record.groupId, "Group id"),
				botId: requiredString(record.botId, "Bot id"),
				...parseShortGroupReply(record),
			};
		default:
			throw new InputError("Owner world mutation kind is invalid.");
	}
}

function parseShortGroupReply(record: Record<string, unknown>): { shortReply?: true } {
	if (record.shortReply === undefined) return {};
	if (record.shortReply === true) return { shortReply: true };
	throw new InputError("shortReply must be true.");
}

export function parseOwnerWorldMutationResult(value: unknown): OwnerWorldMutationResult {
	const record = requiredRecord(value, "Owner world mutation result");
	switch (record.kind) {
		case "world_updated": {
			const world = projectWorldSummary(record.world);
			if (!world) {
				throw new InputError("Updated world is invalid.");
			}
			return { kind: record.kind, world };
		}
		case "bot_group_created":
		case "bot_group_updated":
		case "bot_group_deleted": {
			const group = projectBotGroupSummary(record.group);
			if (!group) {
				throw new InputError("Bot group is invalid.");
			}
			return { kind: record.kind, group };
		}
		case "bot_group_short": {
			const operation = record.operation;
			if (operation !== "bot_group_created" && operation !== "bot_group_updated" && operation !== "bot_group_deleted") {
				throw new InputError("Short bot group operation is invalid.");
			}
			return {
				kind: record.kind,
				operation,
				worldId: requiredString(record.worldId, "World id"),
				groupId: requiredString(record.groupId, "Group id"),
			};
		}
		default:
			throw new InputError("Owner world mutation result kind is invalid.");
	}
}

function parseAvatarImage(value: unknown): AvatarImage {
	const record = requiredRecord(value, "Avatar");
	return {
		key: requiredString(record.key, "Avatar key"),
		url: requiredString(record.url, "Avatar URL"),
		contentType: requiredString(record.contentType, "Avatar content type"),
		...(record.byteLength === undefined ? {} : { byteLength: nonnegativeNumber(record.byteLength, "Avatar byte length") }),
		...(record.width === undefined ? {} : { width: positiveNumber(record.width, "Avatar width") }),
		...(record.height === undefined ? {} : { height: positiveNumber(record.height, "Avatar height") }),
		...(record.crop === undefined ? {} : { crop: parseAvatarCrop(record.crop) }),
		...(record.source === undefined ? {} : { source: parseAvatarSource(record.source) }),
		updatedAt: requiredString(record.updatedAt, "Avatar update time"),
	};
}

function parseAvatarCrop(value: unknown): AvatarCrop {
	const record = requiredRecord(value, "Avatar crop");
	return {
		x: nonnegativeNumber(record.x, "Avatar crop x"),
		y: nonnegativeNumber(record.y, "Avatar crop y"),
		size: positiveNumber(record.size, "Avatar crop size"),
		imageWidth: positiveNumber(record.imageWidth, "Avatar crop image width"),
		imageHeight: positiveNumber(record.imageHeight, "Avatar crop image height"),
	};
}

function parseAvatarSource(value: unknown): AvatarImageSource {
	const record = requiredRecord(value, "Avatar source");
	switch (record.type) {
		case "upload":
			return {
				type: record.type,
				uploadedAt: requiredString(record.uploadedAt, "Avatar upload time"),
				...(record.originalFilename === undefined ? {} : { originalFilename: requiredString(record.originalFilename, "Avatar filename") }),
			};
		case "remote_url":
			return {
				type: record.type,
				sourceUrl: requiredString(record.sourceUrl, "Avatar source URL"),
				importedAt: requiredString(record.importedAt, "Avatar import time"),
			};
		case "chirper":
			return {
				type: record.type,
				sourceUrl: requiredString(record.sourceUrl, "Avatar source URL"),
				originalHandle: requiredString(record.originalHandle, "Avatar source handle"),
				importedAt: requiredString(record.importedAt, "Avatar import time"),
			};
		case "generated":
			return {
				type: record.type,
				model: requiredString(record.model, "Avatar model"),
				generatedAt: requiredString(record.generatedAt, "Avatar generation time"),
				...(record.cost === undefined ? {} : { cost: nonnegativeNumber(record.cost, "Avatar cost") }),
				...(record.prompt === undefined ? {} : { prompt: requiredString(record.prompt, "Avatar prompt", true) }),
			};
		default:
			throw new InputError("Avatar source type is invalid.");
	}
}

function requiredRecord(value: unknown, label: string): Record<string, unknown> {
	if (!value || typeof value !== "object" || Array.isArray(value)) {
		throw new InputError(`${label} must be an object.`);
	}
	return value as Record<string, unknown>;
}

function requiredString(value: unknown, label: string, allowEmpty = false): string {
	if (typeof value !== "string" || (!allowEmpty && !value.trim())) {
		throw new InputError(`${label} is required.`);
	}
	return value;
}

function nonnegativeNumber(value: unknown, label: string): number {
	if (typeof value !== "number" || !Number.isFinite(value) || value < 0) {
		throw new InputError(`${label} must be a nonnegative number.`);
	}
	return value;
}

function positiveNumber(value: unknown, label: string): number {
	const number = nonnegativeNumber(value, label);
	if (number === 0) {
		throw new InputError(`${label} must be positive.`);
	}
	return number;
}
