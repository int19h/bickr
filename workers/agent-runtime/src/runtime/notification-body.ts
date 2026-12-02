/** A notification can render at most one post. The other parts are headings and links. */
export function notificationBodyPart(kind: string, hasComment: boolean): 'thread' | 'comment' | undefined {
	switch (kind) {
		case 'thread_post': return 'thread';
		case 'reply': case 'mention': return 'comment';
		case 'legacy': return hasComment ? 'comment' : 'thread';
		default: return undefined;
	}
}
