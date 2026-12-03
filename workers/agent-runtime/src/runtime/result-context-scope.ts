export type ResultFacet = 'comment_body' | 'thread_body' | 'thread_title' | 'profile_display_name' | 'profile_bio' | 'forum_description';
export type FacetIdentity = { entityId: string; facet: ResultFacet };
export type ResultFacetValue = FacetIdentity & { shortened?: boolean; excerpt?: boolean } & (
	| { state: 'shown'; fingerprint: string; value: string }
	| { state: 'known'; fingerprint: string; value?: string }
);

/** A fingerprint is a hash of one value. The map holds values in the active context. */
export class ResultContextScope {
	private readonly fingerprints = new Map<string, string>();
	private readonly fullBodyFingerprints = new Set<string>();

	constructor(facets: Iterable<ResultFacetValue> = []) {
		this.include(facets);
	}

	clone(): ResultContextScope {
		const result = new ResultContextScope();
		for (const [key, fingerprint] of this.fingerprints) result.fingerprints.set(key, fingerprint);
		for (const key of this.fullBodyFingerprints) result.fullBodyFingerprints.add(key);
		return result;
	}

	include(facets: Iterable<ResultFacetValue>): void {
		for (const facet of facets) {
			if (facet.state === 'shown') {
				this.fingerprints.set(facetKey(facet), facet.fingerprint);
				if (isFullBodyFacet(facet)) {
					this.fullBodyFingerprints.add(JSON.stringify([facetKey(facet), facet.fingerprint]));
				}
			}
		}
	}

	knows(identity: FacetIdentity, fingerprint: string): boolean {
		return this.fingerprints.get(facetKey(identity)) === fingerprint;
	}

	knowsFullBody(identity: FacetIdentity, fingerprint: string): boolean {
		return this.fullBodyFingerprints.has(JSON.stringify([facetKey(identity), fingerprint]));
	}

	async fullBody(identity: FacetIdentity, value: string): Promise<ResultFacetValue> {
		const fingerprint = await facetFingerprint(value);
		return this.knowsFullBody(identity, fingerprint)
			? { entityId: identity.entityId, facet: identity.facet, state: 'known', fingerprint }
			: { entityId: identity.entityId, facet: identity.facet, state: 'shown', fingerprint, value };
	}

	async observe(identity: FacetIdentity, value: string, excerpt = false): Promise<ResultFacetValue> {
		const fingerprint = await facetFingerprint(value);
		if (this.knows(identity, fingerprint) || excerpt && this.knowsFullBody(identity, fingerprint)) {
			return { entityId: identity.entityId, facet: identity.facet, state: 'known', fingerprint, ...(excerpt ? { excerpt, value } : {}) };
		}
		const shown = { entityId: identity.entityId, facet: identity.facet, state: 'shown' as const, fingerprint, value, ...(excerpt ? { excerpt } : {}) };
		this.include([shown]);
		return shown;
	}
}

export function facetKey(identity: FacetIdentity): string {
	return JSON.stringify([identity.entityId, identity.facet]);
}

/**
 * Restore the newest matching reference only. A fingerprint binds a known
 * reference to the value it omitted, even when an entity changed later.
 */
export type ResultFacetSlot = {
	facets: ResultFacetValue[];
	index: number;
	excerpt?: boolean;
	unversioned?: true;
	referenceFingerprint?: string;
	// Legacy JSON also changes its projected record on acceptance.
	tryRestore?: (value: ShownFacet) => boolean | (() => void);
};
export function resultFacetSlotValue(slot: ResultFacetSlot): ResultFacetValue {
	const facet = slot.facets[slot.index]!;
	return slot.excerpt ? { ...facet, excerpt: true } : facet;
}

export function hydrateResultFacets(removed: readonly ResultFacetValue[], kept: readonly ResultFacetValue[][]): number {
	return hydrateResultSlots(removed, kept.flatMap(facets => facets.map((_, index) => ({ facets, index }))));
}

type ShownFacet = Extract<ResultFacetValue, { state: 'shown' }>;
type FullBodyFacet = ShownFacet & { facet: 'comment_body' | 'thread_body'; excerpt?: false; shortened?: false };

export function isFullBodyFacet(facet: ResultFacetValue): facet is FullBodyFacet {
	return facet.state === 'shown' && !facet.excerpt && !facet.shortened &&
		(facet.facet === 'comment_body' || facet.facet === 'thread_body');
}

export function hydrateResultSlots(removed: readonly ResultFacetValue[], kept: readonly ResultFacetSlot[]): number {
	return restoreResultSlots(removed, kept).restored;
}

/** Apply a tentative restoration to decoded rows. Compaction can retry with more rows retained. */
export function restoreResultSlots(removed: readonly ResultFacetValue[], kept: readonly ResultFacetSlot[]) {
	const values = new Map<string, ShownFacet>();
	const excerpts = new Map<string, ShownFacet>();
	const key = (facet: FacetIdentity, fingerprint: string) => JSON.stringify([facetKey(facet), fingerprint]);
	const latest = new Map<string, string>();
	for (const facet of removed) {
		if (facet.state !== 'shown') continue;
		const fingerprintKey = key(facet, facet.fingerprint);
		if (facet.excerpt || facet.shortened) excerpts.set(fingerprintKey, facet);
		else {
			values.set(fingerprintKey, facet);
			latest.set(facetKey(facet), fingerprintKey);
		}
	}
	// A kept shown value already supplies its matching known references.
	for (const slot of kept) {
		const facet = resultFacetSlotValue(slot);
		if (facet.state !== 'shown') continue;
		const fingerprintKey = key(facet, facet.fingerprint);
		excerpts.delete(fingerprintKey);
		if (!facet.excerpt && !facet.shortened) {
			values.delete(fingerprintKey);
			const identity = facetKey(facet);
			if (latest.get(identity) === fingerprintKey) latest.delete(identity);
		}
	}
	const undo: (() => void)[] = [];
	const put = (slot: ResultFacetSlot, value: ShownFacet): boolean => {
		const reservation = slot.tryRestore?.(value);
		if (reservation === false) return false;
		const original = slot.facets[slot.index]!;
		slot.facets[slot.index] = { ...value };
		undo.push(() => {
			slot.facets[slot.index] = original;
			if (typeof reservation === 'function') reservation();
		});
		return true;
	};
	const refused = new Map<string, ShownFacet>();
	const newest = [...kept].reverse();
	for (const slot of newest) {
		const facet = resultFacetSlotValue(slot);
		if (facet.state !== 'known' || facet.excerpt || facet.shortened) continue;
		const fingerprintKey = slot.unversioned && slot.referenceFingerprint === undefined
			? latest.get(facetKey(facet)) : key(facet, slot.referenceFingerprint ?? facet.fingerprint);
		if (!fingerprintKey) continue;
		const shown = values.get(fingerprintKey);
		if (!shown) continue;
		if (!put(slot, shown)) {
			if (isFullBodyFacet(shown)) refused.set(fingerprintKey, shown);
			continue;
		}
		refused.delete(fingerprintKey);
		values.delete(fingerprintKey);
		excerpts.delete(fingerprintKey);
	}
	for (const slot of newest) {
		const facet = resultFacetSlotValue(slot);
		if (facet.state !== 'known' || !facet.excerpt) continue;
		const fingerprintKey = key(facet, facet.fingerprint);
		if (refused.has(fingerprintKey)) continue;
		const shown = values.get(fingerprintKey) ?? excerpts.get(fingerprintKey);
		if (!shown) continue;
		const restoredExcerpt: ShownFacet = { entityId: facet.entityId, facet: facet.facet, state: 'shown', fingerprint: facet.fingerprint, value: facet.value ?? shown.value, excerpt: true };
		if (!put(slot, restoredExcerpt)) continue;
		values.delete(fingerprintKey);
		excerpts.delete(fingerprintKey);
	}
	return {
		restored: undo.length,
		blockedBodies: [...refused.values()],
		rollback() { for (const restore of undo.reverse()) restore(); },
	};
}

export async function facetFingerprint(value: string): Promise<string> {
	const bytes = await crypto.subtle.digest('SHA-256', new TextEncoder().encode(value));
	return Array.from(new Uint8Array(bytes), byte => byte.toString(16).padStart(2, '0')).join('');
}
