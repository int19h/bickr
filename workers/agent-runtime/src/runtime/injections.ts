import { RepositoryError } from '@bickr/shared/repository';
import type { InjectionMetadata, InjectionRow } from '../types';

export type PendingInjection = Pick<InjectionRow, 'id' | 'text'>;
export const injectionChunkCharacters = 64 * 1024;

/** Keep pending input in the injections table until history commits.
 * The existing retention rule removes consumed rows. */
export class RuntimeInjectionStore {
	private readonly storage: Pick<DurableObjectStorage, 'sql'>;
	constructor(storage: Pick<DurableObjectStorage, 'sql'>) { this.storage = storage; }

	/** Call in a transaction when the text needs several rows. */
	write(id: string, text: string, metadata: InjectionMetadata, now: string): void {
		const split = metadata.kind === 'spotlight' && text.length > injectionChunkCharacters;
		this.storage.sql.exec(
			`INSERT INTO injections (id, text, kind, source_id, spotlight_id, created_at, consumed_at)
			 VALUES (?, ?, ?, ?, ?, ?, NULL)`,
			id, split ? '' : text, metadata.kind ?? 'manual', metadata.sourceId ?? null, metadata.spotlightId ?? null, now,
		);
		if (!split) return;
		let offset = 0;
		for (let index = 0; offset < text.length; index++) {
			let end = Math.min(offset + injectionChunkCharacters, text.length);
			const unit = text.charCodeAt(end - 1);
			if (end < text.length && unit >= 0xd800 && unit <= 0xdbff) end -= 1;
			this.storage.sql.exec('INSERT INTO injection_text_chunks (injection_id, chunk_index, text) VALUES (?, ?, ?)', id, index, text.slice(offset, end));
			offset = end;
		}
	}

	pending(injectionIds?: readonly string[]): PendingInjection[] {
		const rows = injectionIds
			? [...new Set(injectionIds)].flatMap(id => this.storage.sql.exec<PendingInjection>(
				'SELECT id, text FROM injections WHERE consumed_at IS NULL AND id = ?', id,
			).toArray()) : this.storage.sql.exec<PendingInjection>(
			`SELECT id, text FROM injections WHERE consumed_at IS NULL AND kind != 'spotlight' ORDER BY created_at ASC, id ASC LIMIT 10`,
		).toArray();
		return rows.map(row => row.text ? row : { id: row.id, text: this.chunkedText(row.id) });
	}

	private chunkedText(id: string): string {
		const parts: string[] = [];
		for (;;) {
			const rows = this.storage.sql.exec<{ text: string }>(
				'SELECT text FROM injection_text_chunks WHERE injection_id = ? AND chunk_index >= ? ORDER BY chunk_index LIMIT 32', id, parts.length,
			).toArray();
			for (const row of rows) parts.push(row.text);
			if (rows.length < 32) return parts.join('');
		}
	}

	/** Call only inside the transaction that publishes these inputs to history. */
	acknowledge(injections: readonly PendingInjection[], now = new Date().toISOString()): void {
		for (const injection of injections) {
			this.storage.sql.exec('UPDATE injections SET consumed_at = ? WHERE id = ? AND consumed_at IS NULL', now, injection.id);
			if (this.storage.sql.exec<{ count: number }>('SELECT changes() AS count').one().count !== 1) {
				throw new RepositoryError('conflict', 'Pending input changed before the visit could receive it.', 409);
			}
		}
	}
}
