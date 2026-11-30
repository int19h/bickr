import type { D1DatabaseLike } from "./storage";

/**
 * The four contentless-delete FTS5 search tables maintained on the daily
 * forum-coordinator schedule (spec section 3.10).
 *
 * Best-effort exception to the bounded read plan (spec sections 3.10 & 3.12):
 * Because these tables use `contentless_delete=1`, deleting or editing a post
 * leaves tombstoned postings that a probe must step over until FTS5 merges
 * their segment. No `deletemerge` or incremental `merge` setting bounds that
 * step-over cost for every probe: at the default 10% threshold deleted entries
 * may never trigger a merge, and even at 1% old deleted entries inside a large
 * mostly-live segment ("dilute" deletion residue) can remain unmerged.
 *
 * Daily maintenance therefore lowers `deletemerge` to 1% only inside one
 * atomic D1 batch per table, runs a fixed-page incremental `merge`, and
 * immediately resets `deletemerge` back to its default of 10% in the same
 * batch so any mid-batch failure rolls back the threshold.
 *
 * A partial merge can leave FTS5 merge work in progress, which subsequent
 * foreground post inserts and edits continue incrementally via FTS5 automerge;
 * this residual foreground work is part of the same best-effort exception.
 *
 * Every numeric argument is passed through `CAST(? AS INTEGER)` because D1
 * binds JavaScript numbers as SQLite REAL, which FTS5 rejects for `deletemerge`.
 */
export const searchFtsTables = [
	"thread_search_trigrams",
	"thread_search_short",
	"comment_search_trigrams",
	"comment_search_short",
] as const;

export type SearchFtsTable = (typeof searchFtsTables)[number];

export const ftsMaintenanceDeleteMergePercent = 1;
export const ftsDefaultDeleteMergePercent = 10;

/**
 * Fixed page budget per table per daily maintenance run.
 * Measured on a production-sized 4-table fixture (22,000 threads + 125,000
 * comments with 20% deletes and 5% edits): 16 pages per table completed the
 * whole four-table step in 54.2 ms locally (well under 1 s of database time),
 * reducing cold page misses on the 200k sparse deletion fixture from 86 to 8
 * (versus 7 after full `optimize`).
 */
export const ftsMaintenanceMergePageCount = 16;

export type SearchFtsTableMaintenanceResult = {
	readonly table: SearchFtsTable;
	readonly mergePageCount: number;
	readonly durationMs: number;
};

export type SearchFtsMaintenanceResult = {
	readonly tables: SearchFtsTableMaintenanceResult[];
};

export function searchFtsMaintenanceStatements(
	db: D1DatabaseLike,
	table: SearchFtsTable,
	mergePageCount = ftsMaintenanceMergePageCount,
) {
	if (!Number.isInteger(mergePageCount) || mergePageCount < 1) {
		throw new Error("FTS maintenance mergePageCount must be a positive integer.");
	}
	return [
		db.prepare(`INSERT INTO ${table}(${table}, rank) VALUES ('deletemerge', CAST(? AS INTEGER))`)
			.bind(ftsMaintenanceDeleteMergePercent),
		db.prepare(`INSERT INTO ${table}(${table}, rank) VALUES ('merge', CAST(? AS INTEGER))`)
			.bind(mergePageCount),
		db.prepare(`INSERT INTO ${table}(${table}, rank) VALUES ('deletemerge', CAST(? AS INTEGER))`)
			.bind(ftsDefaultDeleteMergePercent),
	];
}

export async function maintainSearchFtsTable(
	db: D1DatabaseLike,
	table: SearchFtsTable,
	mergePageCount = ftsMaintenanceMergePageCount,
): Promise<SearchFtsTableMaintenanceResult> {
	const startedAt = Date.now();
	await db.batch(searchFtsMaintenanceStatements(db, table, mergePageCount));
	return {
		table,
		mergePageCount,
		durationMs: Date.now() - startedAt,
	};
}

export async function maintainSearchFtsIndexes(
	db: D1DatabaseLike,
	options: { readonly mergePageCount?: number } = {},
): Promise<SearchFtsMaintenanceResult> {
	const mergePageCount = options.mergePageCount ?? ftsMaintenanceMergePageCount;
	const tables: SearchFtsTableMaintenanceResult[] = [];
	for (const table of searchFtsTables) {
		tables.push(await maintainSearchFtsTable(db, table, mergePageCount));
	}
	return { tables };
}
