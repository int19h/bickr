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
				if (!facet.shortened && !facet.excerpt && (facet.facet === 'comment_body' || facet.facet === 'thread_body')) {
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
	tryRestore?: (value: Extract<ResultFacetValue, { state: 'shown' }>) => boolean;
};
export function resultFacetSlotValue(slot: ResultFacetSlot): ResultFacetValue {
	const facet = slot.facets[slot.index]!;
	return slot.excerpt ? { ...facet, excerpt: true } : facet;
}

export function hydrateResultFacets(removed: readonly ResultFacetValue[], kept: readonly ResultFacetValue[][]): number {
	return hydrateResultSlots(removed, kept.flatMap(facets => facets.map((_, index) => ({ facets, index }))));
}

export function hydrateResultSlots(removed: readonly ResultFacetValue[], kept: readonly ResultFacetSlot[]): number {
	const values = new Map<string, Extract<ResultFacetValue, { state: 'shown' }>>();
	const excerpts = new Map<string, Extract<ResultFacetValue, { state: 'shown' }>>();
	const key = (facet: ResultFacetValue) => JSON.stringify([facetKey(facet), facet.fingerprint]);
	const latest = new Map<string, string>();
	for (const facet of removed) {
		if (facet.state !== 'shown') continue;
		const fingerprintKey = key(facet);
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
		excerpts.delete(key(facet));
		if (!facet.excerpt && !facet.shortened) {
			values.delete(key(facet));
			const identity = facetKey(facet);
			if (latest.get(identity) === key(facet)) latest.delete(identity);
		}
	}
	let restored = 0;
	const newest = [...kept].reverse();
	for (const slot of newest) {
		const facet = resultFacetSlotValue(slot);
		if (facet.state !== 'known' || facet.excerpt || facet.shortened) continue;
		const fingerprintKey = slot.unversioned ? latest.get(facetKey(facet)) : key(facet);
		if (!fingerprintKey) continue;
		const shown = values.get(fingerprintKey);
		if (!shown || slot.tryRestore && !slot.tryRestore(shown)) continue;
		slot.facets[slot.index] = { ...shown };
		values.delete(fingerprintKey);
		excerpts.delete(fingerprintKey);
		restored += 1;
	}
	for (const slot of newest) {
		const facet = resultFacetSlotValue(slot);
		if (facet.state !== 'known' || !facet.excerpt) continue;
		const fingerprintKey = key(facet);
		const shown = values.get(fingerprintKey) ?? excerpts.get(fingerprintKey);
		if (!shown) continue;
		const restoredExcerpt = { entityId: facet.entityId, facet: facet.facet, state: 'shown' as const, fingerprint: facet.fingerprint, value: facet.value ?? shown.value, excerpt: true };
		if (slot.tryRestore && !slot.tryRestore(restoredExcerpt)) continue;
		slot.facets[slot.index] = restoredExcerpt;
		values.delete(fingerprintKey);
		excerpts.delete(fingerprintKey);
		restored += 1;
	}
	return restored;
}

export async function facetFingerprint(value: string): Promise<string> {
	const bytes = await crypto.subtle.digest('SHA-256', new TextEncoder().encode(value));
	return Array.from(new Uint8Array(bytes), byte => byte.toString(16).padStart(2, '0')).join('');
}
