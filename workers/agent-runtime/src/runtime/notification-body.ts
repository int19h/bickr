/** A notification can render at most one post. The other parts are headings and links. */
export function notificationBodyPart(kind: string, hasComment: boolean): 'thread' | 'comment' | undefined {
	switch (kind) {
		case 'thread_post': return 'thread';
		case 'reply': case 'mention': return 'comment';
		case 'legacy': return hasComment ? 'comment' : 'thread';
		default: return undefined;
	}
}

/** The old JSON result carries notification events without their view discriminants. */
export function legacyProviderBodyChildren(record: Record<string, unknown>): unknown[] {
	if (!Array.isArray(record.events)) return Object.values(record);
	return record.events.flatMap(value => {
		if (!value || typeof value !== 'object' || Array.isArray(value)) return [];
		const event = value as Record<string, unknown>;
		const part = notificationBodyPart('legacy', Boolean(event.comment));
		return part && event[part] ? [event[part]] : [];
	});
}
