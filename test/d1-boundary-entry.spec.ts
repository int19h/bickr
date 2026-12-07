import { env, runInDurableObject } from 'cloudflare:test';
import { describe, expect, it } from 'vitest';
import { d1OverloadBoundaryParts } from '@bickr/shared/d1-boundary';
import { UserBotsCoordinator } from '../workers/agent-runtime/src/coordinator';
import { testEnv } from './helpers/index-harness';

// Every Durable Object that receives the raw D1 binding puts it behind the
// overload boundary once, so the code below it sees typed overloads.
describe('D1 overload boundary at Durable Object entry points', () => {
	it('wraps the binding of the owner coordinator', () => {
		const state = { id: { toString: () => 'owner-object', name: 'usr_owner' }, storage: {} } as unknown as DurableObjectState;
		const coordinator = new UserBotsCoordinator(state, testEnv as unknown as ConstructorParameters<typeof UserBotsCoordinator>[1]);
		const parts = d1OverloadBoundaryParts((coordinator as unknown as { env: { BICKR_D1: object } }).env.BICKR_D1);
		expect(parts?.inner).toBe(testEnv.BICKR_D1);
	});

	it('wraps the binding of the participant runtime', async () => {
		const namespace = (env as unknown as { BOT_RUNTIME: DurableObjectNamespace }).BOT_RUNTIME;
		await runInDurableObject(namespace.get(namespace.idFromName('boundary-entry')), async (instance) => {
			expect(d1OverloadBoundaryParts((instance as unknown as { env: { BICKR_D1: object } }).env.BICKR_D1)).not.toBeNull();
		});
	});
});
