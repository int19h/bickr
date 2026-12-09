import type { SeenContentItem } from "./social";

/**
 * The private protocol between the Spotlight sender (Pages) and the
 * participant runtime. None of these shapes reach an owner client: the sender
 * turns them into a public `SpotlightDeliveryResult`.
 *
 * Each decoder reads the fields it needs and nothing else. An unknown or
 * malformed value decodes to `null`, and the sender treats `null` as an
 * answer it cannot use, never as absence.
 */

/** The receiver's delivery state of one Spotlight for one participant. */
export type SpotlightReceiptReply =
	| { kind: "absent" }
	/** The snapshot is stored, and no tick was accepted for it. */
	| { kind: "injected"; injectionId: string; seenKeys: SeenContentItem[] }
	/** A visit is owed, up to the history transaction that reads the snapshot. */
	| { kind: "queued"; injectionId: string }
	| { kind: "read"; injectionId: string };

export type SpotlightKnownReceiptReply = Exclude<SpotlightReceiptReply, { kind: "absent" }>;

/** What `/inject` did with a Spotlight injection. */
export type SpotlightInjectionReply =
	| { kind: "created"; injectionId: string }
	| { kind: "existing"; receipt: SpotlightKnownReceiptReply };

/**
 * A Spotlight detail on a tick reply. The outer `status` stays one that older
 * senders understand: `completed` for `already_read`, and `queued` for
 * `queued_after_busy` and `queued_while_paused`.
 */
export type SpotlightTickDetail =
	| { kind: "already_read" }
	/** D1 refused the start, and the receiver holds the queue entry for the next attempt. */
	| { kind: "queued_after_busy" }
	/**
	 * The participant is paused. The receiver holds the queue entry, so resume
	 * gives the participant its next eligible opportunity to read the snapshot.
	 */
	| { kind: "queued_while_paused" };

export function decodeSpotlightReceipt(value: unknown): SpotlightReceiptReply | null {
	const record = objectValue(value);
	if (!record) return null;
	if (record.kind === "absent") return { kind: "absent" };
	return decodeKnownReceipt(record);
}

export function decodeSpotlightInjection(value: unknown): SpotlightInjectionReply | null {
	const record = objectValue(value);
	if (!record) return null;
	if (record.kind === "created") {
		const injectionId = stringField(record.injectionId);
		return injectionId ? { kind: "created", injectionId } : null;
	}
	if (record.kind === "existing") {
		const receipt = objectValue(record.receipt);
		const known = receipt ? decodeKnownReceipt(receipt) : null;
		return known ? { kind: "existing", receipt: known } : null;
	}
	return null;
}

export function decodeSpotlightTickDetail(value: unknown): SpotlightTickDetail | null {
	const record = objectValue(value);
	switch (record?.kind) {
		case "already_read":
			return { kind: "already_read" };
		case "queued_after_busy":
			return { kind: "queued_after_busy" };
		case "queued_while_paused":
			return { kind: "queued_while_paused" };
		default:
			return null;
	}
}

function decodeKnownReceipt(record: Record<string, unknown>): SpotlightKnownReceiptReply | null {
	const injectionId = stringField(record.injectionId);
	if (!injectionId) return null;
	switch (record.kind) {
		case "injected": {
			if (!Array.isArray(record.seenKeys)) return null;
			const seenKeys: SeenContentItem[] = [];
			for (const item of record.seenKeys) {
				const key = objectValue(item);
				const id = stringField(key?.id);
				const type = key?.type;
				if (!id || (type !== "thread" && type !== "comment" && type !== "bot")) return null;
				seenKeys.push({ type, id });
			}
			return { kind: "injected", injectionId, seenKeys };
		}
		case "queued":
			return { kind: "queued", injectionId };
		case "read":
			return { kind: "read", injectionId };
		default:
			return null;
	}
}

function objectValue(value: unknown): Record<string, unknown> | null {
	return value && typeof value === "object" && !Array.isArray(value) ? (value as Record<string, unknown>) : null;
}

function stringField(value: unknown): string | null {
	return typeof value === "string" && value.length > 0 ? value : null;
}
