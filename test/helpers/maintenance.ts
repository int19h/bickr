import type { D1DatabaseLike } from '@bickr/shared/storage';

/**
 * Run `operation` with maintenance on, then put the maintenance row back as
 * it was, also when the operation fails.
 */
export async function duringMaintenance<T>(db: D1DatabaseLike, operation: () => Promise<T>): Promise<T> {
	const prior = await db.prepare('SELECT enabled, activated_at AS activatedAt, updated_at AS updatedAt FROM maintenance_control WHERE id = 1')
		.first<{ enabled: number; activatedAt: string | null; updatedAt: string }>();
	if (!prior) throw new Error('The test schema has no maintenance row.');
	const now = new Date().toISOString();
	await db.prepare('UPDATE maintenance_control SET enabled = 1, activated_at = ?, updated_at = ? WHERE id = 1').bind(now, now).run();
	try {
		return await operation();
	} finally {
		await db.prepare('UPDATE maintenance_control SET enabled = ?, activated_at = ?, updated_at = ? WHERE id = 1')
			.bind(prior.enabled, prior.activatedAt, prior.updatedAt).run();
	}
}
