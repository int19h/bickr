import { walkReadTree } from './read-tree';
import type { CommentListView, ReadThreadView, ReadCommentView } from './tool-result-views';

type BudgetPost<T> = { id: string; focused?: boolean; ancestorOnly?: boolean; compact?: true; replies?: T[] | number };
type BudgetRead<T> = { content: T[]; upthread?: import('@bickr/shared/tool-results').UpthreadNote };
type BudgetBody = { text: string; shortened?: boolean };

type BodyBudget<T> = {
	isSelf: (item: T) => boolean;
	body: (item: T) => BudgetBody | undefined;
	setBody: (item: T, body: BudgetBody) => void;
	compact: (item: T) => void;
};

export function pruneCommentListView(view: CommentListView, budget: number, estimate: () => number): void {
	pruneCommentListSections(view.sections.flatMap(section => section.kind === 'read' ? [section.read] : []), () => estimate() <= budget, {
		isSelf: item => item.author.self,
		body: item => {
			const facet = item.body === undefined ? undefined : view.facets[item.body];
			return facet?.state === 'shown' ? { text: facet.value, shortened: facet.shortened } : undefined;
		},
		setBody: (item, body) => {
			const index = item.body!;
			const original = view.facets[index]!;
			// The view builder hashes the final words after pruning.
			view.facets[index] = { ...original, value: body.text, shortened: body.shortened,
				fingerprint: body.shortened ? `preview:${body.text}` : original.fingerprint };
		},
		compact: item => { delete item.body; },
	});
}

/** Reserve all focus sections before trying any optional material. */
export function pruneCommentListSections<T extends BudgetPost<T>>(reads: BudgetRead<T>[], fits: () => boolean, adapter: BodyBudget<T>): void {
	if (fits()) return;
	const collapsed = (item: T): T => ({ ...item, replies: Array.isArray(item.replies) ? item.replies.length : item.replies ?? 0 });
	const focusSections = reads.map(read => {
		const ancestors: T[] = [];
		let original = read.content[0];
		while (original?.ancestorOnly && Array.isArray(original.replies)) {
			ancestors.push(original);
			original = original.replies[0];
		}
		if (!original?.focused) throw new Error('A comment read section must contain its focus.');
		const focus = collapsed(original);
		const note = read.upthread;
		const ancestorCount = ancestors.length + (note?.kind === 'complete' ? note.count : 0);
		const mine = ancestors.filter(adapter.isSelf).length + (note?.kind === 'complete' ? note.mine : 0);
		if (note?.kind !== 'incomplete' && ancestorCount > 0) {
			read.upthread = { kind: 'complete', count: ancestorCount, mine, next: ancestorCount, topCommentId: focus.id };
		}
		read.content = [focus];
		return { focus, original, ancestors, read };
	});

	const compact = (item: T): void => { if (adapter.body(item)) item.compact = true; };
	const tryBody = (item: T, shorten = false): void => {
		if (!item.compact) return;
		delete item.compact;
		if (fits()) return;
		const original = adapter.body(item);
		if (shorten && original) {
			const points = Array.from(original.text);
			let low = 1;
			let high = points.length - 2;
			let accepted: BudgetBody | undefined;
			while (low <= high) {
				const middle = Math.floor((low + high) / 2);
				const candidate = { text: `${points.slice(0, middle).join('').trimEnd()}…`, shortened: true };
				adapter.setBody(item, candidate);
				if (fits()) {
					accepted = candidate;
					low = middle + 1;
				} else high = middle - 1;
			}
			adapter.setBody(item, accepted ?? original);
			if (accepted) return;
		}
		item.compact = true;
	};
	for (const { focus } of focusSections) compact(focus);
	if (fits()) {
		for (const { focus } of focusSections) tryBody(focus);
		for (const { ancestors, read } of focusSections) {
			for (const source of ancestors.reverse()) {
				const ancestor: T = { ...source, replies: read.content };
				compact(ancestor);
				const previous = read.content;
				const upthread = read.upthread;
				read.content = [ancestor];
				if (upthread?.kind === 'complete') {
					read.upthread = upthread.count === 1 ? undefined : {
						kind: 'complete', count: upthread.count - 1, mine: upthread.mine - Number(adapter.isSelf(ancestor)),
						next: upthread.next - 1, topCommentId: ancestor.id,
					};
				}
				if (!fits()) {
					read.content = previous;
					read.upthread = upthread;
					break;
				}
				tryBody(ancestor, true);
			}
		}
		// Admit descendants by depth. A parent keeps its direct-reply count
		// when the result has no room for the next group of replies.
		const pending = focusSections.map(({ focus, original }) => ({ item: focus, source: original }));
		for (let index = 0; index < pending.length; index += 1) {
			const { item, source } = pending[index]!;
			if (!Array.isArray(source.replies) || !source.replies.length) continue;
			const sources = source.replies;
			const children = sources.map(collapsed);
			for (const child of children) compact(child);
			const previous = item.replies;
			item.replies = children;
			if (!fits()) {
				item.replies = previous;
				continue;
			}
			for (const [childIndex, child] of children.entries()) {
				tryBody(child, true);
				pending.push({ item: child, source: sources[childIndex]! });
			}
		}
	}
	const pending = focusSections.flatMap(({ read }) => read.content);
	while (pending.length) {
		const item = pending.pop()!;
		if (item.compact) adapter.compact(item);
		if (Array.isArray(item.replies)) for (const child of item.replies) pending.push(child);
	}
}

/** Preserve the old depth order and body cutoff on the typed view. */
export function pruneReadView(view: ReadThreadView | ReadCommentView, budget: number, estimate: () => number): { omittedReplyCount: number; trimmedBodyCount: number } {
	const parents = new Set<string>();
	const bodies = new Set<string>();
	walkReadTree(view.content, (item, depth) => {
		if (depth === 0 || item.focused || item.ancestorOnly) parents.add(item.id);
		if (depth === 0 || item.focused) bodies.add(item.id);
	});
	let tokens = estimate();
	while (tokens > budget) {
		let deepest = 0;
		walkReadTree(view.content, (item, depth) => {
			if (depth > 0 && !parents.has(item.id) && Array.isArray(item.replies) && item.replies.length) deepest = Math.max(deepest, depth);
		});
		if (deepest === 0) break;
		walkReadTree(view.content, (item, depth) => {
			if (depth === deepest && !parents.has(item.id) && Array.isArray(item.replies) && item.replies.length) item.replies = item.replies.length;
		});
		const next = estimate();
		if (next >= tokens) { tokens = next; break; }
		tokens = next;
	}
	let trimmedBodyCount = 0;
	if (tokens > budget) {
		const candidates: { index: number; original: string; points: string[] }[] = [];
		walkReadTree(view.content, item => {
			const facet = item.body === undefined ? undefined : view.facets[item.body];
			const points = Array.from(facet?.value ?? '');
			if (item.body !== undefined && facet?.value && !bodies.has(item.id) && points.length > 1) {
				candidates.push({ index: item.body, original: facet.value, points });
			}
		});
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
	let omittedReplyCount = 0;
	walkReadTree(view.content, item => { if (typeof item.replies === 'number') omittedReplyCount += item.replies; });
	return { omittedReplyCount, trimmedBodyCount };
}
