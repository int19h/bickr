import type { CommentListView, CommentView, ReadThreadView, ReadCommentView } from './tool-result-views';

/** Reserve all focus sections before trying any optional material. */
export function pruneCommentListView(view: CommentListView, budget: number, estimate: () => number): void {
	if (estimate() <= budget) return;
	const focusSections = view.sections.flatMap(section => {
		if (section.kind !== 'read') return [];
		const read = section.read;
		const ancestors: CommentView[] = [];
		let original = read.content[0];
		while (original?.ancestorOnly && Array.isArray(original.replies)) {
			ancestors.push(original);
			original = original.replies[0];
		}
		if (!original?.focused) throw new Error('A comment read section must contain its focus.');
		const focus: CommentView = { ...original, replies: typeof original.replies === 'number' ? original.replies : original.replies.length };
		const note = read.upthread;
		const ancestorCount = ancestors.length + (note?.kind === 'complete' ? note.count : 0);
		const mine = ancestors.filter(item => item.author.self).length + (note?.kind === 'complete' ? note.mine : 0);
		if (note?.kind !== 'incomplete' && ancestorCount > 0) {
			read.upthread = { kind: 'complete', count: ancestorCount, mine, next: ancestorCount, topCommentId: focus.id };
		}
		read.content = [focus];
		return [{ focus, original, ancestors, read }];
	});

	const compact = (item: CommentView): void => {
		if (item.body !== undefined && view.facets[item.body]?.state === 'shown') item.compact = true;
	};
	const tryBody = (item: CommentView, shorten = false): void => {
		if (!item.compact) return;
		delete item.compact;
		if (estimate() <= budget) return;
		const index = item.body!;
		const original = view.facets[index];
		if (shorten && original?.state === 'shown') {
			const points = Array.from(original.value);
			let low = 1;
			let high = points.length - 2;
			let accepted: typeof original | undefined;
			while (low <= high) {
				const middle = Math.floor((low + high) / 2);
				const value = `${points.slice(0, middle).join('').trimEnd()}…`;
				// The view builder hashes the final text after pruning. During the
				// estimate, keep shortened text distinct from its complete body.
				const candidate = { ...original, value, shortened: true, fingerprint: `preview:${value}` };
				view.facets[index] = candidate;
				if (estimate() <= budget) {
					accepted = candidate;
					low = middle + 1;
				} else high = middle - 1;
			}
			view.facets[index] = accepted ?? original;
			if (accepted) return;
		}
		item.compact = true;
	};
	for (const { focus } of focusSections) compact(focus);
	if (estimate() <= budget) {
		for (const { focus } of focusSections) tryBody(focus);
		for (const { ancestors, read } of focusSections) {
			for (const source of ancestors.reverse()) {
				const ancestor: CommentView = { ...source, replies: read.content };
				compact(ancestor);
				const previous = read.content;
				const upthread = read.upthread;
				read.content = [ancestor];
				if (upthread?.kind === 'complete') {
					read.upthread = upthread.count === 1 ? undefined : {
						kind: 'complete', count: upthread.count - 1, mine: upthread.mine - Number(ancestor.author.self),
						next: upthread.next - 1, topCommentId: ancestor.id,
					};
				}
				if (estimate() > budget) {
					read.content = previous;
					read.upthread = upthread;
					break;
				}
				tryBody(ancestor, true);
			}
		}
		// Descendants are admitted by depth. A parent keeps its direct-reply count
		// when the result cannot show the next group of replies.
		const pending = focusSections.map(({ focus, original }) => ({ item: focus, source: original }));
		for (let index = 0; index < pending.length; index += 1) {
			const { item, source } = pending[index]!;
			if (!Array.isArray(source.replies) || !source.replies.length) continue;
			const children: CommentView[] = source.replies.map(child => ({ ...child, replies: typeof child.replies === 'number' ? child.replies : child.replies.length }));
			for (const child of children) compact(child);
			const previous = item.replies;
			item.replies = children;
			if (estimate() > budget) {
				item.replies = previous;
				continue;
			}
			for (const [childIndex, child] of children.entries()) {
				tryBody(child, true);
				pending.push({ item: child, source: source.replies[childIndex]! });
			}
		}
	}
	const pending = focusSections.flatMap(({ read }) => read.content);
	while (pending.length) {
		const item = pending.pop()!;
		if (item.compact) delete item.body;
		if (Array.isArray(item.replies)) for (const child of item.replies) pending.push(child);
	}
}

/** Preserve the old depth order and body cutoff on the typed view. */
export function pruneReadView(view: ReadThreadView | ReadCommentView, budget: number, estimate: () => number): { omittedReplyCount: number; trimmedBodyCount: number } {
	const parents = new Set<string>();
	const bodies = new Set<string>();
	const visit = (items: CommentView[], top: boolean): void => {
		for (const item of items) {
			if (top || item.focused || item.ancestorOnly) parents.add(item.id);
			if (top || item.focused) bodies.add(item.id);
			if (Array.isArray(item.replies)) visit(item.replies, false);
		}
	};
	visit(view.content, true);
	const deepest = (items: CommentView[], depth = 0): number | null => {
		let result: number | null = null;
		for (const item of items) {
			if (!Array.isArray(item.replies) || item.replies.length === 0) continue;
			if (depth >= 1 && !parents.has(item.id)) result = Math.max(result ?? 0, depth + 1);
			const child = deepest(item.replies, depth + 1);
			if (child !== null) result = Math.max(result ?? 0, child);
		}
		return result;
	};
	const collapse = (items: CommentView[], target: number, depth = 0): void => {
		for (const item of items) {
			if (!Array.isArray(item.replies) || item.replies.length === 0) continue;
			if (depth >= 1 && depth + 1 === target && !parents.has(item.id)) item.replies = item.replies.length;
			else collapse(item.replies, target, depth + 1);
		}
	};
	let tokens = estimate();
	while (tokens > budget) {
		const depth = deepest(view.content);
		if (depth === null) break;
		collapse(view.content, depth);
		const next = estimate();
		if (next >= tokens) { tokens = next; break; }
		tokens = next;
	}
	let trimmedBodyCount = 0;
	if (tokens > budget) {
		const candidates: { index: number; original: string; points: string[] }[] = [];
		const collect = (items: CommentView[]): void => {
			for (const item of items) {
				const body = item.body === undefined ? undefined : view.facets[item.body]?.value;
				if (item.body !== undefined && body && !bodies.has(item.id) && Array.from(body).length > 1) candidates.push({ index: item.body, original: body, points: Array.from(body) });
				if (Array.isArray(item.replies)) collect(item.replies);
			}
		};
		collect(view.content);
		const apply = (cutoff: number): number => {
			let changed = 0;
			for (const candidate of candidates) {
				const value = candidate.points.length > cutoff ? `${candidate.points.slice(0, cutoff).join('').trimEnd()}…` : candidate.original;
				view.facets[candidate.index] = { ...view.facets[candidate.index]!, value, shortened: value !== candidate.original };
				if (value !== candidate.original) changed += 1;
			}
			return changed;
		};
		if (candidates.length > 0) {
			let low = 0, high = Math.max(0, Math.max(...candidates.map(item => item.points.length)) - 2), accepted: number | null = null;
			while (low <= high) {
				const cutoff = Math.floor((low + high) / 2);
				apply(cutoff);
				if (estimate() <= budget) { accepted = cutoff; low = cutoff + 1; }
				else high = cutoff - 1;
			}
			trimmedBodyCount = apply(accepted ?? 0);
		}
	}
	const count = (items: CommentView[]): number => items.reduce((sum, item) => sum + (typeof item.replies === 'number' ? item.replies : count(item.replies)), 0);
	return { omittedReplyCount: count(view.content), trimmedBodyCount };
}
