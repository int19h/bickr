import { compareUtf8Bytes, type SubstringSearchQuery } from "./indexed-substring-search";
import type { D1DatabaseLike, D1Result } from "./storage";
import { InputError } from "./validation";

/**
 * Initial bounded-read settings (spec section 3.2).
 *
 * A paced census on production (2026-11-30) read 25,000 comment rows in 3.4 to
 * 5.3 seconds (136 to 212 microseconds per text row). At that rate, 1,000 text
 * rows cost an estimated 0.14 to 0.21 seconds before the gate, joins, and sort.
 * These are initial values to be tuned from whole-request measurements (section 15).
 */
export const searchCandidateCap = 500;
export const readBudget = 1_000;
export const hotWindowCap = 1_000;

/** Capped sample size for banner and unread-comment counters (spec section 6.4). */
export const cappedCountLimit = 100;

export const knownSourceRanks = [0, 1, 2, 3, 4, 5] as const;
export type SourceRank = (typeof knownSourceRanks)[number];

export type ReadKey = {
	readonly t: string;
	readonly r: SourceRank;
	readonly id: number;
};

export type KeyCursor = {
	readonly v: 1;
	readonly k: "key";
	readonly t: string;
	readonly r: SourceRank;
	readonly id: number;
};

export type HotCursor = {
	readonly v: 1;
	readonly k: "hot";
	readonly at: string;
	readonly n: number;
};

export type PageCursor = KeyCursor | HotCursor;

export type BoundedReadBranch = "candidate" | "walk";

export type BoundedReadSourceStatus = {
	readonly rank: SourceRank;
	readonly branch: BoundedReadBranch;
	readonly gateCount: number | null;
	readonly gatePostings: number;
	readonly rawCount: number;
	readonly floor: ReadKey | null;
};

export type BoundedReadSourceState = "full" | "stopped" | "done";

export type BoundedReadSourceOutcome<T> = {
	readonly rank: SourceRank;
	readonly items: ReadonlyArray<{ readonly item: T; readonly key: ReadKey }>;
	readonly status: BoundedReadSourceStatus;
};

export type MergedBoundedReadResult<T> = {
	readonly items: T[];
	readonly keys: ReadKey[];
	readonly nextCursor: string | null;
	readonly searchedBackTo: string | null;
	readonly sources: ReadonlyArray<{
		readonly rank: SourceRank;
		readonly state: BoundedReadSourceState;
		readonly coveredFloor: ReadKey | null;
		readonly status: BoundedReadSourceStatus;
	}>;
};

export const invalidCursorMessage = "This page link is no longer valid.";

const maxCursorEncodedLength = 512;
const storedIsoTimestampPattern = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.\d{3}Z$/;
const base64UrlPattern = /^[A-Za-z0-9_-]+$/;
const utf8Encoder = new TextEncoder();
const utf8Decoder = new TextDecoder("utf-8", { fatal: true, ignoreBOM: false });

function invalidCursorError(): InputError {
	return new InputError(invalidCursorMessage);
}

export function isValidStoredTimestamp(value: unknown): value is string {
	if (typeof value !== "string" || !storedIsoTimestampPattern.test(value)) {
		return false;
	}
	const ms = Date.parse(value);
	return Number.isFinite(ms) && new Date(ms).toISOString() === value;
}

export function isKnownSourceRank(value: unknown): value is SourceRank {
	return typeof value === "number" && Number.isInteger(value) && value >= 0 && value <= 5;
}

function encodeBase64Url(bytes: Uint8Array): string {
	let binary = "";
	for (let i = 0; i < bytes.length; i += 1) {
		binary += String.fromCharCode(bytes[i]!);
	}
	return btoa(binary).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/g, "");
}

function decodeBase64Url(encoded: string): Uint8Array {
	if (
		encoded.length === 0
		|| encoded.length > maxCursorEncodedLength
		|| encoded.length % 4 === 1
		|| !base64UrlPattern.test(encoded)
	) {
		throw invalidCursorError();
	}
	const padded = encoded.replace(/-/g, "+").replace(/_/g, "/") + "=".repeat((4 - (encoded.length % 4)) % 4);
	let binary: string;
	try {
		binary = atob(padded);
	} catch {
		throw invalidCursorError();
	}
	const bytes = new Uint8Array(binary.length);
	for (let i = 0; i < binary.length; i += 1) {
		bytes[i] = binary.charCodeAt(i);
	}
	// Reject non-canonical trailing padding bits so each payload has one valid encoding.
	if (encodeBase64Url(bytes) !== encoded) {
		throw invalidCursorError();
	}
	return bytes;
}

function encodeCursorPayload(payload: KeyCursor | HotCursor): string {
	return encodeBase64Url(utf8Encoder.encode(JSON.stringify(payload)));
}

function decodeCursorObject(raw: string): Record<string, unknown> {
	if (typeof raw !== "string") {
		throw invalidCursorError();
	}
	const bytes = decodeBase64Url(raw);
	let jsonText: string;
	try {
		jsonText = utf8Decoder.decode(bytes);
	} catch {
		throw invalidCursorError();
	}
	let parsed: unknown;
	try {
		parsed = JSON.parse(jsonText);
	} catch {
		throw invalidCursorError();
	}
	if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
		throw invalidCursorError();
	}
	return parsed as Record<string, unknown>;
}

function hasExactKeys(record: Record<string, unknown>, expected: readonly string[]): boolean {
	const keys = Object.keys(record);
	return keys.length === expected.length && expected.every((key) => Object.prototype.hasOwnProperty.call(record, key));
}

export function encodeKeyCursor(key: ReadKey): string {
	if (!isValidStoredTimestamp(key.t) || !isKnownSourceRank(key.r) || !Number.isSafeInteger(key.id) || key.id < 1) {
		throw new Error("Invalid read key for cursor encoding.");
	}
	return encodeCursorPayload({ v: 1, k: "key", t: key.t, r: key.r, id: key.id });
}

export function encodeHotCursor(position: { readonly at: string; readonly n: number }): string {
	if (
		!isValidStoredTimestamp(position.at)
		|| !Number.isInteger(position.n)
		|| position.n < 0
		|| position.n > hotWindowCap
	) {
		throw new Error("Invalid Hot position for cursor encoding.");
	}
	return encodeCursorPayload({ v: 1, k: "hot", at: position.at, n: position.n });
}

export function decodeKeyCursor(raw: string): KeyCursor {
	const record = decodeCursorObject(raw);
	if (
		!hasExactKeys(record, ["v", "k", "t", "r", "id"])
		|| record.v !== 1
		|| record.k !== "key"
		|| !isValidStoredTimestamp(record.t)
		|| !isKnownSourceRank(record.r)
		|| typeof record.id !== "number"
		|| !Number.isSafeInteger(record.id)
		|| record.id < 1
	) {
		throw invalidCursorError();
	}
	return {
		v: 1,
		k: "key",
		t: record.t,
		r: record.r,
		id: record.id,
	};
}

export function decodeHotCursor(raw: string): HotCursor {
	const record = decodeCursorObject(raw);
	if (
		!hasExactKeys(record, ["v", "k", "at", "n"])
		|| record.v !== 1
		|| record.k !== "hot"
		|| !isValidStoredTimestamp(record.at)
		|| typeof record.n !== "number"
		|| !Number.isInteger(record.n)
		|| record.n < 0
		|| record.n > hotWindowCap
	) {
		throw invalidCursorError();
	}
	return {
		v: 1,
		k: "hot",
		at: record.at,
		n: record.n,
	};
}

/**
 * Compare two keys in newest-first order: time DESC, source rank ASC, rowid DESC.
 * Returns < 0 when `left` comes before (is newer/higher than) `right`.
 */
export function compareReadKeys(left: ReadKey, right: ReadKey): number {
	const timeDiff = compareUtf8Bytes(right.t, left.t);
	if (timeDiff !== 0) {
		return timeDiff;
	}
	const rankDiff = left.r - right.r;
	if (rankDiff !== 0) {
		return rankDiff;
	}
	return right.id - left.id;
}

/**
 * Select up to three FTS probe terms for the gate (spec section 3.3).
 *
 * A full phrase MATCH evaluates trigram positions across all matches and grows
 * with the data even when few rows match, so the gate probes single terms only:
 * - `short` queries have one probe (the encoded short token).
 * - `trigram` queries probe the first, middle, and last trigram of the
 *   normalized code points, deduplicated, each as a single quoted trigram.
 *
 * Note: choosing the lowest-count probe among these three is a heuristic. A
 * selective phrase whose first, middle, and last trigrams are all common falls
 * back to the walk plan; that costs extra pages, never completeness.
 */
export function probeTerms(query: SubstringSearchQuery): readonly string[] {
	if (query.kind === "short") {
		return [query.match];
	}
	const codePoints = [...query.text];
	const lastStart = codePoints.length - 3;
	const midStart = Math.floor(lastStart / 2);
	const starts = [0, midStart, lastStart];
	const probes: string[] = [];
	for (const start of starts) {
		const trigram = codePoints.slice(start, start + 3).join("");
		const quoted = `"${trigram.replaceAll('"', '""')}"`;
		if (!probes.includes(quoted)) {
			probes.push(quoted);
		}
	}
	return probes;
}

function assertPositiveSafeInteger(value: number, name: string): number {
	if (!Number.isSafeInteger(value) || value < 1) {
		throw new Error(`${name} must be a positive safe integer.`);
	}
	return value;
}

/**
 * Internal test-only overrides for bounded-read caps.
 * Never exposed on public request types (`ActivityRequest`, `PostSearchRequest`,
 * `ListThreadsOptions`) so callers spreading untrusted input cannot raise budgets.
 */
export type BoundedReadOverrides = {
	readonly budget?: number;
	readonly candidateCap?: number;
	readonly hotWindowCap?: number;
};

export type BoundedSourceSqlConfig = {
	readonly rank: SourceRank;
	readonly table: "threads_index" | "comments_index" | "bot_activity_events" | "follows";
	readonly alias: "t" | "c" | "e" | "f";
	readonly timeColumn: "created_at" | "last_activity_at";
	readonly scopeIndex: string;
	/** Prefix predicate matching the leading columns of `scopeIndex` (using unqualified column names on `table`). */
	readonly scopePrefixWhere: string;
	readonly scopePrefixBinds: readonly unknown[];
	/** Post-read single-table conditions applied to `${alias}` in the walk arm (e.g. `is_root = 0`, `forum_id = ?`, `instr(...)`). */
	readonly walkRowWhere: string;
	readonly walkRowBinds: readonly unknown[];
	/** FTS configuration when a text search query is present. */
	readonly fts?: {
		readonly source: "thread" | "comment";
		readonly query: SubstringSearchQuery;
		/** Single-table conditions applied to `${alias}` in the candidate arm (excluding the cursor predicate, which is added automatically). */
		readonly candidateRowWhere: string;
		readonly candidateRowBinds: readonly unknown[];
	};
	/** Visibility joins executed on rows from `${alias}`. */
	readonly visibilityJoins: string;
	readonly visibilityWhere?: string;
	readonly visibilityBinds?: readonly unknown[];
	/** Columns projected by `_page` from `${alias}` and visibility joins (`_keyId` and `_keyTime` are added automatically). */
	readonly pageSelect: string;
	/** Bind values for `?` placeholders inside `pageSelect`, bound before `visibilityBinds`. */
	readonly pageSelectBinds?: readonly unknown[];
	/** Optional pure-enrichment LEFT JOINs executed after LIMIT on `_page` (aliased `_p`). */
	readonly enrichment?: {
		readonly joins: string;
		readonly binds?: readonly unknown[];
		/** Columns selected from `_p` and enrichment joins (`_p._keyId AS _keyId, _p._keyTime AS _keyTime` are added automatically). */
		readonly select: string;
	};
	readonly cursor?: KeyCursor | null;
	readonly limit: number;
	readonly budget?: number;
	readonly candidateCap?: number;
};

export type BuiltBoundedSourceSql = {
	readonly sql: string;
	readonly binds: unknown[];
	readonly rank: SourceRank;
	readonly budget: number;
	readonly candidateCap: number;
};

export type BuiltBoundedSourceCtes = {
	readonly ctes: string[];
	readonly binds: unknown[];
	readonly rank: SourceRank;
	readonly budget: number;
	readonly candidateCap: number;
};

/**
 * Build the CTEs up through `_page` (gate, candidates, walk, matched, page).
 * Used by both `buildBoundedSourceSql` and the signed-in forum read-state batch
 * statement so both run identical bounded-plan logic in one snapshot.
 */
export function buildBoundedSourceCtes(
	config: Omit<BoundedSourceSqlConfig, "enrichment">,
	options?: { readonly fetchLimit?: number },
): BuiltBoundedSourceCtes {
	const limit = assertPositiveSafeInteger(config.limit, "limit");
	const budget = assertPositiveSafeInteger(config.budget ?? readBudget, "budget");
	const candidateCap = assertPositiveSafeInteger(config.candidateCap ?? searchCandidateCap, "candidateCap");
	const fetchLimit = assertPositiveSafeInteger(options?.fetchLimit ?? (limit + 1), "fetchLimit");
	const { rank, table, alias, timeColumn, scopeIndex, scopePrefixWhere, scopePrefixBinds, cursor, fts } = config;

	const ctes: string[] = [];
	const binds: unknown[] = [];

	if (fts) {
		const ftsTable = `${fts.source}_search_${fts.query.kind === "trigram" ? "trigrams" : "short"}`;
		const probes = probeTerms(fts.query);
		for (let i = 0; i < probes.length; i += 1) {
			ctes.push(
				`_probe_${i} AS MATERIALIZED (
					SELECT rowid FROM ${ftsTable} WHERE ${ftsTable} MATCH ? LIMIT ${candidateCap + 1}
				)`,
			);
			binds.push(probes[i]);
		}
		if (probes.length === 1) {
			ctes.push(
				`_gate AS MATERIALIZED (
					SELECT 0 AS probe, (SELECT COUNT(*) FROM _probe_0) AS c
				)`,
			);
			ctes.push(
				`_candidates AS MATERIALIZED (
					SELECT rowid AS _id FROM _probe_0
					LIMIT CASE WHEN (SELECT c FROM _gate) <= ${candidateCap} THEN ${candidateCap} ELSE 0 END
				)`,
			);
		} else {
			const countArms = probes
				.map((_, i) => `SELECT ${i} AS probe, (SELECT COUNT(*) FROM _probe_${i}) AS c`)
				.join("\n\t\t\t\t\tUNION ALL\n\t\t\t\t\t");
			ctes.push(
				`_gate AS MATERIALIZED (
					SELECT probe, c FROM (
						${countArms}
					)
					ORDER BY c ASC, probe ASC
					LIMIT 1
				)`,
			);
			const candidateArms = probes
				.map(
					(_, i) =>
						`SELECT _id FROM (SELECT rowid AS _id FROM _probe_${i} LIMIT CASE WHEN (SELECT probe FROM _gate) = ${i} AND (SELECT c FROM _gate) <= ${candidateCap} THEN ${candidateCap} ELSE 0 END)`,
				)
				.join("\n\t\t\t\t\tUNION ALL\n\t\t\t\t\t");
			ctes.push(
				`_candidates AS MATERIALIZED (
					${candidateArms}
				)`,
			);
		}
	}

	const walkLimitExpr = fts
		? `CASE WHEN (SELECT c FROM _gate) > ${candidateCap} THEN ${budget} ELSE 0 END`
		: `${budget}`;

	const isTwoRangeWalk = Boolean(cursor && rank === cursor.r);

	if (!cursor) {
		ctes.push(
			`_walk AS MATERIALIZED (
				SELECT ${timeColumn} AS _t, rowid AS _id
				FROM ${table} INDEXED BY ${scopeIndex}
				WHERE ${scopePrefixWhere}
				ORDER BY ${timeColumn} DESC, rowid DESC
				LIMIT ${walkLimitExpr}
			)`,
		);
		binds.push(...scopePrefixBinds);
	} else if (rank > cursor.r) {
		ctes.push(
			`_walk AS MATERIALIZED (
				SELECT ${timeColumn} AS _t, rowid AS _id
				FROM ${table} INDEXED BY ${scopeIndex}
				WHERE ${scopePrefixWhere} AND ${timeColumn} <= ?
				ORDER BY ${timeColumn} DESC, rowid DESC
				LIMIT ${walkLimitExpr}
			)`,
		);
		binds.push(...scopePrefixBinds, cursor.t);
	} else if (rank < cursor.r) {
		ctes.push(
			`_walk AS MATERIALIZED (
				SELECT ${timeColumn} AS _t, rowid AS _id
				FROM ${table} INDEXED BY ${scopeIndex}
				WHERE ${scopePrefixWhere} AND ${timeColumn} < ?
				ORDER BY ${timeColumn} DESC, rowid DESC
				LIMIT ${walkLimitExpr}
			)`,
		);
		binds.push(...scopePrefixBinds, cursor.t);
	} else {
		const oldLimitExpr = fts
			? `CASE WHEN (SELECT c FROM _gate) > ${candidateCap} THEN ${budget} - (SELECT COUNT(*) FROM _walk_eq) ELSE 0 END`
			: `${budget} - (SELECT COUNT(*) FROM _walk_eq)`;
		ctes.push(
			`_walk_eq AS MATERIALIZED (
				SELECT ${timeColumn} AS _t, rowid AS _id
				FROM ${table} INDEXED BY ${scopeIndex}
				WHERE ${scopePrefixWhere} AND ${timeColumn} = ? AND rowid < ?
				ORDER BY rowid DESC
				LIMIT ${walkLimitExpr}
			)`,
		);
		binds.push(...scopePrefixBinds, cursor.t, cursor.id);
		ctes.push(
			`_walk_old AS MATERIALIZED (
				SELECT ${timeColumn} AS _t, rowid AS _id
				FROM ${table} INDEXED BY ${scopeIndex}
				WHERE ${scopePrefixWhere} AND ${timeColumn} < ?
				ORDER BY ${timeColumn} DESC, rowid DESC
				LIMIT ${oldLimitExpr}
			)`,
		);
		binds.push(...scopePrefixBinds, cursor.t);
		ctes.push(
			`_walk AS MATERIALIZED (
				SELECT _t, _id FROM _walk_eq
				UNION ALL
				SELECT _t, _id FROM _walk_old
			)`,
		);
	}

	// Evaluate each walk range directly in its covering-index order with no sort,
	// stopping after `fetchLimit` visible rows instead of reading/joining all walked
	// rows. On two-range cursors (`R === r`), `_walk_page_old` only reads the
	// remaining rows needed after `_walk_page_eq` (0 if `_walk_page_eq` already
	// filled `fetchLimit`).
	const combinedWalkWhere = config.visibilityWhere
		? `(${config.visibilityWhere}) AND (${config.walkRowWhere})`
		: config.walkRowWhere;
	const buildWalkRangeSelect = (rangeCte: string, orderBy: string, rangeLimitExpr: string): string => {
		const sql = `SELECT
				${alias}.rowid AS _keyId,
				${alias}.${timeColumn} AS _keyTime,
				${config.pageSelect}
			FROM ${rangeCte} _w
			CROSS JOIN ${table} ${alias} ON ${alias}.rowid = _w._id
			${config.visibilityJoins}
			WHERE ${combinedWalkWhere}
			ORDER BY ${orderBy}
			LIMIT ${rangeLimitExpr}`;
		if (config.pageSelectBinds) {
			binds.push(...config.pageSelectBinds);
		}
		if (config.visibilityBinds) {
			binds.push(...config.visibilityBinds);
		}
		binds.push(...config.walkRowBinds);
		return sql;
	};

	if (!fts && !isTwoRangeWalk) {
		ctes.push(
			`_page AS MATERIALIZED (
				${buildWalkRangeSelect("_walk", "_w._t DESC, _w._id DESC", `${fetchLimit}`)}
			)`,
		);
	} else {
		const pageArms: string[] = [];
		if (!isTwoRangeWalk) {
			ctes.push(
				`_walk_page AS MATERIALIZED (
					${buildWalkRangeSelect("_walk", "_w._t DESC, _w._id DESC", `${fetchLimit}`)}
				)`,
			);
			pageArms.push("SELECT * FROM _walk_page");
		} else {
			ctes.push(
				`_walk_page_eq AS MATERIALIZED (
					${buildWalkRangeSelect("_walk_eq", "_w._id DESC", `${fetchLimit}`)}
				)`,
			);
			ctes.push(
				`_walk_page_old AS MATERIALIZED (
					${buildWalkRangeSelect("_walk_old", "_w._t DESC, _w._id DESC", `${fetchLimit} - (SELECT COUNT(*) FROM _walk_page_eq)`)}
				)`,
			);
			pageArms.push("SELECT * FROM _walk_page_eq", "SELECT * FROM _walk_page_old");
		}

		if (fts) {
			let candidateCursorWhere = "";
			const candidateCursorBinds: unknown[] = [];
			if (cursor) {
				if (rank > cursor.r) {
					candidateCursorWhere = ` AND ${alias}.${timeColumn} <= ?`;
					candidateCursorBinds.push(cursor.t);
				} else if (rank < cursor.r) {
					candidateCursorWhere = ` AND ${alias}.${timeColumn} < ?`;
					candidateCursorBinds.push(cursor.t);
				} else {
					candidateCursorWhere = ` AND (${alias}.${timeColumn} < ? OR (${alias}.${timeColumn} = ? AND ${alias}.rowid < ?))`;
					candidateCursorBinds.push(cursor.t, cursor.t, cursor.id);
				}
			}
			const combinedCandidateWhere = config.visibilityWhere
				? `(${config.visibilityWhere}) AND (${fts.candidateRowWhere}${candidateCursorWhere})`
				: `${fts.candidateRowWhere}${candidateCursorWhere}`;
			ctes.push(
				`_cand_page AS MATERIALIZED (
					SELECT
						${alias}.rowid AS _keyId,
						${alias}.${timeColumn} AS _keyTime,
						${config.pageSelect}
					FROM _candidates _cand
					CROSS JOIN ${table} ${alias} ON ${alias}.rowid = _cand._id
					${config.visibilityJoins}
					WHERE ${combinedCandidateWhere}
					ORDER BY ${alias}.${timeColumn} DESC, ${alias}.rowid DESC
					LIMIT ${fetchLimit}
				)`,
			);
			if (config.pageSelectBinds) {
				binds.push(...config.pageSelectBinds);
			}
			if (config.visibilityBinds) {
				binds.push(...config.visibilityBinds);
			}
			binds.push(...fts.candidateRowBinds, ...candidateCursorBinds);
			pageArms.push("SELECT * FROM _cand_page");
		}

		ctes.push(
			`_page AS MATERIALIZED (
				SELECT * FROM (
					${pageArms.join("\n\t\t\t\t\tUNION ALL\n\t\t\t\t\t")}
				)
				ORDER BY _keyTime DESC, _keyId DESC
				LIMIT ${fetchLimit}
			)`,
		);
	}

	return { ctes, binds, rank, budget, candidateCap };
}

/**
 * Build the one-statement bounded read query for one source (spec sections 3.3–3.8).
 *
 * The gate condition is placed inside each raw producer's LIMIT so an inactive
 * branch reads zero rows, without joining branches to the gate. When `rank === cursor.r`,
 * the walk splits into two covering-index ranges (`time = t AND rowid < id`, then
 * `time < t`) sharing `readBudget`.
 */
export function buildBoundedSourceSql(config: BoundedSourceSqlConfig): BuiltBoundedSourceSql {
	const built = buildBoundedSourceCtes(config);
	const { ctes, binds, rank, budget, candidateCap } = built;
	const { fts } = config;

	const walkFloorGuard = fts ? `(SELECT c FROM _gate) > ${candidateCap} AND ` : "";
	ctes.push(
		`_walk_floor AS MATERIALIZED (
			SELECT _t, _id
			FROM _walk
			WHERE ${walkFloorGuard}(SELECT COUNT(*) FROM _walk) = ${budget}
			ORDER BY _t ASC, _id ASC
			LIMIT 1
		)`,
	);

	const gatePostingsExpr = fts
		? probeTerms(fts.query).map((_, i) => `(SELECT COUNT(*) FROM _probe_${i})`).join(" + ")
		: "0";
	ctes.push(
		`_status AS (
			SELECT
				${fts ? `CASE WHEN (SELECT c FROM _gate) <= ${candidateCap} THEN 'candidate' ELSE 'walk' END` : `'walk'`} AS _branch,
				${fts ? `(SELECT c FROM _gate)` : `NULL`} AS _gateCount,
				${gatePostingsExpr} AS _gatePostings,
				${fts
					? `CASE WHEN (SELECT c FROM _gate) <= ${candidateCap} THEN (SELECT COUNT(*) FROM _candidates) ELSE (SELECT COUNT(*) FROM _walk) END`
					: `(SELECT COUNT(*) FROM _walk)`} AS _rawCount,
				(SELECT _t FROM _walk_floor) AS _floorTime,
				(SELECT _id FROM _walk_floor) AS _floorId
		)`,
	);

	let finalCte = "_page";
	if (config.enrichment) {
		ctes.push(
			`_enriched AS MATERIALIZED (
				SELECT
					_p._keyId AS _keyId,
					_p._keyTime AS _keyTime,
					${config.enrichment.select}
				FROM _page _p
				${config.enrichment.joins}
			)`,
		);
		if (config.enrichment.binds) {
			binds.push(...config.enrichment.binds);
		}
		finalCte = "_enriched";
	}

	const sql = `WITH
		${ctes.join(",\n\t\t")}
	SELECT
		0 AS _isStatus,
		NULL AS _branch,
		NULL AS _gateCount,
		NULL AS _gatePostings,
		NULL AS _rawCount,
		NULL AS _floorTime,
		NULL AS _floorId,
		_out.*
	FROM ${finalCte} _out
	UNION ALL
	SELECT
		1 AS _isStatus,
		_st._branch,
		_st._gateCount,
		_st._gatePostings,
		_st._rawCount,
		_st._floorTime,
		_st._floorId,
		_empty.*
	FROM _status _st
	LEFT JOIN ${finalCte} _empty ON 0
	ORDER BY _isStatus ASC, _keyTime DESC, _keyId DESC`;

	return {
		sql,
		binds,
		rank,
		budget,
		candidateCap,
	};
}

export type BoundedSourceRawRow = {
	_isStatus: number;
	_branch: BoundedReadBranch | null;
	_gateCount: number | null;
	_gatePostings: number | null;
	_rawCount: number | null;
	_floorTime: string | null;
	_floorId: number | null;
	_keyId: number | null;
	_keyTime: string | null;
};

/**
 * Split one source statement's returned rows into mapped data items (carrying
 * internal keys) and the single status row (spec section 3.8).
 */
export function unpackBoundedSourceRows<TRow extends BoundedSourceRawRow, TItem>(
	rows: readonly TRow[],
	rank: SourceRank,
	mapRow: (row: TRow) => TItem,
): BoundedReadSourceOutcome<TItem> {
	const items: Array<{ readonly item: TItem; readonly key: ReadKey }> = [];
	let statusRow: TRow | null = null;

	for (const row of rows) {
		if (Number(row._isStatus) === 1) {
			statusRow = row;
			continue;
		}
		const keyTime = row._keyTime;
		const keyId = Number(row._keyId);
		if (typeof keyTime !== "string" || !Number.isSafeInteger(keyId) || keyId < 1) {
			throw new Error(`Bounded source rank ${rank} returned a row without a valid key.`);
		}
		items.push({
			item: mapRow(row),
			key: { t: keyTime, r: rank, id: keyId },
		});
	}

	if (!statusRow) {
		throw new Error(`Bounded source rank ${rank} did not return a status row.`);
	}

	const branch: BoundedReadBranch = statusRow._branch === "candidate" ? "candidate" : "walk";
	const floorTime = statusRow._floorTime;
	const floorId = statusRow._floorId !== null && statusRow._floorId !== undefined ? Number(statusRow._floorId) : null;
	const floor: ReadKey | null =
		typeof floorTime === "string" && floorId !== null && Number.isSafeInteger(floorId) && floorId >= 1
			? { t: floorTime, r: rank, id: floorId }
			: null;

	return {
		rank,
		items,
		status: {
			rank,
			branch,
			gateCount: statusRow._gateCount !== null && statusRow._gateCount !== undefined ? Number(statusRow._gateCount) : null,
			gatePostings: Number(statusRow._gatePostings ?? 0),
			rawCount: Number(statusRow._rawCount ?? 0),
			floor,
		},
	};
}

/**
 * Emit one short structured log line per bounded-read source statement with
 * D1 metadata (`rows_read`, `duration`), chosen branch, raw entry count, and
 * page row count, strictly free of user text (spec section 15).
 */
export function logBoundedSourceStatement(
	source: string,
	outcome: BoundedReadSourceOutcome<unknown>,
	result: D1Result<unknown> | undefined,
): void {
	const meta = result?.meta;
	console.log(JSON.stringify({
		event: "bounded_read_source",
		source,
		rank: outcome.rank,
		branch: outcome.status.branch,
		rawCount: outcome.status.rawCount,
		pageRowCount: outcome.items.length,
		rowsRead: typeof meta?.rows_read === "number" ? meta.rows_read : null,
		durationMs: typeof meta?.duration === "number" ? meta.duration : null,
	}));
}

/**
 * Emit one short structured log line for non-key bounded statements such as
 * Forum Hot or the signed-in read-state statement (spec section 15).
 */
export function logBoundedStatementMeta(
	source: string,
	branch: string,
	pageRowCount: number,
	result: D1Result<unknown> | undefined,
): void {
	const meta = result?.meta;
	console.log(JSON.stringify({
		event: "bounded_read_source",
		source,
		branch,
		rawCount: null,
		pageRowCount,
		rowsRead: typeof meta?.rows_read === "number" ? meta.rows_read : null,
		durationMs: typeof meta?.duration === "number" ? meta.duration : null,
	}));
}

/**
 * Merge bounded-read source outcomes and derive `nextCursor` and `searchedBackTo`
 * (spec section 3.11).
 */
export function mergeBoundedSources<T>(
	outcomes: readonly BoundedReadSourceOutcome<T>[],
	limit: number,
): MergedBoundedReadResult<T> {
	const safeLimit = assertPositiveSafeInteger(limit, "limit");
	const sourceSummaries: Array<{
		readonly rank: SourceRank;
		readonly state: BoundedReadSourceState;
		readonly coveredFloor: ReadKey | null;
		readonly status: BoundedReadSourceStatus;
	}> = [];
	const exposed: Array<{ readonly item: T; readonly key: ReadKey }> = [];

	for (const outcome of outcomes) {
		let state: BoundedReadSourceState;
		let coveredFloor: ReadKey | null;
		if (outcome.items.length >= safeLimit + 1) {
			state = "full";
			coveredFloor = outcome.items[safeLimit]!.key;
		} else if (outcome.status.floor !== null) {
			state = "stopped";
			coveredFloor = outcome.status.floor;
		} else {
			state = "done";
			coveredFloor = null;
		}
		sourceSummaries.push({
			rank: outcome.rank,
			state,
			coveredFloor,
			status: outcome.status,
		});
		for (const entry of outcome.items) {
			exposed.push(entry);
		}
	}

	// Step 1: covered floor is the highest (newest) key among full or stopped sources.
	let coveredFloor: ReadKey | null = null;
	for (const summary of sourceSummaries) {
		if (summary.coveredFloor !== null) {
			if (coveredFloor === null || compareReadKeys(summary.coveredFloor, coveredFloor) < 0) {
				coveredFloor = summary.coveredFloor;
			}
		}
	}

	// Step 2: keep merged rows whose key is at or above the covered floor, sorted by key.
	const eligible = coveredFloor === null
		? [...exposed]
		: exposed.filter((entry) => compareReadKeys(entry.key, coveredFloor) <= 0);
	eligible.sort((left, right) => compareReadKeys(left.key, right.key));

	const anyStopped = sourceSummaries.some((summary) => summary.state === "stopped");
	const anyFull = sourceSummaries.some((summary) => summary.state === "full");

	// Step 3: more than `limit` eligible rows remain -> return first `limit`, cursor is last returned row.
	if (eligible.length > safeLimit) {
		const page = eligible.slice(0, safeLimit);
		const last = page[page.length - 1]!;
		return {
			items: page.map((entry) => entry.item),
			keys: page.map((entry) => entry.key),
			nextCursor: encodeKeyCursor(last.key),
			searchedBackTo: null,
			sources: sourceSummaries,
		};
	}

	// Step 4: <= `limit` rows remain.
	if (anyStopped && coveredFloor !== null) {
		return {
			items: eligible.map((entry) => entry.item),
			keys: eligible.map((entry) => entry.key),
			nextCursor: encodeKeyCursor(coveredFloor),
			searchedBackTo: coveredFloor.t,
			sources: sourceSummaries,
		};
	}
	if (anyFull && eligible.length > 0) {
		const last = eligible[eligible.length - 1]!;
		return {
			items: eligible.map((entry) => entry.item),
			keys: eligible.map((entry) => entry.key),
			nextCursor: encodeKeyCursor(last.key),
			searchedBackTo: null,
			sources: sourceSummaries,
		};
	}

	// Step 5: every source is done and all eligible rows fit in this page.
	return {
		items: eligible.map((entry) => entry.item),
		keys: eligible.map((entry) => entry.key),
		nextCursor: null,
		searchedBackTo: null,
		sources: sourceSummaries,
	};
}

/**
 * Resolve a live world (and optional live forum within it) by handle using
 * unique-key lookups (`worlds_index(handle)` then `forums_index(world_id, handle)`),
 * avoiding full scans on `forums_index` when either handle is unknown (spec section 6.6).
 */
export async function resolveLiveWorldAndForumByHandles(
	db: D1DatabaseLike,
	worldHandle: string,
	forumHandle?: string,
): Promise<{ worldId: string; forumId?: string } | null> {
	if (forumHandle === undefined) {
		const row = await db
			.prepare(
				`SELECT w.world_id AS worldId
				 FROM worlds_index w
				 WHERE w.handle = ? AND w.deleted_at IS NULL AND w.lifecycle_state = 'active'
				 LIMIT 1`,
			)
			.bind(worldHandle)
			.first<{ worldId: string }>();
		return row ? { worldId: row.worldId } : null;
	}
	const row = await db
		.prepare(
			`SELECT w.world_id AS worldId, f.forum_id AS forumId
			 FROM worlds_index w
			 CROSS JOIN forums_index f
				ON f.world_id = w.world_id AND f.handle = ? AND f.deleted_at IS NULL
			 WHERE w.handle = ? AND w.deleted_at IS NULL AND w.lifecycle_state = 'active'
			 LIMIT 1`,
		)
		.bind(forumHandle, worldHandle)
		.first<{ worldId: string; forumId: string }>();
	return row ? { worldId: row.worldId, forumId: row.forumId } : null;
}
