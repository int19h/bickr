/**
 * The `/inject` replies of a participant runtime that predates the tagged
 * injection outcome (main at 719f7b5b). It answered `{ event, injectionId }`
 * when it stored a new snapshot, and `{ injectionId }` when the Spotlight ID
 * matched an injection that it already held.
 */

/** The reply to a new spotlight injection: the `thought_injected` event and its ID. */
export function legacyInjectionCreated(input: { injectionId: string; spotlightId: string; seq?: number }) {
	return {
		ok: true,
		data: {
			event: {
				seq: input.seq ?? 1,
				runId: 'injection',
				type: 'thought_injected',
				payload: { injectionId: input.injectionId, kind: 'spotlight', sourceId: input.spotlightId, spotlightId: input.spotlightId },
				tokenEstimate: 0,
				createdAt: '2026-12-01T00:00:00.000Z',
			},
			injectionId: input.injectionId,
		},
	};
}

/** The reply to a spotlight injection that the runtime already held: the ID alone. */
export function legacyInjectionReplay(injectionId: string) {
	return { ok: true, data: { injectionId } };
}
