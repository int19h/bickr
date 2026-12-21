import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { RuntimeReadGate, type PanelReadKind, type PanelReadOutcome, type RuntimeReadGateHost } from './runtime-read-gate';

function host(run: RuntimeReadGateHost['run']): RuntimeReadGateHost {
	return { run, snapshotKey: () => '', isRunning: () => false };
}

async function advance(ms: number): Promise<void> {
	await vi.advanceTimersByTimeAsync(ms);
}

describe('read demands', () => {
	beforeEach(() => {
		vi.useFakeTimers({ now: Date.now() });
		vi.spyOn(Math, 'random').mockReturnValue(0);
	});

	afterEach(() => {
		vi.useRealTimers();
		vi.restoreAllMocks();
	});

	it('keeps two failed reads behind their own deadlines', async () => {
		const calls: PanelReadKind[] = [];
		const gate = new RuntimeReadGate(host(async (kind) => {
			calls.push(kind);
			return calls.length <= 6 ? 'retry' : 'ok';
		}));
		gate.setVisible(true);
		gate.setConnected(true);
		void gate.demandPage('now');
		gate.demandUsage();
		await advance(1_500);
		expect(calls).toEqual(['page', 'usage']);
		gate.dispose();
	});

	it('waits out continued failures and ignores a frame during the delay', async () => {
		const calls: PanelReadKind[] = [];
		const gate = new RuntimeReadGate(host(async (kind) => {
			calls.push(kind);
			return calls.filter((item) => item === kind).length <= 3 ? 'retry' : 'ok';
		}));
		gate.setVisible(true);
		gate.setConnected(true);
		void gate.demandPage('now');
		gate.demandUsage();
		await advance(1_500);
		expect(calls).toEqual(['page', 'usage']);
		void gate.demandPage('soon');
		void gate.demandPage('now');
		gate.setConnected(false);
		gate.setConnected(true);
		await advance(400);
		expect(calls).toEqual(['page', 'usage']);
		await advance(100);
		expect(calls).toEqual(['page', 'usage', 'page', 'usage']);
		await advance(3_999);
		expect(calls).toEqual(['page', 'usage', 'page', 'usage']);
		await advance(1);
		expect(calls).toEqual(['page', 'usage', 'page', 'usage', 'page', 'usage']);
		gate.dispose();
	});

	it('does not let a usage success shorten the page delay', async () => {
		const calls: PanelReadKind[] = [];
		const gate = new RuntimeReadGate(host(async (kind) => {
			calls.push(kind);
			return kind === 'page' ? 'retry' : 'ok';
		}));
		gate.setVisible(true);
		gate.setConnected(true);
		void gate.demandPage('now');
		gate.demandUsage();
		await advance(2_000);
		expect(calls).toEqual(['page', 'usage', 'page']);
		await advance(2_500);
		expect(calls).toEqual(['page', 'usage', 'page']);
		await advance(1_500);
		expect(calls).toEqual(['page', 'usage', 'page', 'page']);
		gate.dispose();
	});

	it('starts a recovered demand at the first delay again', async () => {
		const calls: string[] = [];
		let failPage = true;
		const gate = new RuntimeReadGate(host(async (kind) => {
			calls.push(kind);
			if (kind === 'page' && failPage) return 'retry';
			return 'ok';
		}));
		gate.setVisible(true);
		gate.setConnected(true);
		void gate.demandPage('now');
		await advance(1_999);
		expect(calls).toEqual(['page']);
		failPage = false;
		await advance(1);
		expect(calls).toEqual(['page', 'page']);
		failPage = true;
		void gate.demandPage('now');
		await advance(0);
		expect(calls).toEqual(['page', 'page', 'page']);
		await advance(1_500);
		expect(calls).toEqual(['page', 'page', 'page']);
		await advance(500);
		expect(calls).toEqual(['page', 'page', 'page', 'page']);
		gate.dispose();
	});

	it('runs a cancelled keyed read again when the panel returns', async () => {
		const calls: string[] = [];
		let finish: (outcome: PanelReadOutcome) => void = () => {};
		const gate = new RuntimeReadGate(host((kind) => {
			calls.push(kind);
			return new Promise((resolve) => { finish = resolve; });
		}));
		gate.setVisible(true);
		let settled = false;
		const pending = gate.demandKeyed('source', '7:run:1').then(() => { settled = true; });
		await advance(0);
		expect(calls).toEqual(['source']);
		gate.setVisible(false);
		finish('aborted');
		await advance(0);
		expect(settled).toBe(false);
		expect(calls).toEqual(['source']);
		gate.setVisible(true);
		await advance(0);
		expect(calls).toEqual(['source', 'source']);
		finish('ok');
		await pending;
		expect(settled).toBe(true);
		gate.dispose();
	});

	it('polls a disconnected page while usage keeps failing', async () => {
		const calls: PanelReadKind[] = [];
		const gate = new RuntimeReadGate({
			run: async (kind) => {
				calls.push(kind);
				return kind === 'usage' ? 'retry' : 'ok';
			},
			snapshotKey: () => 'visit',
			isRunning: () => true,
		});
		gate.setVisible(true);
		gate.setConnected(true);
		void gate.demandPage('now');
		gate.demandUsage();
		await advance(0);
		expect(calls).toEqual(['page', 'usage']);
		gate.setConnected(false);
		await advance(14_999);
		expect(calls.filter((kind) => kind === 'page')).toEqual(['page']);
		await advance(1);
		expect(calls.filter((kind) => kind === 'page')).toEqual(['page', 'page']);
		expect(calls.filter((kind) => kind === 'usage').length).toBeGreaterThan(2);
		gate.dispose();
	});
});
