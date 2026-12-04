import type { D1DatabaseLike, D1PreparedStatementLike } from "@bickr/shared/storage";

type Query = { sql: string; bindings: unknown[] };
type Call = { method: "first" | "all" | "run" | "batch"; queries: Query[] };

export function recordD1Calls(db: D1DatabaseLike, afterCall?: (call: Call) => Promise<void>) {
	const calls: Call[] = [];
	const statements = new WeakMap<D1PreparedStatementLike, { statement: D1PreparedStatementLike; query: Query }>();
	async function execute<T>(call: Call, operation: () => Promise<T>): Promise<T> {
		calls.push(call);
		const result = await operation();
		await afterCall?.(call);
		return result;
	}
	function wrap(statement: D1PreparedStatementLike, query: Query): D1PreparedStatementLike {
		const wrapped: D1PreparedStatementLike = {
			bind: (...bindings) => wrap(statement.bind(...bindings), { sql: query.sql, bindings }),
			first: <T>() => execute({ method: "first", queries: [query] }, () => statement.first<T>()),
			all: <T>() => execute({ method: "all", queries: [query] }, () => statement.all<T>()),
			run: () => execute({ method: "run", queries: [query] }, () => statement.run()),
		};
		statements.set(wrapped, { statement, query });
		return wrapped;
	}
	const binding: D1DatabaseLike = {
		prepare: sql => wrap(db.prepare(sql), { sql, bindings: [] }),
		batch(batch) {
			const prepared = batch.map(item => {
				const state = statements.get(item);
				if (!state) throw new Error("The batch contains a statement from a different database.");
				return state;
			});
			return execute({ method: "batch", queries: prepared.map(item => item.query) }, () => db.batch(prepared.map(item => item.statement)));
		},
	};
	return { binding, calls };
}
