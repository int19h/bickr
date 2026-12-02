import type { LoopMessageRow } from '../types';
import { loopMessageStructureFromRow } from '../compaction/selection';
import { embeddedJsonFits } from './json-size';
import { legacyResultProjection, legacyResultTools } from './legacy-result-facets';
import { facetKey, isFullBodyFacet, restoreResultSlots, resultFacetSlotValue, type ResultFacetSlot, type ResultFacetValue } from './result-context-scope';
import { toolResultViewFromRow } from './result-messages';
import { reserveTypedResultSlots, storedReadViewByteLimit } from './tool-result-views';

/** Decode once. Each attempt reserves space in the same decoded rows and can roll it back. */
export async function prepareCompactionResults(rows: readonly LoopMessageRow[], incomplete: string) {
	const origins = legacyResultTools(rows);
	const precedingBodies = new Map<string, string>();
	const bindReferences = (slots: ResultFacetSlot[]) => slots.map(slot => {
		const facet = resultFacetSlotValue(slot);
		const identity = facetKey(facet);
		if (isFullBodyFacet(facet)) precedingBodies.set(identity, facet.fingerprint);
		if (!slot.unversioned) return slot;
		const referenceFingerprint = precedingBodies.get(identity);
		return referenceFingerprint === undefined ? slot : { ...slot, referenceFingerprint };
	});
	const prepared = [];
	for (const row of rows) {
		if (row.role !== 'tool') continue;
		const view = toolResultViewFromRow(row);
		if (view) {
			prepared.push({ kind: 'typed' as const, row, view, slots: bindReferences(reserveTypedResultSlots(view)) });
		} else {
			const message = loopMessageStructureFromRow(row);
			const projection = await legacyResultProjection(message.content, origins.get(row.seq), incomplete,
				content => embeddedJsonFits(message, content, storedReadViewByteLimit));
			prepared.push({ kind: 'legacy' as const, row, message, projection, slots: bindReferences(projection.slots) });
		}
	}
	return prepared;
}

export type CompactionResultRow = Awaited<ReturnType<typeof prepareCompactionResults>>[number];

export function planCompactionRestoration(groups: readonly LoopMessageRow[][], results: readonly CompactionResultRow[]) {
	const groupBySeq = new Map<number, LoopMessageRow[]>();
	for (const group of groups) for (const row of group) groupBySeq.set(row.seq, group);
	const retiring = new Set(groups);
	const retainedSourceSeqs: number[] = [];
	while (retiring.size) {
		const sources = new Map<ResultFacetValue, LoopMessageRow[]>();
		const removed: ResultFacetValue[] = [];
		const kept: CompactionResultRow[] = [];
		for (const result of results) {
			const group = groupBySeq.get(result.row.seq);
			if (!group || !retiring.has(group)) {
				kept.push(result);
				continue;
			}
			for (const slot of result.slots) {
				const facet = resultFacetSlotValue(slot);
				removed.push(facet);
				sources.set(facet, group);
			}
		}
		const plan = restoreResultSlots(removed, kept.flatMap(result => result.slots));
		if (!plan.blockedBodies.length) return { rows: [...retiring].flat(), repairs: kept, retainedSourceSeqs };
		plan.rollback();
		// Keeping a source can introduce more retained references. Repeat until
		// those are covered too. Each failed attempt removes at least one group.
		for (const body of plan.blockedBodies) {
			const group = sources.get(body);
			if (!group) throw new Error('A blocked body must come from a group selected for compaction.');
			if (retiring.delete(group)) retainedSourceSeqs.push(...group.map(row => row.seq));
		}
	}
	return { rows: [], repairs: [], retainedSourceSeqs };
}
