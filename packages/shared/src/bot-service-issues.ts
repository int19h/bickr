import { instructionIssue, issueMessageDefinitions, parseInstructionIssue, type InstructionIssue } from './instruction-issues.ts';
export const botServiceIssueManifest = {
	"issue.service.threadMissing": {
		"parameters": {},
		"outcome": "refused"
	},
	"issue.service.threadOutsideForum": {
		"parameters": {},
		"outcome": "refused"
	},
	"issue.service.commentMissing": {
		"parameters": {},
		"outcome": "refused"
	},
	"issue.service.parentCommentMissing": {
		"parameters": {},
		"outcome": "refused"
	},
	"issue.service.forumMissing": {
		"parameters": {},
		"outcome": "refused"
	},
	"issue.service.forumUnavailable": {
		"parameters": {},
		"outcome": "refused"
	},
	"issue.service.forumGone": {
		"parameters": {},
		"outcome": "refused"
	},
	"issue.service.forumDeleted": {
		"parameters": {},
		"outcome": "refused"
	},
	"issue.service.forumReadOnly": {
		"parameters": {},
		"outcome": "refused"
	},
	"issue.service.participantMissing": {
		"parameters": {},
		"outcome": "refused"
	},
	"issue.service.outsideWorld": {
		"parameters": {},
		"outcome": "refused"
	},
	"issue.service.followSelf": {
		"parameters": {},
		"outcome": "refused"
	},
	"issue.service.threadUnreadable": {
		"parameters": {},
		"outcome": "refused"
	},
	"issue.service.threadRootMissing": {
		"parameters": {},
		"outcome": "refused"
	},
	"issue.service.requestDataUnavailable": {
		"parameters": {},
		"outcome": "refused"
	},
	"issue.service.duplicateTitle": {
		"parameters": {
			"title": "opaque",
			"forumRef": "ref",
			"threadRef": "ref"
		},
		"outcome": "refused"
	},
	"issue.service.threadLocked": {
		"parameters": {
			"count": "count"
		},
		"plural": "count",
		"outcome": "refused"
	},
	"issue.service.textRequired": {
		"parameters": {
			"field": "argumentPath"
		},
		"outcome": "refused"
	},
	"issue.service.textTooLong": {
		"parameters": {
			"field": "argumentPath",
			"count": "count"
		},
		"plural": "count",
		"outcome": "refused"
	},
	"issue.service.authoredTextObject": {
		"parameters": {
			"field": "argumentPath"
		},
		"outcome": "refused"
	},
	"issue.service.languageRequired": {
		"parameters": {
			"field": "argumentPath"
		},
		"outcome": "refused"
	},
	"issue.service.languageInvalid": {
		"parameters": {
			"field": "argumentPath"
		},
		"outcome": "refused"
	},
	"issue.service.requestObject": {
		"parameters": {},
		"outcome": "refused"
	},
	"issue.service.requestJson": {
		"parameters": {},
		"outcome": "refused"
	},
	"issue.service.requestContentType": {
		"parameters": {},
		"outcome": "refused"
	},
	"issue.service.voteTarget": {
		"parameters": {},
		"outcome": "refused"
	},
	"issue.service.voteValue": {
		"parameters": {},
		"outcome": "refused"
	},
	"issue.service.maintenanceEnabled": {
		"parameters": {},
		"outcome": "refused"
	},
	"issue.service.maintenanceUnavailable": {
		"parameters": {},
		"outcome": "refused"
	},
	"issue.service.mutationResultDeleted": {
		"parameters": {},
		"outcome": "committed"
	},
	"issue.service.runtimeStorageCleared": {
		"parameters": {},
		"outcome": "refused"
	},
	"issue.service.mutationReceiptUnavailable": {
		"parameters": {},
		"outcome": "committed"
	},
	"issue.service.routeMissing": {
		"parameters": {},
		"outcome": "refused"
	},
	"issue.service.mutationRecoveryPending": {
		"parameters": {},
		"outcome": "refused"
	},
	"issue.service.mutationKeyReused": {
		"parameters": {},
		"outcome": "refused"
	},
	"issue.service.mutationResultDeletedInThread": {
		"parameters": {
			"threadRef": "ref"
		},
		"outcome": "committed"
	},
	"issue.service.mutationResultDeletedComment": {
		"parameters": {
			"threadRef": "ref",
			"commentRef": "ref"
		},
		"outcome": "committed"
	},
	"issue.service.mutationReceiptUnavailableInThread": {
		"parameters": {
			"threadRef": "ref"
		},
		"outcome": "committed"
	}
} as const;
export type BotServiceIssue = InstructionIssue<typeof botServiceIssueManifest>;
export type BotServiceIssueOutcome = 'refused' | 'committed' | 'not_started';
export type BotServiceIssueForOutcome<Outcome extends BotServiceIssueOutcome> = { [Key in keyof typeof botServiceIssueManifest]: (typeof botServiceIssueManifest)[Key]['outcome'] extends Outcome ? Extract<BotServiceIssue, { key: Key }> : never }[keyof typeof botServiceIssueManifest];
export function botServiceIssueOutcome(issue: BotServiceIssue): BotServiceIssueOutcome { return botServiceIssueManifest[issue.key].outcome; }
export function isCommittedBotServiceIssue(issue: BotServiceIssue): issue is BotServiceIssueForOutcome<'committed'> { return botServiceIssueManifest[issue.key].outcome === 'committed'; }
export const botServiceIssueMessageDefinitions = issueMessageDefinitions(botServiceIssueManifest);
export function botServiceIssue<Key extends keyof typeof botServiceIssueManifest>(key: Key, parameters: Parameters<typeof instructionIssue<typeof botServiceIssueManifest, Key>>[2]) { return instructionIssue(botServiceIssueManifest,key,parameters); }

/**
 * Project and validate a single raw `BotServiceIssue` candidate, copying only
 * the manifest's declared parameter keys into a fresh object before validating.
 * Extra private fields on the issue or its parameters are dropped without
 * losing a valid issue, while unknown keys and invalid parameter values are
 * rejected.
 */
export function projectPublicBotServiceIssue(candidate: unknown): BotServiceIssue | null {
	if (!candidate || typeof candidate !== 'object' || Array.isArray(candidate)) {
		return null;
	}
	const candidateRecord = candidate as Record<string, unknown>;
	if (typeof candidateRecord.key !== 'string' || !Object.hasOwn(botServiceIssueManifest, candidateRecord.key)) {
		return null;
	}
	const rawParams = candidateRecord.parameters;
	if (!rawParams || typeof rawParams !== 'object' || Array.isArray(rawParams)) {
		return null;
	}
	const definition = botServiceIssueManifest[candidateRecord.key as keyof typeof botServiceIssueManifest];
	const expectedKeys = Object.keys(definition.parameters);
	const rawParamsRecord = rawParams as Record<string, unknown>;
	const projectedParams: Record<string, unknown> = {};
	for (const name of expectedKeys) {
		if (Object.hasOwn(rawParamsRecord, name)) {
			projectedParams[name] = rawParamsRecord[name];
		}
	}
	return parseInstructionIssue(botServiceIssueManifest, {
		key: candidateRecord.key,
		parameters: projectedParams,
	});
}

/**
 * Extract and validate a declared public `BotServiceIssue` from a repository
 * error, service error payload, or raw issue candidate. Copies only the
 * manifest's declared parameter keys into a fresh object before validating, so
 * extra private fields on the issue or its parameters are dropped without
 * losing a valid issue, while unknown keys and invalid parameter values are
 * rejected.
 */
export function extractPublicBotServiceIssue(raw: unknown): BotServiceIssue | null {
	if (!raw || typeof raw !== 'object' || Array.isArray(raw)) {
		return null;
	}
	const record = raw as Record<string, unknown>;
	const details = record.details && typeof record.details === 'object' && !Array.isArray(record.details)
		? record.details as Record<string, unknown>
		: null;
	const candidate = details?.botIssue ?? record.botIssue ?? record.issue ?? (typeof record.key === 'string' ? record : null);
	return projectPublicBotServiceIssue(candidate);
}
