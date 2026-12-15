import * as projections from "./document-projections";
import type { IndexedEntityType } from "./index-versions";
import type { BotDocument, ForumDocument, ThreadDocument, UserDocument, WorldDocument } from "./model";
import {
	normalizeBotDefaults,
	normalizeForumDefaults,
	normalizeUserDefaults,
	normalizeWorldDefaults,
} from "./repository";
import { normalizeThreadDefaults } from "./social";

export {
	projectAvatarCrop,
	projectAvatarImage,
	projectBotGroupSummary,
	projectBotSummary,
	projectCommentDocument,
	projectForumSummary,
	projectLocalizedText,
	projectPublicBotSummary,
	projectWorldSummary,
} from "./document-projections";

export type ProjectedIndexedDocument =
	| BotDocument
	| ForumDocument
	| ThreadDocument
	| UserDocument
	| WorldDocument;

// Keep repository and social defaults at the service boundary. The repository
// also uses these projections and must be able to import them without this module.
export function projectThreadDocument(value: unknown): ThreadDocument | null {
	return projections.projectThreadDocument(value, normalizeThreadDefaults);
}

export function projectForumDocument(value: unknown): ForumDocument | null {
	return projections.projectForumDocument(value, normalizeForumDefaults);
}

export function projectWorldDocument(value: unknown): WorldDocument | null {
	return projections.projectWorldDocument(value, normalizeWorldDefaults);
}

export function projectUserDocument(value: unknown): UserDocument | null {
	return projections.projectUserDocument(value, normalizeUserDefaults);
}

export function projectBotDocument(value: unknown): BotDocument | null {
	return projections.projectBotDocument(value, normalizeBotDefaults);
}

export function projectIndexedDocument(
	value: unknown,
	expectedType: IndexedEntityType,
	expectedId: string,
): ProjectedIndexedDocument | null {
	let projected: ProjectedIndexedDocument | null;
	switch (expectedType) {
		case "thread":
			projected = projectThreadDocument(value);
			break;
		case "forum":
			projected = projectForumDocument(value);
			break;
		case "world":
			projected = projectWorldDocument(value);
			break;
		case "user":
			projected = projectUserDocument(value);
			break;
		case "bot":
			projected = projectBotDocument(value);
			break;
	}
	if (!projected || projected.id !== expectedId) {
		return null;
	}
	return projected;
}
