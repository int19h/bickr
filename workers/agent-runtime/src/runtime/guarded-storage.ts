import type { D1DatabaseLike, D1PreparedStatementLike, KVNamespaceLike } from '@bickr/shared/storage';

export type RuntimeDataBindings = {
	BICKR_D1: D1DatabaseLike;
	BICKR_KV: KVNamespaceLike;
};

/** Check authority at the binding boundary, including calls inside shared helpers. */
export function guardRuntimeD1(db: D1DatabaseLike, beforeDispatch: () => void): D1DatabaseLike {
	const originals = new WeakMap<D1PreparedStatementLike, D1PreparedStatementLike>();
	const wrap = (statement: D1PreparedStatementLike): D1PreparedStatementLike => {
		const guarded: D1PreparedStatementLike = {
			bind: (...values) => wrap(statement.bind(...values)),
			async first<T>() {
				beforeDispatch();
				return statement.first<T>();
			},
			async all<T>() {
				beforeDispatch();
				return statement.all<T>();
			},
			async run() {
				beforeDispatch();
				return statement.run();
			},
		};
		originals.set(guarded, statement);
		return guarded;
	};
	return {
		get writesDeferred() { return db.writesDeferred; },
		prepare: query => wrap(db.prepare(query)),
		async batch(statements) {
			beforeDispatch();
			// D1 accepts its own prepared statements, so unwrap them at dispatch.
			return db.batch(statements.map(statement => originals.get(statement) ?? statement));
		},
	};
}

export function guardRuntimeKV(kv: KVNamespaceLike, beforeDispatch: () => void): KVNamespaceLike {
	return {
		async get(key, options) {
			beforeDispatch();
			return kv.get(key, options);
		},
		async put(key, value, options) {
			beforeDispatch();
			return kv.put(key, value, options);
		},
		async delete(key) {
			beforeDispatch();
			return kv.delete(key);
		},
	};
}
