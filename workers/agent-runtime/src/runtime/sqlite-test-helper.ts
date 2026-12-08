/// <reference types="node" />

import { AgentLogStore } from './agent-log-store';
import { pendingOwnerNoticeSchema } from './pending-owner-notices';
import { DatabaseSync, type SQLInputValue } from 'node:sqlite';
import type { RuntimeEventsStorage } from './events';
import type { RuntimeStorage } from './message-store';

export type RuntimeTestStorage = RuntimeStorage & RuntimeEventsStorage & { database: DatabaseSync };

export function createRuntimeTestStorage(): RuntimeTestStorage {
	const database = new DatabaseSync(':memory:');
	database.exec(pendingOwnerNoticeSchema);
	database.exec(`
		CREATE TABLE events (
			seq INTEGER PRIMARY KEY AUTOINCREMENT,
			run_id TEXT NOT NULL,
			type TEXT NOT NULL,
			payload_json TEXT NOT NULL,
			token_estimate INTEGER NOT NULL,
			compacted_by INTEGER,
			created_at TEXT NOT NULL
		);
		CREATE TABLE runtime_state (
			key TEXT PRIMARY KEY,
			value_json TEXT NOT NULL
		);
		CREATE TABLE injections (
			id TEXT PRIMARY KEY,
			text TEXT NOT NULL,
			kind TEXT NOT NULL DEFAULT 'manual',
			source_id TEXT,
			spotlight_id TEXT,
			created_at TEXT NOT NULL,
			consumed_at TEXT
		);
		CREATE TABLE erased_spotlights (
			spotlight_id TEXT PRIMARY KEY,
			injection_id TEXT NOT NULL,
			created_at TEXT NOT NULL,
			disposition TEXT NOT NULL CHECK (disposition IN ('read', 'cancelled'))
		);
		CREATE TABLE loop_messages (
			seq INTEGER PRIMARY KEY AUTOINCREMENT,
			position INTEGER NOT NULL,
			run_id TEXT NOT NULL,
			role TEXT NOT NULL,
			message_json TEXT NOT NULL,
			tool_result_view_json TEXT,
			tool_result_view_version INTEGER,
			origin TEXT NOT NULL,
			status TEXT,
			token_estimate INTEGER NOT NULL,
			stream_seq INTEGER,
			display_event_seq INTEGER,
			compacted_by INTEGER,
			deleted_at TEXT,
			ledger_pruned_at TEXT,
			created_at TEXT NOT NULL
		);
		CREATE TABLE loop_message_logs (
			id INTEGER PRIMARY KEY AUTOINCREMENT,
			message_seq INTEGER NOT NULL,
			kind TEXT NOT NULL,
			encoding TEXT NOT NULL,
			base_log_id INTEGER,
			prefix_length INTEGER,
			text_length INTEGER NOT NULL,
			chunk_count INTEGER NOT NULL,
			created_at TEXT NOT NULL
		);
		CREATE TABLE loop_message_log_chunks (
			log_id INTEGER NOT NULL,
			chunk_index INTEGER NOT NULL,
			text TEXT NOT NULL,
			PRIMARY KEY (log_id, chunk_index)
		);
		CREATE INDEX loop_messages_diagnostic_retention
			ON loop_messages (origin, seq DESC);
		CREATE INDEX loop_messages_retention
			ON loop_messages (created_at, seq);
		CREATE INDEX IF NOT EXISTS loop_messages_active ON loop_messages (compacted_by, position, seq);
		CREATE INDEX IF NOT EXISTS loop_messages_visible ON loop_messages (deleted_at, compacted_by, position, seq);
		CREATE INDEX loop_message_logs_message
			ON loop_message_logs (message_seq, id);
	`);

	const sql = {
		exec<T>(query: string, ...bindings: unknown[]) {
			const rows = database.prepare(query).all(...(bindings as SQLInputValue[])) as T[];
			return {
				one: (): T => {
					if (rows.length !== 1) {
						throw new Error(`Expected exactly one SQLite row, received ${rows.length}.`);
					}
					return rows[0] as T;
				},
				toArray: (): T[] => rows,
			};
		},
	};

	const storage = {
		database,
		sql: sql as RuntimeStorage['sql'],
		transactionSync<T>(closure: () => T): T {
			database.exec('SAVEPOINT runtime_test_transaction');
			try {
				const result = closure();
				database.exec('RELEASE runtime_test_transaction');
				return result;
			} catch (error) {
				database.exec('ROLLBACK TO runtime_test_transaction');
				database.exec('RELEASE runtime_test_transaction');
				throw error;
			}
		},
	};
	new AgentLogStore(storage).initialize();
	return storage;
}
