/**
 * Run `run` for every item with at most `limit` calls in flight, and keep the
 * results in item order.
 */
export async function mapWithConcurrency<T, R>(items: readonly T[], limit: number, run: (item: T) => Promise<R>): Promise<R[]> {
	const results = new Array<R>(items.length);
	let next = 0;
	const worker = async () => {
		while (next < items.length) {
			const index = next;
			next += 1;
			results[index] = await run(items[index]!);
		}
	};
	await Promise.all(Array.from({ length: Math.max(1, Math.min(limit, items.length)) }, worker));
	return results;
}

/**
 * How many owner-started visits the browser asks for at once. Each request
 * returns after the runtime admits the visit, so this bounds how many visit
 * admissions reach the database together; the runtime then spreads each
 * visit's setup (see `visitStartSpreadMs`).
 */
export const botTickStartConcurrency = 4;
