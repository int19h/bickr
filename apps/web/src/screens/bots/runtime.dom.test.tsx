import { reasoningRuntimeOutput } from './agent-log-runtime-output.test-support.mjs';
import { panelLifecycleEventTypes, type AgentLogAuthor, type AgentLogEntry, type BotLoopMessage, type BotLoopMessagePage, type BotRuntimeEvent, type BotSummary, type BotTokenUsageStats, type PanelRuntimeStatus, type ManualCompactionStatus } from '@bickr/shared/model';
import { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { BotRuntimePanel } from './runtime';
import { messageFixture, requestFixture, sessionFixture } from './agent-log.fixtures';
import * as runtimeUtils from './runtime-utils';

const markdownCalls = vi.hoisted(() => ({ texts: [] as string[] }));
vi.mock('../../markdown/markdown-body', () => ({
	MarkdownBody: ({ text }: { text: string }) => {
		markdownCalls.texts.push(text);
		return <div className="markdown-body" data-markdown-source={text}>{text}</div>;
	},
}));
function takeMarkdownTexts(): string[] {
	const texts = markdownCalls.texts.slice();
	markdownCalls.texts.length = 0;
	return texts;
}

type PendingMessages = {
	path: string;
	resolve: (response: {
		messages: BotLoopMessage[];
		entries: AgentLogEntry[];
		page: BotLoopMessagePage;
		events?: BotRuntimeEvent[];
		through?: number;
		status?: PanelRuntimeStatus;
	}) => void;
};

const panelLifecycleTypes = new Set<string>(panelLifecycleEventTypes);

class MonitorSocket {
	static readonly CONNECTING = 0;
	static readonly OPEN = 1;
	static readonly CLOSING = 2;
	static readonly CLOSED = 3;
	static instances: MonitorSocket[] = [];
	readyState = MonitorSocket.CONNECTING;
	onopen: (() => void) | null = null;
	onclose: (() => void) | null = null;
	onerror: (() => void) | null = null;
	onmessage: ((event: MessageEvent<string>) => void) | null = null;
	readonly url: string;

	constructor(url: string) {
		this.url = url;
		MonitorSocket.instances.push(this);
	}

	open(): void {
		this.readyState = MonitorSocket.OPEN;
		this.onopen?.();
	}

	close(): void {
		this.readyState = MonitorSocket.CLOSED;
		this.onclose?.();
	}

	send(): void {}

	emit(payload: unknown): void {
		this.onmessage?.(new MessageEvent('message', { data: JSON.stringify(payload) }));
	}
}

const bot = {
	id: 'bot_runtime_dom',
	handle: 'runtime-dom',
	displayName: { text: 'Runtime DOM', language: null },
	tickSettings: { enabled: true, intervalSeconds: 300 },
	effectiveTickSettings: { contextWindowTokens: 16_000 },
} as unknown as BotSummary;

const loopMessage = (seq: number, content: string): BotLoopMessage => ({
	seq,
	position: seq,
	runId: `run-${seq}`,
	role: 'assistant',
	message: { role: 'assistant', content },
	contentFormat: "text",
	origin: 'provider_response',
	status: 'complete',
	tokenEstimate: 2,
	createdAt: '2026-08-23T00:00:00.000Z',
});

let runtimeStatus: 'running' | 'idle';
let pendingCompactions: Array<{ path: string; method: string | undefined; resolve: (response: Response) => void }>;
let pendingHistoryResets: Array<{ path: string; method: string | undefined; resolve: (response: Response) => void }>;
let pendingTokenUsage: Array<{ path: string; resolve: (response: Response) => void }>;
let tokenUsagePaths: string[];
let holdTokenUsage: boolean;
let scriptedEvents: BotRuntimeEvent[] | null;
let lastPanelWire = '';
let container: HTMLDivElement;
let root: Root;
let pendingMessages: PendingMessages[];
let pendingInference: Array<{ path: string; resolve: (response: Response) => void }>;
let pendingRequests: Array<{ path: string; resolve: (response: Response) => void }>;
let pendingSessions: Array<{ path: string; resolve: (response: Response) => void }>;
let pendingLogs: Array<{ path: string; resolve: (response: Response) => void }>;

beforeEach(async () => {
	(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
	pendingMessages = [];
	runtimeStatus = 'running';
	pendingInference = [];
	pendingLogs = [];
	pendingCompactions = [];
	pendingHistoryResets = [];
	pendingTokenUsage = [];
	tokenUsagePaths = [];
	holdTokenUsage = false;
	scriptedEvents = null;
	lastPanelWire = '';
	pendingRequests = [];
	pendingSessions = [];
	MonitorSocket.instances = [];
	vi.stubGlobal('WebSocket', MonitorSocket);
	vi.stubGlobal('fetch', (input: RequestInfo | URL, init?: RequestInit) => {
		const path = typeof input === 'string' ? input : input instanceof URL ? input.toString() : input.url;
		if (path.endsWith('/runtime/compact?async=1')) {
			return new Promise<Response>(resolve => pendingCompactions.push({ path, method: init?.method, resolve }));
		}
		if (path.includes('/effective-models?')) {
			return Promise.resolve(json({ ok: true, data: { effectiveModels: { models: [{ botId: bot.id, effectiveModel: 'test/model' }] } } }));
		}
		if (path.includes('/runtime/events') && init?.method === 'DELETE') {
			return new Promise<Response>((resolve) => pendingHistoryResets.push({ path, method: init.method, resolve }));
		}
		if (path.includes('/runtime/status') || path.includes('/runtime/events')) {
			throw new Error(`Unexpected fetch: ${path}`);
		}
		if (path.endsWith('/runtime/token-usage')) {
			tokenUsagePaths.push(path);
			if (holdTokenUsage) return new Promise<Response>((resolve) => pendingTokenUsage.push({ path, resolve }));
			return Promise.resolve(usageResponse('panel-usage', 10));
		}
		if (path.includes('/runtime/requests/')) {
			return new Promise<Response>(resolve => pendingRequests.push({ path, resolve }));
		}
		if (path.includes('/runtime/compaction-sessions/')) {
			return new Promise<Response>(resolve => pendingSessions.push({ path, resolve }));
		}
		if (path.includes('/runtime/inference-logs')) {
			return new Promise<Response>(resolve => pendingInference.push({ path, resolve }));
		}
		if (/\/runtime\/messages\/\d+\/logs$/.test(path)) {
			return new Promise<Response>(resolve => pendingLogs.push({ path, resolve }));
		}
		if (path.includes('/runtime/messages')) {
			const panelFlag = new URL(path, 'https://panel.test').searchParams.get('panel');
			return new Promise<Response>((resolve) => {
				pendingMessages.push({ path, resolve: (body) => {
					if (panelFlag !== '1' && panelFlag !== 'page') {
						resolve(json({ ok: true, data: { messages: body.messages, entries: body.entries, page: body.page } }));
						return;
					}
					const wire = encodePanelEntries(body.messages, body.entries);
					const data = panelFlag === 'page'
						? { kind: 'page' as const, messages: wire.messages, entries: wire.entries, page: body.page }
						: panelSnapshot(wire.messages, wire.entries, body);
					lastPanelWire = JSON.stringify(data);
					resolve(json({ ok: true, data }));
				} });
			});
		}
		throw new Error(`Unexpected fetch: ${path}`);
	});
	container = document.createElement('div');
	document.body.append(container);
	root = createRoot(container);
	vi.spyOn(Math, 'random').mockReturnValue(0);
	await act(async () => {
		root.render(<BotRuntimePanel bot={bot} busy={false} onSave={async () => true} />);
	});
	await act(async () => {
		MonitorSocket.instances[0]?.open();
	});
});

afterEach(async () => {
	await act(async () => root.unmount());
	vi.useRealTimers();
	container.remove();
	window.history.replaceState({}, '', '/');
	markdownCalls.texts.length = 0;
	vi.restoreAllMocks();
	vi.unstubAllGlobals();
	(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = false;
});

describe('source inference navigation', () => {
	async function openSource(query = `?inference=7&sourceBot=${bot.id}&runId=run-source`): Promise<void> {
		await act(async () => root.unmount());
		pendingMessages = [];
		window.history.replaceState({}, '', `/w/primary/u/runtime-dom/loop${query}`);
		root = createRoot(container);
		await act(async () => root.render(<BotRuntimePanel bot={bot} busy={false} onSave={async () => true} />));
		await act(async () => MonitorSocket.instances.at(-1)?.open());
	}

	async function resolveSource(target: BotLoopMessage, index = 0): Promise<void> {
		await act(async () => pendingInference[index]!.resolve(json({ ok: true, data: { message: target, logs: [] } })));
	}

	async function paintScroll(): Promise<void> {
		await act(async () => new Promise<void>(resolve => window.requestAnimationFrame(() => resolve())));
	}

	it('opens the compacted page, highlights and scrolls to the source, and keeps raw logs behind the info button', async () => {
		const scroll = vi.spyOn(Element.prototype, 'scrollIntoView');
		await openSource();
		const target = { ...loopMessage(12, 'Source response'), runId: 'run-source', compactedBy: 40, hasLogs: true };
		await answerMessages(0, [loopMessage(90, 'Active generation')]);
		await resolveSource(target);
		expect(pendingInference[0]?.path).toContain('requestSeq=7&runId=run-source');
		const pages = [{ page: 1, messageCount: 1 }, { page: 2, messageCount: 2, sourceCompactionSeq: 40 }];
		await answerMessages(1, [loopMessage(90, 'Active generation')], page(1, { 40: 2 }, pages));
		expect(pendingMessages[2]?.path).toContain('page=2');
		await answerMessages(2, [loopMessage(11, 'Other response'), target], page(2, { 40: 2 }, pages));
		await paintScroll();
		const row = container.querySelector('.source-message-highlight');
		expect(row?.textContent).toContain('Source response');
		expect(scroll.mock.instances).toEqual([row]);
		expect(scroll).toHaveBeenCalledWith({ block: 'center' });
		expect(container.querySelector('[aria-current="page"]')?.textContent).toBe('2');
		expect(document.querySelector('.modal')).toBeNull();
		expect(pendingLogs).toHaveLength(0);

		const info = row!.querySelector<HTMLButtonElement>('[aria-label="Open raw logs for loop message 12"]')!;
		await act(async () => info.click());
		expect(pendingLogs).toHaveLength(1);
		await act(async () => pendingLogs[0]!.resolve(json({ ok: true, data: { message: target, logs: [] } })));
		expect(document.body.textContent).toContain('Loop Message Logs');
	});

	it('suppresses bottom scrolling on the active page and does not scroll again for live updates', async () => {
		const scroll = vi.spyOn(Element.prototype, 'scrollIntoView');
		const bottomScroll = vi.spyOn(runtimeUtils, 'scrollLogToBottom');
		await openSource();
		const target = { ...loopMessage(12, 'Active source'), runId: 'run-source' };
		// The open reconciliation holds the only GET. The source lookup starts after it.
		await answerMessages(0, [loopMessage(1, 'Opening response')]);
		await resolveSource(target);
		await answerMessages(1, [target, loopMessage(90, 'Newer response')]);
		await paintScroll();
		const callsAfterNavigation = bottomScroll.mock.calls.length;
		await act(async () => MonitorSocket.instances.at(-1)!.emit({ type: 'loop_message', loopMessage: loopMessage(91, 'Live response') }));
		await paintScroll();
		expect(scroll).toHaveBeenCalledTimes(1);
		expect(bottomScroll.mock.calls.length).toBe(callsAfterNavigation);
		expect(container.querySelector('.source-message-highlight')?.textContent).toContain('Active source');
		expect(document.querySelector('.modal')).toBeNull();
		expect(container.textContent).not.toContain('Opening response');
	});

	it('shows an unavailable source error without opening a modal', async () => {
		await openSource();
		await answerMessages(0, []);
		await act(async () => pendingInference[0]!.resolve(json({ ok: false, error: 'not_found', message: 'The source inference is no longer retained in this loop.' }, 404)));
		expect(container.textContent).toContain('The source inference is no longer retained in this loop.');
		expect(document.querySelector('.modal')).toBeNull();
		expect(container.querySelector('.source-message-highlight')).toBeNull();
	});

	it('finds an active source compacted between lookup and page refresh', async () => {
		const scroll = vi.spyOn(Element.prototype, 'scrollIntoView');
		await openSource();
		const target = { ...loopMessage(12, 'Source moved during navigation'), runId: 'run-source' };
		await answerMessages(0, [loopMessage(1, 'Opening response')]);
		await resolveSource(target);
		const pages = [{ page: 1, messageCount: 1 }, { page: 2, messageCount: 1, sourceCompactionSeq: 40 }];
		await answerMessages(1, [loopMessage(40, 'New compaction')], page(1, { 40: 2 }, pages));
		expect(pendingInference).toHaveLength(2);
		// A refresh during the retry lookup waits. It must not consume that lookup.
		await act(async () => MonitorSocket.instances.at(-1)!.open());
		expect(pendingMessages).toHaveLength(2);
		await resolveSource({ ...target, compactedBy: 40 }, 1);
		// The open refresh already started its one panel read. The lookup replaces that plan.
		await answerMessages(2, [loopMessage(99, 'superseded refresh')]);
		expect(container.textContent).not.toContain('superseded refresh');
		expect(pendingMessages[3]?.path).not.toContain('page=');
		await answerMessages(3, [loopMessage(40, 'New compaction')], page(1, { 40: 2 }, pages));
		expect(pendingMessages[4]?.path).toContain('page=2');
		await answerMessages(4, [{ ...target, compactedBy: 40 }], page(2, { 40: 2 }, pages));
		await paintScroll();
		expect(container.querySelector('.source-message-highlight')?.textContent).toContain('Source moved during navigation');
		expect(scroll).toHaveBeenCalledTimes(1);
		expect(pendingInference).toHaveLength(2);
		expect(document.querySelector('.modal')).toBeNull();
		expect(container.textContent).not.toContain('no longer available on its loop page');
	});

	it('bounds source resolution if the message remains absent', async () => {
		await openSource();
		const target = { ...loopMessage(12, 'Missing source'), runId: 'run-source' };
		await answerMessages(0, []);
		await resolveSource(target);
		await answerMessages(1, []);
		expect(pendingInference).toHaveLength(2);
		await resolveSource(target, 1);
		await answerMessages(2, []);
		expect(container.textContent).toContain('The source inference is no longer available on its loop page.');
		expect(pendingInference).toHaveLength(2);
		expect(pendingMessages).toHaveLength(3);
	});

	it('rejects links for a different author without requesting inference logs', async () => {
		await openSource('?inference=7&sourceBot=another-bot&runId=run-source');
		expect(pendingInference).toHaveLength(0);
		expect(container.textContent).toContain('This profile no longer identifies the author of that inference.');
	});

	it('ignores a source lookup that completes after the participant changes', async () => {
		await openSource();
		await answerMessages(0, []);
		const other = { ...bot, id: 'other-bot' };
		await act(async () => root.render(<BotRuntimePanel bot={other} busy={false} onSave={async () => true} />));
		await act(async () => MonitorSocket.instances.at(-1)!.open());
		await resolveSource({ ...loopMessage(12, 'Wrong participant'), runId: 'run-source' });
		expect(pendingMessages).toHaveLength(2);
		expect(container.querySelector('.source-message-highlight')).toBeNull();
		expect(document.querySelector('.modal')).toBeNull();
	});
});

describe('panel event cursor', () => {
	it('drops a socket sequence from before the baseline when the socket closes first', async () => {
		const socket = MonitorSocket.instances[0]!;
		await act(async () => socket.emit({ type: 'event', event: runtimeEvent(4, 'run-early', 'tick_started') }));
		await act(async () => socket.close());
		await answerMessages(0, [loopMessage(1, 'Baseline')], undefined, { through: 2, events: [runtimeEvent(2, 'run-early', 'tick_started')] });
		const refresh = Array.from(container.querySelectorAll('button')).find((item) => item.textContent?.trim() === 'Refresh log');
		await act(async () => refresh?.dispatchEvent(new MouseEvent('click', { bubbles: true })));
		expect(pendingMessages.at(-1)?.path).toContain('afterEvent=2');
		expect(pendingMessages.at(-1)?.path).not.toContain('afterEvent=4');
	});

	it('asks for an older chat page without repeating its message text', async () => {
		vi.stubGlobal('matchMedia', () => ({ matches: false }));
		const pages = [{ page: 1, messageCount: 1 }, { page: 2, messageCount: 1, sourceCompactionSeq: 50 }];
		await answerMessages(0, [loopMessage(10, 'Newest content')], page(1, { 50: 2 }, pages));
		await act(async () => container.querySelector<HTMLButtonElement>('.loop-chat-enter')!.click());
		await act(async () => [...container.querySelectorAll<HTMLButtonElement>('button')].find((button) => button.textContent === 'Load page 1')!.click());
		expect(pendingMessages.at(-1)?.path).toContain('panel=page');
		expect(pendingMessages.at(-1)?.path).toContain('page=2');
		await answerMessages(pendingMessages.length - 1, [loopMessage(4, 'ARCHIVE-SENTINEL')], page(2, { 50: 2 }, pages));
		expect(container.textContent).toContain('ARCHIVE-SENTINEL');
		expect(lastPanelWire.split('ARCHIVE-SENTINEL').length - 1).toBe(1);
	});

	it('renders message text that the wire sends only in the messages array', async () => {
		await answerMessages(0, [loopMessage(1, 'SENTINEL-panel-once')]);
		expect(container.textContent).toContain('SENTINEL-panel-once');
		expect(lastPanelWire.split('SENTINEL-panel-once').length - 1).toBe(1);
		expect(lastPanelWire).toContain('"messageSeq":1');
	});

	it('does not replace the page when a message entry names a missing row', async () => {
		await answerMessages(0, [loopMessage(1, 'Visible baseline')], undefined, { through: 2 });
		const refresh = Array.from(container.querySelectorAll('button')).find((item) => item.textContent?.trim() === 'Refresh log');
		await act(async () => refresh?.dispatchEvent(new MouseEvent('click', { bubbles: true })));
		await act(async () => pendingMessages.at(-1)!.resolve({
			messages: [loopMessage(1, 'Replacement that must not appear')],
			entries: [{ kind: 'message', position: 1, messageSeq: 99, author: { kind: 'model' }, requestId: null, sessionId: null, attempts: null } as unknown as AgentLogEntry],
			page: page(1, {}, [{ page: 1, messageCount: 1 }]),
			through: 9,
		}));
		expect(container.textContent).toContain('Visible baseline');
		expect(container.textContent).not.toContain('Replacement that must not appear');
		await act(async () => refresh?.dispatchEvent(new MouseEvent('click', { bubbles: true })));
		expect(pendingMessages.at(-1)?.path).toContain('afterEvent=2');
		expect(pendingMessages.at(-1)?.path).not.toContain('afterEvent=9');
	});

	it('keeps the loading panel read when a terminal arrives on the socket', async () => {
		const socket = MonitorSocket.instances[0]!;
		await act(async () => socket.emit({ type: 'event', event: runtimeEvent(3, 'run-loading', 'tick_completed') }));
		expect(pendingMessages).toHaveLength(1);
		await answerMessages(0, [loopMessage(1, 'Loaded during terminal')], undefined, {
			through: 3,
			events: [runtimeEvent(3, 'run-loading', 'tick_completed')],
		});
		expect(container.textContent).toContain('Loaded during terminal');
		expect(pendingMessages).toHaveLength(1);
		const refresh = Array.from(container.querySelectorAll('button')).find((item) => item.textContent?.trim() === 'Refresh log');
		await act(async () => refresh?.dispatchEvent(new MouseEvent('click', { bubbles: true })));
		expect(pendingMessages.at(-1)?.path).toContain('afterEvent=3');
	});

	it('keeps the cursor when history is cleared and removes a deleted event', async () => {
		await answerMessages(0, [loopMessage(1, 'Visible history')], undefined, {
			through: 5,
			status: { botId: bot.id, enabled: true, status: 'running', activeRunId: 'run-live' },
			events: [runtimeEvent(5, 'run-live', 'tick_started')],
		});
		await act(async () => container.querySelector<HTMLButtonElement>('.loop-chat-enter')!.click());
		expect(container.textContent).toContain('visit running ·');
		const socket = MonitorSocket.instances[0]!;
		await act(async () => socket.emit({ type: 'event_deleted', seq: 5 }));
		expect(container.textContent).not.toContain('visit running ·');
		await act(async () => { await new Promise((resolve) => setTimeout(resolve, 300)); });
		expect(pendingMessages.at(-1)?.path).toContain('afterEvent=5');
		await answerMessages(pendingMessages.length - 1, [loopMessage(1, 'Visible history')], undefined, {
			through: 5,
			status: { botId: bot.id, enabled: true, status: 'running', activeRunId: 'run-live' },
		});
		await act(async () => socket.emit({ type: 'history_cleared' }));
		expect(container.textContent).toContain('Loop history erased.');
		await act(async () => { await new Promise((resolve) => setTimeout(resolve, 300)); });
		expect(pendingMessages.at(-1)?.path).toContain('afterEvent=5');
	});

	it('ignores a fractional delta and applies a same-sequence compaction at once', async () => {
		await answerMessages(0, [loopMessage(1, 'Quiet')], undefined, { through: 8 });
		const socket = MonitorSocket.instances[0]!;
		await act(async () => socket.emit({
			type: 'stream_delta',
			event: {
				seq: 8.5,
				runId: 'run-live',
				type: 'provider_delta',
				payload: { requestId: 'live-request', kind: 'content', text: 'x', streamSeq: 1 },
				tokenEstimate: 0,
				createdAt: '2026-08-24T00:00:00.000Z',
			},
		}));
		await act(async () => socket.emit({
			type: 'event',
			event: {
				seq: 8,
				runId: 'run-live',
				type: 'compaction',
				payload: { mode: 'auto', status: 'pending' },
				tokenEstimate: 0,
				createdAt: '2026-08-24T00:00:00.000Z',
			},
		}));
		expect(container.textContent).toContain('Compacting loop context...');
		await act(async () => { await new Promise((resolve) => setTimeout(resolve, 300)); });
		expect(pendingMessages.at(-1)?.path).toContain('afterEvent=8');
		expect(pendingMessages.at(-1)?.path).not.toContain('afterEvent=9');
	});

	it('clears automatic compaction progress when the visit completes without a compaction update', async () => {
		const runId = 'run-live';
		await answerMessages(0, [], undefined, { status: { botId: bot.id, enabled: true, status: 'running', activeRunId: runId } });
		const socket = MonitorSocket.instances[0]!;
		const event = runtimeEvent(1, runId, 'compaction');
		await act(async () => socket.emit({ type: 'event', event: { ...event, payload: { mode: 'auto', status: 'pending' } } }));
		expect(container.textContent).toContain('Compacting loop context...');
		await act(async () => socket.emit({ type: 'event', event: runtimeEvent(2, runId, 'tick_completed') }));
		expect(container.textContent).not.toContain('Compacting loop context...');
	});

	it('clears a stale compaction toast when the monitor opens again', async () => {
		await answerMessages(0, []);
		const socket = MonitorSocket.instances[0]!;
		await act(async () => socket.emit({
			type: 'event',
			event: {
				seq: 1,
				runId: 'run-live',
				type: 'compaction',
				payload: { mode: 'auto', status: 'pending' },
				tokenEstimate: 0,
				createdAt: '2026-08-24T00:00:00.000Z',
			},
		}));
		expect(container.textContent).toContain('Compacting loop context...');
		await act(async () => socket.open());
		expect(container.textContent).not.toContain('Compacting loop context...');
		await act(async () => socket.emit({
			type: 'event',
			event: {
				seq: 2,
				runId: 'run-live',
				type: 'compaction',
				payload: { mode: 'auto', status: 'failed' },
				tokenEstimate: 0,
				createdAt: '2026-08-24T00:00:01.000Z',
			},
		}));
		expect(container.textContent).toContain('Loop context compaction failed.');
	});

	it('keeps the newest 240 lifecycle rows and drops a stale start on the next baseline', () => {
		const older = Array.from({ length: 240 }, (_, index) => ({
			seq: index + 1,
			runId: 'old-run',
			createdAt: '2026-08-24T00:00:00.000Z',
			type: 'tick_completed' as const,
		}));
		const merged = runtimeUtils.mergeLifecycleEvents(older, [{
			seq: 241,
			runId: 'new-run',
			createdAt: '2026-08-24T00:00:01.000Z',
			type: 'tick_started',
		}], { dropStaleStarts: true, activeRunId: 'new-run' });
		expect(merged).toHaveLength(240);
		expect(merged[0]?.seq).toBe(2);
		expect(merged.at(-1)?.type).toBe('tick_started');
		const starts = runtimeUtils.mergeLifecycleEvents(
			[{ seq: 4, runId: 'old-run', createdAt: '2026-08-24T00:00:00.000Z', type: 'tick_started' }],
			[{ seq: 5, runId: 'new-run', createdAt: '2026-08-24T00:00:01.000Z', type: 'tick_started' }],
			{ dropStaleStarts: true, activeRunId: 'new-run' },
		);
		expect(starts.map((event) => event.runId)).toEqual(['new-run']);
	});
});

describe('runtime monitor authoritative reconciliation', () => {
	it('uses one panel read per refresh and ignores a superseded cursor', async () => {
		await answerMessages(0, []);
		expect(pendingMessages[0]?.path).toContain('panel=1');
		expect(pendingMessages[0]?.path).not.toContain('afterEvent=');
		expect(MonitorSocket.instances[0]?.url).toContain('replay=0');
		expect(MonitorSocket.instances[0]?.url).not.toContain('afterEvent');
		const refresh = Array.from(container.querySelectorAll('button')).find((item) => item.textContent?.trim() === 'Refresh log');
		await act(async () => refresh?.dispatchEvent(new MouseEvent('click', { bubbles: true })));
		expect(pendingMessages).toHaveLength(2);
		expect(pendingMessages[1]?.path).toContain('panel=1');
		expect(pendingMessages[1]?.path).toContain('afterEvent=0');

		const socket = MonitorSocket.instances[0]!;
		await act(async () => socket.emit({
			type: 'event',
			event: runtimeEvent(5, 'run-gap', 'provider_request'),
		}));
		await act(async () => { await new Promise((resolve) => setTimeout(resolve, 300)); });
		expect(pendingMessages).toHaveLength(2);
		await answerMessages(1, [loopMessage(1, 'stale generation')], undefined, { through: 9, events: [runtimeEvent(9, 'run-gap', 'tick_started')] });
		expect(container.textContent).not.toContain('stale generation');
		expect(pendingMessages).toHaveLength(3);
		expect(pendingMessages[2]?.path).toContain('afterEvent=0');
		await answerMessages(2, [loopMessage(2, 'current generation')]);
		expect(container.textContent).toContain('current generation');
		await act(async () => refresh?.dispatchEvent(new MouseEvent('click', { bubbles: true })));
		expect(pendingMessages).toHaveLength(4);
		expect(pendingMessages[3]?.path).toContain('afterEvent=0');
		expect(pendingMessages[3]?.path).not.toContain('afterEvent=5');
		expect(pendingMessages[3]?.path).not.toContain('afterEvent=9');
	});

	it('keeps the newest reconnect snapshot, preserves live deltas, and ignores an invalidated stale response', async () => {
		expect(pendingMessages).toHaveLength(1);
		const socket = MonitorSocket.instances[0]!;
		// The open read is already the only GET. A second open queues the replacement.
		await act(async () => socket.open());
		expect(pendingMessages).toHaveLength(1);
		await answerMessages(0, [loopMessage(10, 'retired old generation')]);
		expect(container.textContent).not.toContain('retired old generation');
		expect(pendingMessages).toHaveLength(2);
		await answerMessages(1, [loopMessage(20, 'new authoritative generation')]);
		expect(container.textContent).toContain('new authoritative generation');
		expect(container.textContent).not.toContain('retired old generation');

		// Additive deltas do not invalidate the in-flight authoritative request.
		const refresh = Array.from(container.querySelectorAll('button')).find((item) => item.textContent?.trim() === 'Refresh log');
		await act(async () => refresh?.dispatchEvent(new MouseEvent('click', { bubbles: true })));
		expect(pendingMessages).toHaveLength(3);
		await act(async () => {
			for (let index = 0; index < 25; index += 1) {
				socket.emit({
					type: 'stream_delta',
					event: {
						seq: 30 + index / 1000,
						runId: 'run-live',
						type: 'provider_delta',
						payload: { requestId: 'live-request', kind: 'content', text: '.', streamSeq: 7 },
						tokenEstimate: 0,
						createdAt: '2026-08-23T00:00:01.000Z',
					},
				});
			}
		});
		await answerMessages(2, [loopMessage(20, 'new authoritative generation')]);
		expect(container.textContent).toContain('running');
		expect(container.textContent).toContain('.........................');

		// A removing mutation invalidates a response already in flight, so that
		// response cannot resurrect the deleted row when it eventually arrives.
		await act(async () => refresh?.dispatchEvent(new MouseEvent('click', { bubbles: true })));
		expect(pendingMessages).toHaveLength(4);
		await act(async () => socket.emit({ type: 'loop_message_deleted', seq: 20 }));
		expect(container.textContent).not.toContain('new authoritative generation');
		await answerMessages(3, [loopMessage(20, 'new authoritative generation')]);
		expect(container.textContent).not.toContain('new authoritative generation');
		await act(async () => { await new Promise((resolve) => setTimeout(resolve, 300)); });
		expect(pendingMessages).toHaveLength(5);
		await answerMessages(4, []);
		expect(container.textContent).not.toContain('new authoritative generation');
	});

	it('replaces events on reconnect so a missed deletion cannot survive in the replay cursor', async () => {
		const socket = MonitorSocket.instances[0]!;
		await act(async () => socket.emit({
			type: 'event',
			event: {
				seq: 9,
				runId: 'run-stale-event',
				type: 'compaction',
				payload: { status: 'complete', summary: 'stale event' },
				tokenEstimate: 0,
				createdAt: '2026-08-23T00:00:00.000Z',
			},
		}));
		// The open read is still outstanding. The compaction invalidates it, and
		// opening again demands the replacement behind that same GET.
		await act(async () => socket.open());
		await answerMessages(0, [loopMessage(10, 'obsolete messages')]);
		expect(container.textContent).not.toContain('obsolete messages');
		await answerMessages(1, [loopMessage(20, 'authoritative messages')]);
		expect(container.textContent).toContain('authoritative messages');

		await act(async () => socket.close());
		await act(async () => new Promise((resolve) => setTimeout(resolve, 1_100)));

		expect(MonitorSocket.instances).toHaveLength(2);
		expect(MonitorSocket.instances[1]?.url).toContain('replay=0');
		expect(MonitorSocket.instances[1]?.url).not.toContain('afterEvent');
		expect(MonitorSocket.instances[1]?.url).not.toContain('afterMessage');
	});

	it('re-resolves a nested generation across reconnect/reset and bounds mismatch fallback', async () => {
		await answerMessages(0, [loopMessage(1, 'active page')], page(1, { 40: 2 }, [
			{ page: 1, messageCount: 1 },
			{ page: 2, messageCount: 1, sourceCompactionSeq: 40 },
		]));
		const pageTwo = container.querySelector<HTMLAnchorElement>('a[title^="Open loop page 2"]');
		await act(async () => pageTwo?.dispatchEvent(new MouseEvent('click', { bubbles: true, cancelable: true })));
		expect(pendingMessages[1]?.path).toContain('page=2');
		await answerMessages(1, [loopMessage(40, 'nested generation forty')], page(2, { 40: 2 }, [
			{ page: 1, messageCount: 1 },
			{ page: 2, messageCount: 1, sourceCompactionSeq: 40 },
		]));
		expect(container.textContent).toContain('nested generation forty');

		const socket = MonitorSocket.instances[0]!;
		await act(async () => socket.open());
		expect(pendingMessages[2]?.path).not.toContain('page=');
		await answerMessages(2, [loopMessage(2, 'renumbered active page')], page(1, { 40: 3 }, [
			{ page: 1, messageCount: 1 },
			{ page: 2, messageCount: 1, sourceCompactionSeq: 70 },
			{ page: 3, messageCount: 1, sourceCompactionSeq: 40 },
		]));
		expect(pendingMessages[3]?.path).toContain('page=3');
		await answerMessages(3, [loopMessage(41, 'same nested generation after reconnect')], page(3, { 40: 3 }, [
			{ page: 1, messageCount: 1 },
			{ page: 2, messageCount: 1, sourceCompactionSeq: 70 },
			{ page: 3, messageCount: 1, sourceCompactionSeq: 40 },
		]));
		expect(container.textContent).toContain('same nested generation after reconnect');

		await act(async () => socket.emit({ type: 'loop_messages_reset' }));
		await waitForPendingMessages(5);
		expect(pendingMessages[4]?.path).not.toContain('page=');
		await answerMessages(4, [loopMessage(3, 'reset active page')], page(1, { 40: 2 }, [
			{ page: 1, messageCount: 1 },
			{ page: 2, messageCount: 1, sourceCompactionSeq: 40 },
		]));
		expect(pendingMessages[5]?.path).toContain('page=2');
		await answerMessages(5, [loopMessage(42, 'same nested generation after reset')], page(2, { 40: 2 }, [
			{ page: 1, messageCount: 1 },
			{ page: 2, messageCount: 1, sourceCompactionSeq: 40 },
		]));
		expect(container.textContent).toContain('same nested generation after reset');

		await act(async () => socket.emit({ type: 'loop_messages_reset' }));
		await waitForPendingMessages(7);
		await answerMessages(6, [loopMessage(4, 'fallback active one')], page(1, { 40: 2 }, [
			{ page: 1, messageCount: 1 },
			{ page: 2, messageCount: 1, sourceCompactionSeq: 40 },
		]));
		await answerMessages(7, [loopMessage(99, 'wrong nested generation one')], page(2, { 40: 2 }, [
			{ page: 1, messageCount: 1 },
			{ page: 2, messageCount: 1, sourceCompactionSeq: 99 },
		]));
		await answerMessages(8, [loopMessage(5, 'fallback active two')], page(1, { 40: 2 }, [
			{ page: 1, messageCount: 1 },
			{ page: 2, messageCount: 1, sourceCompactionSeq: 40 },
		]));
		await answerMessages(9, [loopMessage(100, 'wrong nested generation two')], page(2, { 40: 2 }, [
			{ page: 1, messageCount: 1 },
			{ page: 2, messageCount: 1, sourceCompactionSeq: 100 },
		]));
		expect(pendingMessages[10]?.path).not.toContain('page=');
		await answerMessages(10, [loopMessage(6, 'bounded page-one fallback')]);
		expect(container.textContent).toContain('bounded page-one fallback');
		expect(container.textContent).not.toContain('wrong nested generation two');
		expect(pendingMessages).toHaveLength(11);
	});
});

function liveEntry(id: string, content: string, deltaRevision = 0, attemptId?: number): Extract<AgentLogEntry, { kind: 'live' }> {
	return { kind: 'live', requestId: id, runId: `run-${id}`, position: 1, attempts: { count: 1, failures: [] }, partialResponse: JSON.stringify({ content, reasoning: '' }), response: null, deltaRevision, attemptId };
}

function streamDelta(socket: MonitorSocket, id: string, text: string, deltaRevision: number, attemptId?: number): void {
	socket.emit({ type: 'stream_delta', event: { seq: 1 + deltaRevision / 1000, runId: `run-${id}`, type: 'provider_delta', payload: { requestId: id, kind: 'content', text, deltaRevision, attemptId, streamSeq: 1 }, tokenEstimate: 0, createdAt: '2026-08-23T00:00:01.000Z' } });
}

async function refreshLog(): Promise<void> {
	const button = Array.from(container.querySelectorAll('button')).find(item => item.textContent?.trim() === 'Refresh log');
	await act(async () => button?.dispatchEvent(new MouseEvent('click', { bubbles: true })));
}

it('removes stale live entries and keeps only stream updates after the snapshot starts', async () => {
	await act(async () => pendingMessages[0]?.resolve({ messages: [], entries: [liveEntry('old', 'Stale snapshot response')], page: page(1, {}, [{ page: 1, messageCount: 0 }]) }));
	const socket = MonitorSocket.instances[0]!;
	await act(async () => socket.open());
	await answerMessages(1, []);
	expect(container.textContent).not.toContain('Stale snapshot response');
	await act(async () => streamDelta(socket, 'old', 'Stale stream response', 1));
	await refreshLog();
	await act(async () => streamDelta(socket, 'new', 'Fresh stream response', 1));
	await answerMessages(2, [loopMessage(10, 'New page summary')], page(1, { 10: 2 }, [{ page: 1, messageCount: 1 }, { page: 2, sourceCompactionSeq: 10, messageCount: 1 }]));
	expect(container.textContent).not.toContain('Stale stream response');
	expect(container.textContent).toContain('Fresh stream response');
});

it('merges missed snapshot text and skips deltas that the snapshot already contains', async () => {
	await act(async () => pendingMessages[0]?.resolve({ messages: [], entries: [liveEntry('same', 'A', 1)], page: page(1, {}, [{ page: 1, messageCount: 0 }]) }));
	const socket = MonitorSocket.instances[0]!;
	await refreshLog();
	await act(async () => streamDelta(socket, 'same', 'C', 3));
	await act(async () => pendingMessages[1]?.resolve({ messages: [], entries: [liveEntry('same', 'AB', 2)], page: page(1, {}, [{ page: 1, messageCount: 0 }]) }));
	expect(container.textContent).toContain('ABC');
	await refreshLog();
	await act(async () => streamDelta(socket, 'same', 'D', 4));
	await act(async () => pendingMessages[2]?.resolve({ messages: [], entries: [liveEntry('same', 'ABCD', 4)], page: page(1, {}, [{ page: 1, messageCount: 0 }]) }));
	expect(container.textContent).toContain('ABCD');
	expect(container.textContent).not.toContain('ABCDD');
});

it('ignores delayed deltas at or below the revision in a snapshot', async () => {
	await act(async () => pendingMessages[0]?.resolve({ messages: [], entries: [liveEntry('delayed', 'AB', 2, 2)], page: page(1, {}, [{ page: 1, messageCount: 0 }]) }));
	const socket = MonitorSocket.instances[0]!;
	await act(async () => streamDelta(socket, 'delayed', 'B', 2, 2));
	await act(async () => streamDelta(socket, 'delayed', 'A', 1, 2));
	await act(async () => streamDelta(socket, 'delayed', 'Old attempt', 9, 1));
	expect(container.textContent).toContain('AB');
	expect(container.textContent).not.toContain('ABB');
	expect(container.textContent).not.toContain('ABA');
	expect(container.textContent).not.toContain('Old attempt');
	await act(async () => streamDelta(socket, 'delayed', 'C', 3, 2));
	expect(container.textContent).toContain('ABC');
	expect(container.textContent).not.toContain('ABCC');
});

it('keeps a completed response when a delayed delta from the same attempt arrives', async () => {
	const entry: AgentLogEntry = { ...liveEntry('completed', 'AB', 2, 2), response: '{"content":"Completed response"}' };
	await act(async () => pendingMessages[0]?.resolve({ messages: [], entries: [entry], page: page(1, {}, [{ page: 1, messageCount: 0 }]) }));
	const socket = MonitorSocket.instances[0]!;
	await act(async () => streamDelta(socket, 'completed', 'B', 2, 2));
	await act(async () => streamDelta(socket, 'completed', 'C', 3, 2));
	await act(async () => streamDelta(socket, 'completed', 'Old attempt', 9, 1));
	expect(container.textContent).toContain('Completed response');
	expect(container.textContent).not.toContain('ABC');
	expect(container.textContent).not.toContain('Old attempt');
	await act(async () => streamDelta(socket, 'completed', 'New attempt', 1, 3));
	expect(container.textContent).toContain('New attempt');
	expect(container.textContent).not.toContain('Completed response');
});

it('ignores a delayed delta after the response has a history row', async () => {
	const message = loopMessage(3, 'Committed response');
	const entry: AgentLogEntry = { kind: 'message', position: 1, message, author: { kind: 'model' }, requestId: 'stored', sessionId: null, attempts: { count: 1, failures: [] } };
	await act(async () => pendingMessages[0]?.resolve({ messages: [message], entries: [entry], page: page(1, {}, [{ page: 1, messageCount: 1 }]) }));
	await act(async () => streamDelta(MonitorSocket.instances[0]!, 'stored', 'Delayed text', 1, 2));
	expect(container.textContent).toContain('Committed response');
	expect(container.textContent).not.toContain('Live request');
	expect(container.textContent).not.toContain('Delayed text');
});

it('keeps rejected deltas out of the refresh buffer', async () => {
	await act(async () => pendingMessages[0]?.resolve({ messages: [], entries: [liveEntry('archived', 'AB', 2, 2)], page: page(1, {}, [{ page: 1, messageCount: 0 }]) }));
	await refreshLog();
	await act(async () => streamDelta(MonitorSocket.instances[0]!, 'archived', 'B', 2, 2));
	await answerMessages(1, [loopMessage(10, 'New page summary')]);
	expect(container.textContent).toContain('New page summary');
	expect(container.textContent).not.toContain('Live request');
});

it('keeps the current attempt when a snapshot contains the previous attempt', async () => {
	await act(async () => pendingMessages[0]?.resolve({ messages: [], entries: [liveEntry('retry', 'Failed attempt', 8, 1)], page: page(1, {}, [{ page: 1, messageCount: 0 }]) }));
	const socket = MonitorSocket.instances[0]!;
	await refreshLog();
	await act(async () => streamDelta(socket, 'retry', 'New attempt', 1, 2));
	await act(async () => pendingMessages[1]?.resolve({ messages: [], entries: [liveEntry('retry', 'Failed attempt', 8, 1)], page: page(1, {}, [{ page: 1, messageCount: 0 }]) }));
	expect(container.textContent).toContain('New attempt');
	expect(container.textContent).not.toContain('Failed attempt');
});

it('applies a delta once when it arrives just after the snapshot resolves', async () => {
	await act(async () => pendingMessages[0]?.resolve({ messages: [], entries: [liveEntry('ordered', 'A', 1)], page: page(1, {}, [{ page: 1, messageCount: 0 }]) }));
	const socket = MonitorSocket.instances[0]!;
	await refreshLog();
	await act(async () => {
		pendingMessages[1]?.resolve({ messages: [], entries: [liveEntry('ordered', 'AB', 2)], page: page(1, {}, [{ page: 1, messageCount: 0 }]) });
		await Promise.resolve();
		await Promise.resolve();
		streamDelta(socket, 'ordered', 'C', 3);
	});
	expect(container.textContent).toContain('ABC');
	expect(container.textContent).not.toContain('ABCC');
});

it('removes ended runs even when their last delta arrives after snapshot start', async () => {
	await act(async () => pendingMessages[0]?.resolve({ messages: [], entries: [liveEntry('ended', 'Old live response', 1)], page: page(1, {}, [{ page: 1, messageCount: 0 }]) }));
	expect(container.querySelector('.agent-log-card.is-live')?.textContent).toContain('Old live response');
	const socket = MonitorSocket.instances[0]!;
	await act(async () => socket.open());
	await act(async () => streamDelta(socket, 'ended', 'Late text', 2));
	await act(async () => pendingMessages[1]?.resolve({
		messages: [],
		entries: [liveEntry('ended', 'Old live response', 1)],
		page: page(1, {}, [{ page: 1, messageCount: 0 }]),
		events: [runtimeEvent(10, 'run-ended', 'tick_completed')],
	}));
	expect(container.querySelector('.agent-log-card.is-live')).toBeNull();
	await act(async () => streamDelta(socket, 'ended', 'Later stale text', 3));
	expect(container.querySelector('.agent-log-card.is-live')).toBeNull();
});

it('renders an unknown entry as a plain notice', async () => {
	await act(async () => pendingMessages[0]?.resolve({ messages: [], entries: [{ kind: 'future_entry' } as unknown as AgentLogEntry], page: page(1, {}, [{ page: 1, messageCount: 0 }]) }));
	expect(container.textContent).toContain('Unknown log entry.');
});

it('keeps content from an unknown author visible with its source chip', async () => {
	const rows = [loopMessage(1, 'Before the unknown author'), loopMessage(2, 'Hidden unknown content'), loopMessage(3, 'After the unknown author')];
	const entries: AgentLogEntry[] = rows.map((message, index) => ({ kind: 'message', position: index + 1, message, author: { kind: index === 1 ? 'unknown' : 'model' }, requestId: null, sessionId: null, attempts: null }));
	await act(async () => pendingMessages[0]?.resolve({ messages: rows, entries, page: page(1, {}, [{ page: 1, messageCount: 3 }]) }));
	expect(container.textContent).toContain('Before the unknown author');
	expect(container.textContent).toContain('Unknown source');
	expect(container.textContent).toContain('After the unknown author');
	expect(container.textContent).toContain('Hidden unknown content');
});

it('shows the full response while a live entry waits for its first tool', async () => {
	const entry: AgentLogEntry = { kind: 'live', position: 2, requestId: 'waiting-request', runId: 'run', attempts: { count: 1, failures: [] }, partialResponse: null, response: '{"content":"The full response before the tool result"}' };
	await act(async () => pendingMessages[0]?.resolve({ messages: [], entries: [entry], page: page(1, {}, [{ page: 1, messageCount: 0 }]) }));
	expect(container.textContent).toContain('The full response before the tool result');
});

it('shows a skipped compaction without a failure label', async () => {
	const entry: AgentLogEntry = { kind: 'notice', position: 2, notice: { kind: 'compaction_started', sessionId: 'skipped-session', outcome: { kind: 'skipped' }, createdAt: '2026-08-23T00:00:00.000Z', requestCount: 0, attemptCount: 0 } };
	await act(async () => pendingMessages[0]?.resolve({ messages: [], entries: [entry], page: page(1, {}, [{ page: 1, messageCount: 0 }]) }));
	expect(container.textContent).toContain('Compaction skipped');
	expect(container.textContent).not.toContain('Compaction failed');
});

it('names the failed batch count for a partly successful compaction', async () => {
	const entry: AgentLogEntry = { kind: 'notice', position: 2, notice: { kind: 'compaction_started', sessionId: 'partial-session', outcome: { kind: 'partial', summarySeqs: [3], failedBatchCount: 1, error: { kind: 'timeout' } }, createdAt: '2026-08-23T00:00:00.000Z', requestCount: 1, attemptCount: 1 } };
	await act(async () => pendingMessages[0]?.resolve({ messages: [], entries: [entry], page: page(1, {}, [{ page: 1, messageCount: 0 }]) }));
	expect(container.textContent).toContain('Compaction partly succeeded · 1 batch failed');
});

it('shows no finished-compaction pill on the newest page and fetches a session only when opened', async () => {
	const entry: AgentLogEntry = { kind: 'notice', position: 2, notice: { kind: 'compaction_started', sessionId: 'failed-newest', outcome: { kind: 'failed', error: { kind: 'timeout' } }, createdAt: '2026-08-23T00:00:00.000Z', requestCount: 3, attemptCount: 3 } };
	await act(async () => pendingMessages[0]?.resolve({ messages: [], entries: [entry], page: page(1, {}, [{ page: 1, messageCount: 0 }]) }));
	expect(container.textContent).toContain('Compaction failed after 3 attempts');
	expect(container.textContent).toContain('3 calls');
	expect(container.textContent).not.toContain('Compaction began here');
	expect(pendingSessions).toHaveLength(0);

	await act(async () => container.querySelector<HTMLButtonElement>('.agent-log-compaction')!.click());
	expect(pendingSessions).toHaveLength(1);
	await act(async () => pendingSessions[0]!.resolve(json({ ok: true, data: { session: { ...sessionFixture, id: 'failed-newest', outcome: { kind: 'failed', error: { kind: 'timeout' } } } } })));
	expect(container.querySelector('.modal')).not.toBeNull();
});

it('opens the session modal from a finished pill on its archive page', async () => {
	const entry: AgentLogEntry = { kind: 'notice', position: 2, notice: { kind: 'compaction_started', sessionId: 'archive-session', outcome: { kind: 'succeeded', summarySeq: 50 }, createdAt: '2026-08-23T00:00:00.000Z', requestCount: 1, attemptCount: 1 } };
	const pages = [{ page: 1, messageCount: 1 }, { page: 2, messageCount: 1, sourceCompactionSeq: 50 }];
	await answerMessages(0, [loopMessage(50, 'Summary')], page(1, { 50: 2 }, pages));
	const pageTwo = container.querySelector<HTMLAnchorElement>('a[title^="Open loop page 2"]')!;
	await act(async () => pageTwo.dispatchEvent(new MouseEvent('click', { bubbles: true, cancelable: true })));
	const archive = { ...page(2, { 50: 2 }, pages), newerPage: 1 };
	await act(async () => pendingMessages[1]!.resolve({ messages: [], entries: [entry], page: archive }));
	expect(pendingSessions).toHaveLength(0);

	await act(async () => container.querySelector<HTMLButtonElement>('.agent-log-compaction')!.click());
	expect(pendingSessions).toHaveLength(1);
	await act(async () => pendingSessions[0]!.resolve(json({ ok: true, data: { session: { ...sessionFixture, id: 'archive-session', outcome: { kind: 'succeeded', summarySeq: 50 } } } })));
	expect(container.querySelector('.modal')).not.toBeNull();
});

async function answerMessages(
	index: number,
	messages: BotLoopMessage[],
	responsePage = page(1, {}, [{ page: 1, messageCount: messages.length }]),
	extra?: { events?: BotRuntimeEvent[]; through?: number; status?: PanelRuntimeStatus },
): Promise<void> {
	await act(async () => pendingMessages[index]?.resolve({
		messages,
		entries: messages.map(message => ({ kind: 'message' as const, position: message.position ?? message.seq, message, author: { kind: 'model' as const }, requestId: null, sessionId: null, attempts: null })),
		page: responsePage,
		...extra,
	}));
}

function page(
	currentPage: number,
	compactionPageBySeq: Record<number, number>,
	pages: BotLoopMessagePage['pages'],
): BotLoopMessagePage {
	return { currentPage, pageCount: pages.length, pages, compactionPageBySeq };
}

async function waitForPendingMessages(count: number): Promise<void> {
	await act(async () => {
		while (pendingMessages.length < count) {
			await new Promise((resolve) => setTimeout(resolve, 10));
		}
	});
}

function runtimeEvent(seq: number, runId: string, type: BotRuntimeEvent['type']): BotRuntimeEvent {
	return {
		seq,
		runId,
		type,
		payload: {},
		tokenEstimate: 0,
		createdAt: '2026-08-24T00:00:00.000Z',
	};
}

function encodePanelEntries(messages: BotLoopMessage[], entries: AgentLogEntry[]): { messages: BotLoopMessage[]; entries: unknown[] } {
	const included = new Map(messages.map((message) => [message.seq, message]));
	const wireMessages = [...messages];
	const wireEntries = entries.map((entry) => {
		if (entry.kind !== 'message') return entry;
		const embedded = entry.message;
		const named = 'messageSeq' in entry ? (entry as { messageSeq?: number }).messageSeq : undefined;
		const messageSeq = embedded?.seq ?? named;
		if (embedded && messageSeq !== undefined && !included.has(messageSeq)) {
			included.set(messageSeq, embedded);
			wireMessages.push(embedded);
		}
		return {
			kind: 'message' as const,
			position: entry.position,
			messageSeq,
			author: entry.author,
			requestId: entry.requestId,
			sessionId: entry.sessionId,
			attempts: entry.attempts,
		};
	});
	return { messages: wireMessages, entries: wireEntries };
}

function panelSnapshot(
	messages: BotLoopMessage[],
	entries: unknown[],
	body: {
		page: BotLoopMessagePage;
		events?: BotRuntimeEvent[];
		through?: number;
		status?: PanelRuntimeStatus;
	},
) {
	const events = body.events ?? scriptedEvents ?? [];
	const sequences = events.map((event) => event.seq).filter((seq) => Number.isInteger(seq));
	return {
		kind: 'panel' as const,
		messages,
		entries,
		page: body.page,
		status: body.status ?? { botId: bot.id, enabled: true, status: runtimeStatus },
		through: body.through ?? (sequences.length > 0 ? Math.max(...sequences) : 0),
		events: events.filter((event) => panelLifecycleTypes.has(event.type)).map((event) => ({
			seq: event.seq,
			runId: event.runId,
			createdAt: event.createdAt,
			type: event.type,
		})),
	};
}

function json(body: unknown, status = 200): Response {
	return new Response(JSON.stringify(body), { status, headers: { 'content-type': 'application/json' } });
}

it('keeps watched content when the owner starts compaction', async () => {
	const original = loopMessage(41, 'Watched before manual compaction');
	await answerMessages(0, [original]);
	runtimeStatus = 'idle';
	await act(async () => [...container.querySelectorAll<HTMLButtonElement>('button')].find(button => button.textContent === 'Refresh log')!.click());
	await answerMessages(1, [original]);
	const compact = [...container.querySelectorAll<HTMLButtonElement>('button')].find(button => button.textContent === 'Compact chat')!;
	await act(async () => compact.click());
	const confirm = [...document.querySelectorAll<HTMLButtonElement>('.modal button')].find(button => button.textContent === 'Compact chat')!;
	await act(async () => confirm.click());
	await act(async () => pendingCompactions[0]!.resolve(json({ ok: true, data: { compacted: { messageCount: 1, fromSeq: 41, toSeq: 41 } } })));
	const pages = [{ page: 1, isNewest: true, messageCount: 1, fromSeq: 80, toSeq: 80, olderPage: 2 }, { page: 2, isNewest: false, messageCount: 1, fromSeq: 41, toSeq: 41, sourceCompactionSeq: 80, newerPage: 1 }];
	await answerMessages(2, [loopMessage(80, 'New summary')], page(1, { 80: 2 }, pages));
	await act(async () => pendingLogs[0]!.resolve(json({ ok: true, data: { message: { ...original, compactedBy: 80 }, logs: [] } })));
	await answerMessages(3, [{ ...original, compactedBy: 80 }], page(2, { 80: 2 }, pages));
	expect(container.querySelector('.agent-log-archive')?.textContent).toContain('Watched before manual compaction');
	expect(container.textContent).toContain('Remove from archive');
	expect([...container.querySelectorAll('button')].find(button => button.textContent === 'Compact chat')?.disabled).toBe(true);
});

it('keeps live request details current through completion', async () => {
	await act(async () => pendingMessages[0]!.resolve({ messages: [], entries: [liveEntry('streaming-modal', 'Text on the card')], page: page(1, {}, [{ page: 1, messageCount: 0 }]) }));
	await act(async () => container.querySelector<HTMLButtonElement>('.is-live .agent-log-info')!.click());
	const pending: typeof requestFixture = { ...requestFixture, state: 'pending', attempts: [{ ...requestFixture.attempts[0]!, usage: null, attribution: null, outcome: null, partialResponse: null }] };
	vi.useFakeTimers();
	try {
		await act(async () => pendingRequests[0]!.resolve(json({ ok: true, data: { request: pending } })));
		expect(container.querySelector('.modal')?.textContent).toContain('No response yet.');
		const refreshDetail = async (body: unknown, seq: number): Promise<void> => {
			const index = pendingRequests.length;
			await act(async () => MonitorSocket.instances[0]!.emit({ type: 'event', event: runtimeEvent(seq, 'run-streaming-modal', 'provider_request') }));
			expect(pendingRequests).toHaveLength(index + 1);
			await act(async () => pendingRequests[index]!.resolve(json({ ok: true, data: { request: body } })));
		};
		await refreshDetail({ ...pending, attempts: [{ ...pending.attempts[0], partialResponse: JSON.stringify({ content: 'Text in the modal', reasoning: 'A partial thought' }) }] }, 21);
		expect(container.querySelector('.modal')?.textContent).toContain('Partial response');
		expect(container.querySelector('.modal')?.textContent).toContain('Text in the modal');
		expect(container.querySelector('.is-live')?.textContent).toContain('Text on the card');
		await refreshDetail({ ...pending, attempts: [{ ...pending.attempts[0], partialResponse: JSON.stringify({ content: 'Longer text in the modal' }) }] }, 22);
		expect(container.querySelector('.modal')?.textContent).toContain('Longer text in the modal');
		await refreshDetail({ ...pending, state: 'succeeded', attempts: [{ ...pending.attempts[0], outcome: { kind: 'success', response: JSON.stringify({ content: 'Completed response in the modal' }) } }] }, 23);
		expect(container.querySelector('.modal')?.textContent).toContain('Completed response in the modal');
		expect(container.querySelector('.modal')?.textContent).not.toContain('Partial response');
		expect(container.querySelector('.modal')?.textContent).not.toContain('Longer text in the modal');
		await act(async () => { await vi.advanceTimersByTimeAsync(1_000); });
		expect(pendingRequests).toHaveLength(4);
	} finally { vi.useRealTimers(); }
});

it.each([2, 3])('keeps the selected archive when a monitor refresh moves it to page %s', async archivePage => {
	const pages = [
		{ page: 1, isNewest: true, messageCount: 1, fromSeq: 40, toSeq: 40, olderPage: 2 },
		{ page: 2, isNewest: false, messageCount: 1, fromSeq: 12, toSeq: 12, sourceCompactionSeq: 40, newerPage: 1 },
	];
	const active = loopMessage(40, 'Active page summary');
	await answerMessages(0, [active], page(1, { 40: 2 }, pages));
	const pageTwo = container.querySelector<HTMLAnchorElement>('a[title^="Open loop page 2"]')!;
	await act(async () => pageTwo.dispatchEvent(new MouseEvent('click', { bubbles: true, cancelable: true })));
	expect(pendingMessages[1]?.path).toContain('page=2');
	await act(async () => MonitorSocket.instances[0]!.emit({ type: 'event', event: runtimeEvent(99, 'monitor-run', 'tick_completed') }));
	// The click's read is the only GET. The terminal event supersedes it.
	await answerMessages(1, [{ ...loopMessage(12, 'Stale archive response'), compactedBy: 40 }], page(2, { 40: 2 }, pages));
	expect(container.textContent).not.toContain('Stale archive response');
	await act(async () => { await new Promise((resolve) => setTimeout(resolve, 300)); });
	expect(pendingMessages[2]?.path).toContain('page=2');
	const refreshedPages = archivePage === 2 ? pages : [
		{ page: 1, isNewest: true, messageCount: 1, fromSeq: 80, toSeq: 80, olderPage: 2 },
		{ page: 2, isNewest: false, messageCount: 1, fromSeq: 40, toSeq: 40, sourceCompactionSeq: 80, newerPage: 1, olderPage: 3 },
		{ page: 3, isNewest: false, messageCount: 1, fromSeq: 12, toSeq: 12, sourceCompactionSeq: 40, newerPage: 2 },
	];
	const map: Record<number, number> = archivePage === 2 ? { 40: 2 } : { 80: 2, 40: 3 };
	if (archivePage === 2) {
		await answerMessages(2, [{ ...loopMessage(12, 'Selected archive'), compactedBy: 40 }], page(2, map, refreshedPages));
	} else {
		// Page 2 no longer holds the selected generation. Re-resolve from the page-1 index, then open that page.
		await answerMessages(2, [loopMessage(40, 'Moved context')], page(2, map, refreshedPages));
		expect(pendingMessages[3]?.path).not.toContain('page=');
		await answerMessages(3, [loopMessage(80, 'Newer summary')], page(1, map, refreshedPages));
		expect(pendingMessages[4]?.path).toContain('page=3');
		await answerMessages(4, [{ ...loopMessage(12, 'Selected archive'), compactedBy: 40 }], page(3, map, refreshedPages));
	}
	expect(container.querySelector('.agent-log-archive')?.textContent).toContain('Selected archive');
	expect(container.textContent).not.toContain('Active page summary');
	expect(container.textContent).not.toContain('Stale archive response');
	expect(container.querySelector('[aria-current="page"]')?.textContent).toBe(String(archivePage));
	expect([...container.querySelectorAll('button')].find(button => button.textContent === 'Compact chat')?.disabled).toBe(true);
});

it.each([false, true])('keeps the watched generation after compaction with pinned=%s', async pinned => {
	const bottom = vi.spyOn(runtimeUtils, 'scrollLogToBottom');
	const original = loopMessage(41, 'Keep the watched message');
	await answerMessages(0, [original], page(1, {}, [{ page: 1, isNewest: true, messageCount: 1, fromSeq: 41, toSeq: 41 }]));
	await act(async () => new Promise<void>(resolve => window.requestAnimationFrame(() => resolve())));
	const log = container.querySelector<HTMLDivElement>('.event-log')!;
	Object.defineProperties(log, { scrollHeight: { configurable: true, value: 1000 }, clientHeight: { configurable: true, value: 400 }, scrollTop: { configurable: true, writable: true, value: pinned ? 600 : 100 } });
	act(() => log.dispatchEvent(new Event('scroll', { bubbles: true })));
	const callsBefore = bottom.mock.calls.length;
	await act(async () => MonitorSocket.instances.at(-1)!.emit({ type: 'loop_messages_reset' }));
	await act(async () => new Promise(resolve => window.setTimeout(resolve, 300)));
	const pages = [{ page: 1, messageCount: 1, fromSeq: 80, toSeq: 80, olderPage: 2, isNewest: true }, { page: 2, messageCount: 1, fromSeq: 41, toSeq: 41, sourceCompactionSeq: 80, newerPage: 1, isNewest: false }];
	await answerMessages(1, [loopMessage(80, 'New summary')], page(1, { 80: 2 }, pages));
	expect(pendingLogs[0]?.path).toContain('/messages/41/logs');
	await act(async () => pendingLogs[0]!.resolve(json({ ok: true, data: { message: { ...original, compactedBy: 80 }, logs: [] } })));
	expect(pendingMessages[2]?.path).toContain('page=2');
	const archivedPage = { ...page(2, { 80: 2 }, pages), newerPage: 1 };
	await act(async () => pendingMessages[2]!.resolve({ messages: [{ ...original, compactedBy: 80 }], entries: [{ kind: 'message', position: 41, message: { ...original, compactedBy: 80 }, author: { kind: 'model' }, requestId: null, sessionId: null, attempts: null }, { kind: 'notice', position: 42, notice: { kind: 'compaction_started', sessionId: 'watch-session', outcome: { kind: 'succeeded', summarySeq: 80 }, createdAt: '2026-08-23T00:00:00.000Z', requestCount: 1, attemptCount: 1 } }], page: archivedPage }));
	await act(async () => new Promise<void>(resolve => window.requestAnimationFrame(() => resolve())));
	expect(container.querySelector('.agent-log-archive')).not.toBeNull();
	expect(container.textContent).toContain('Keep the watched message');
	expect(container.textContent).not.toContain('New summary');
	expect(container.textContent).toContain('Remove from archive');
	expect(container.querySelector('[aria-current="page"]')?.textContent).toBe('2');
	expect([...container.querySelectorAll('button')].find(button => button.textContent === 'Compact chat')?.disabled).toBe(true);
	expect(container.textContent).toContain('Compaction began here');
	if (pinned) expect(bottom.mock.calls.length).toBeGreaterThan(callsBefore);
	else { expect(bottom.mock.calls.length).toBe(callsBefore); expect(log.scrollTop).toBe(100); }
});


it('keeps watched content after compaction while the monitor is disconnected', async () => {
	const original = loopMessage(41, 'Watched while disconnected');
	await answerMessages(0, [original]);
	const socket = MonitorSocket.instances[0]!;
	vi.useFakeTimers();
	try {
		await act(async () => socket.close());
		await act(async () => { await vi.advanceTimersByTimeAsync(1_100); });
		await act(async () => MonitorSocket.instances.at(-1)!.open());
		const pages = [{ page: 1, isNewest: true, messageCount: 1 }, { page: 2, isNewest: false, sourceCompactionSeq: 80, messageCount: 1 }];
		await answerMessages(1, [loopMessage(80, 'New summary')], page(1, { 80: 2 }, pages));
		expect(pendingLogs[0]?.path).toContain('/messages/41/logs');
		await act(async () => pendingLogs[0]!.resolve(json({ ok: true, data: { message: { ...original, compactedBy: 80 }, logs: [] } })));
		expect(pendingMessages[2]?.path).toContain('page=2');
		await answerMessages(2, [{ ...original, compactedBy: 80 }], page(2, { 80: 2 }, pages));
		expect(container.querySelector('.agent-log-archive')?.textContent).toContain('Watched while disconnected');
		expect([...container.querySelectorAll('button')].find(button => button.textContent === 'Compact chat')?.disabled).toBe(true);
	} finally {
		vi.useRealTimers();
	}
});

it('refreshes the page map when the watched row moves again during lookup', async () => {
	const original = loopMessage(41, 'Watched row');
	await answerMessages(0, [original]);
	await act(async () => MonitorSocket.instances.at(-1)!.emit({ type: 'loop_messages_reset' }));
	await waitForPendingMessages(2);
	await answerMessages(1, [loopMessage(80, 'First summary')], page(1, { 80: 2 }, [
		{ page: 1, isNewest: true, messageCount: 1 },
		{ page: 2, isNewest: false, sourceCompactionSeq: 80, messageCount: 1 },
	]));
	await act(async () => pendingLogs[0]!.resolve(json({ ok: true, data: { message: { ...original, compactedBy: 90 }, logs: [] } })));
	expect(pendingMessages[2]?.path).not.toContain('page=');
	const pages = [{ page: 1, isNewest: true, messageCount: 1 }, { page: 2, isNewest: false, sourceCompactionSeq: 90, messageCount: 1 }];
	await answerMessages(2, [loopMessage(90, 'Latest summary')], page(1, { 90: 2 }, pages));
	await act(async () => pendingLogs[1]!.resolve(json({ ok: true, data: { message: { ...original, compactedBy: 90 }, logs: [] } })));
	expect(pendingMessages[3]?.path).toContain('page=2');
	await answerMessages(3, [{ ...original, compactedBy: 90 }], page(2, { 90: 2 }, pages));
	expect(container.querySelector('.agent-log-archive')?.textContent).toContain('Watched row');
});

it('ignores a watched row lookup after a newer snapshot', async () => {
	const original = loopMessage(41, 'Watched row');
	await answerMessages(0, [original]);
	await act(async () => MonitorSocket.instances.at(-1)!.emit({ type: 'loop_messages_reset' }));
	await waitForPendingMessages(2);
	await answerMessages(1, [loopMessage(80, 'New summary')], page(1, { 80: 2 }, [
		{ page: 1, isNewest: true, messageCount: 1 },
		{ page: 2, isNewest: false, sourceCompactionSeq: 80, messageCount: 1 },
	]));
	const refresh = [...container.querySelectorAll<HTMLButtonElement>('button')].find(button => button.textContent === 'Refresh log')!;
	await act(async () => refresh.click());
	await act(async () => pendingLogs[0]!.resolve(json({ ok: true, data: { message: { ...original, compactedBy: 80 }, logs: [] } })));
	await answerMessages(2, [original, loopMessage(81, 'Owner selected current context')]);
	expect(container.textContent).toContain('Owner selected current context');
	expect(pendingMessages).toHaveLength(3);
});

it('keeps the latest selected request when detail responses arrive out of order', async () => {
	const first = loopMessage(1, 'First response'); const second = loopMessage(2, 'Second response');
	await act(async () => pendingMessages[0]!.resolve({ messages: [first, second], entries: [first, second].map((message, index) => ({ kind: 'message', position: index + 1, message, author: { kind: 'model' }, requestId: `request-${index}`, sessionId: null, attempts: null })), page: page(1, {}, [{ page: 1, messageCount: 2 }]) }));
	const buttons = container.querySelectorAll<HTMLButtonElement>('.agent-log-info');
	await act(async () => { buttons[0]!.click(); buttons[1]!.click(); });
	expect(pendingRequests).toHaveLength(1);
	expect(pendingRequests[0]?.path).toContain('/requests/request-1');
	await act(async () => pendingRequests[0]!.resolve(json({ ok: true, data: { request: { ...requestFixture, id: 'request-1' } } })));
	expect(container.querySelector('.modal')?.textContent).toContain('I must include the thread reference.');
	expect(container.querySelector('.modal')?.textContent).not.toContain('The exact request is not retained.');
	expect(pendingRequests).toHaveLength(1);
});


async function confirmManualCompaction(origin: 'provider_response' | 'compaction'): Promise<void> {
	const row = { ...loopMessage(1, 'Kept history'), origin };
	await answerMessages(0, [row]);
	runtimeStatus = 'idle';
	await act(async () => MonitorSocket.instances[0]!.open());
	await answerMessages(1, [row]);
	const button = [...container.querySelectorAll('button')].find(item => item.textContent === 'Compact chat')!;
	expect(button.disabled).toBe(false);
	await act(async () => button.click());
	const confirm = [...container.querySelectorAll<HTMLButtonElement>('.modal button')].find(item => item.textContent === 'Compact chat')!;
	await act(async () => confirm.click());
	expect(pendingCompactions).toHaveLength(1);
	expect(pendingCompactions[0]).toMatchObject({ method: 'POST', path: `/api/me/bots/${bot.id}/runtime/compact?async=1` });
}

it('follows the accepted session past stale snapshots, batch events, and socket loss', async () => {
	vi.useFakeTimers();
	await confirmManualCompaction('provider_response');
	const button = (text: string) => [...document.querySelectorAll<HTMLButtonElement>('button')].find(item => item.textContent === text)!;
	expect(button('Compact chat').disabled).toBe(true);
	expect(button('Run tick now').disabled).toBe(true);
	expect(button('Reset loop').disabled).toBe(true);
	const session = { sessionId: 'accepted', runId: 'manual-run' };
	const pending: ManualCompactionStatus = { ...session, outcome: { kind: 'pending' } };
	const snapshot = (manualCompaction: ManualCompactionStatus): { status: PanelRuntimeStatus } =>
		({ status: { botId: bot.id, enabled: true, status: 'idle', manualCompaction } });
	const rows = [loopMessage(1, 'Kept history')];
	await act(async () => pendingCompactions[0]!.resolve(json({ ok: true, data: { compaction: { kind: 'accepted', ...session } } }, 202)));
	await answerMessages(2, rows, undefined, snapshot({ ...session, sessionId: 'older', outcome: { kind: 'succeeded', summarySeq: 6 } }));
	expect(pendingSessions[0]?.path).toContain('/compaction-sessions/accepted?status=1');
	await act(async () => pendingSessions[0]!.resolve(json({ ok: true, data: { compaction: pending } })));
	expect(container.textContent).toContain('Compacting loop chat...');
	expect(container.textContent).not.toContain('Chat compacted.');
	await act(async () => {
		const socket = MonitorSocket.instances[0]!;
		socket.emit({ type: 'event', event: { ...runtimeEvent(1, session.runId, 'compaction'), payload: { mode: 'manual', status: 'pending', batchIndex: 0 } } });
		socket.emit({ type: 'loop_messages_reset' });
		socket.emit({ type: 'event', event: { ...runtimeEvent(2, session.runId, 'compaction'), payload: { mode: 'manual', status: 'pending', batchIndex: 1 } } });
	});
	expect(container.textContent).toContain('Batch 2.');
	expect(container.textContent).not.toContain('Loop context compacted.');
	await act(async () => vi.advanceTimersByTimeAsync(500));
	await answerMessages(3, rows, undefined, snapshot(pending));
	await act(async () => button('Chat view').click());
	await act(async () => document.querySelector<HTMLButtonElement>('[aria-label="More"]')!.click());
	expect(button('Compact chat').disabled).toBe(true);
	expect(button('Run').disabled).toBe(true);
	await act(async () => {
		MonitorSocket.instances.at(-1)!.close();
		await vi.advanceTimersByTimeAsync(5_500);
	});
	const settled = { ...session, outcome: { kind: 'partial' as const, summarySeqs: [2], message: 'Compaction timed out. Try again later.' } };
	await answerMessages(4, [loopMessage(2, 'Committed summary')], undefined, snapshot(settled));
	expect(container.textContent).toContain('Some history was compacted. Compaction timed out.');
	expect(container.textContent).toContain('Committed summary');
	expect(button('Compact chat').disabled).toBe(false);
	await act(async () => vi.advanceTimersByTimeAsync(500));
	expect(pendingMessages.length).toBeGreaterThan(5);
	expect(pendingCompactions).toHaveLength(1);
});

it.each(['manual', 'auto'] as const)('settles the %s observer after reset overtakes a slow pending read', async mode => {
	vi.useFakeTimers();
	const runId = 'compaction-run';
	const status: PanelRuntimeStatus = { botId: bot.id, enabled: true, status: 'idle' };
	if (mode === 'auto') {
		status.status = 'running';
		status.activeRunId = runId;
	}
	const history = [loopMessage(1, 'Original history')];
	await answerMessages(0, history, undefined, { status });
	const socket = MonitorSocket.instances[0]!;
	await act(async () => socket.emit({
		type: 'event',
		event: { ...runtimeEvent(1, runId, 'compaction'), payload: { mode, status: 'pending' } },
	}));
	if (mode === 'manual') expect(container.textContent).not.toContain('Compacting loop context...');
	else expect(container.textContent).toContain('Compacting loop context...');
	await act(async () => vi.advanceTimersByTimeAsync(500));
	expect(pendingMessages).toHaveLength(2);

	// The worker broadcasts reset at commit. The in-flight response still
	// describes the state before the commit, with no completion frame to pair.
	await act(async () => socket.emit({ type: 'loop_messages_reset' }));
	const session = { sessionId: 'observer-session', runId };
	await answerMessages(1, history, undefined, { status: mode === 'auto' ? status : {
		...status, manualCompaction: { ...session, outcome: { kind: 'pending' } },
	} });
	await act(async () => vi.advanceTimersByTimeAsync(500));
	expect(pendingMessages).toHaveLength(3);
	await answerMessages(2, [{ ...loopMessage(2, 'Committed summary'), origin: 'compaction', runId }], undefined, {
		through: 1,
		status: mode === 'auto' ? status : {
			...status, manualCompaction: { ...session, outcome: { kind: 'succeeded', summarySeq: 2 } },
		},
	});
	expect(container.textContent).toContain('Committed summary');
	expect(container.textContent).not.toContain('Compacting loop context...');
	expect(container.textContent).not.toContain('Compacting loop chat...');
	if (mode === 'manual') expect(container.querySelector('.runtime-message[role="status"]')?.textContent)
		.toContain('Chat compacted. Open the session log');
	await act(async () => vi.advanceTimersByTimeAsync(15_000));
	expect(pendingMessages).toHaveLength(3);
	expect(pendingCompactions).toHaveLength(0);
});

it.each(['compaction', 'tick_failed'] as const)('clears automatic progress on a %s failure without a history reset', async type => {
	vi.useFakeTimers();
	const runId = 'automatic-failure';
	await answerMessages(0, [], undefined, { status: { botId: bot.id, enabled: true, status: 'running', activeRunId: runId } });
	const socket = MonitorSocket.instances[0]!;
	await act(async () => socket.emit({
		type: 'event', event: { ...runtimeEvent(1, runId, 'compaction'), payload: { mode: 'auto', status: 'pending' } },
	}));
	expect(container.textContent).toContain('Compacting loop context...');
	await act(async () => vi.advanceTimersByTimeAsync(500));
	expect(pendingMessages).toHaveLength(2);
	await act(async () => socket.emit({
		type: 'event', event: { ...runtimeEvent(type === 'compaction' ? 1 : 2, runId, type), payload: { mode: 'auto', status: 'failed' } },
	}));
	expect(container.textContent).not.toContain('Compacting loop context...');
	if (type === 'compaction') expect(container.textContent).toContain('Loop context compaction failed.');
	await answerMessages(1, [], undefined, { status: { botId: bot.id, enabled: true, status: 'running', activeRunId: runId } });
	await act(async () => vi.advanceTimersByTimeAsync(500));
	await answerMessages(2, [], undefined, { status: { botId: bot.id, enabled: true, status: 'failed' } });
	expect(container.textContent).not.toContain('Compacting loop context...');
});

it('adopts pending work on reload and polls even with a connected socket', async () => {
	vi.useFakeTimers();
	const status: PanelRuntimeStatus = {
		botId: bot.id, enabled: true, status: 'idle',
		manualCompaction: { sessionId: 'reload', runId: 'run', outcome: { kind: 'pending' } },
	};
	await answerMessages(0, [loopMessage(1, 'Kept history')], undefined, { status });
	expect(container.textContent).toContain('Compacting loop chat...');
	await act(async () => vi.advanceTimersByTimeAsync(5_500));
	expect(pendingMessages).toHaveLength(2);
	await answerMessages(1, [], undefined, {
		status: { ...status, manualCompaction: { sessionId: 'reload', runId: 'run', outcome: { kind: 'failed', message: 'Compaction was interrupted.' } } },
	});
	expect(container.textContent).toContain('Compaction was interrupted.');
	await act(async () => vi.advanceTimersByTimeAsync(500));
	const count = pendingMessages.length;
	await answerMessages(count - 1, []);
	await act(async () => vi.advanceTimersByTimeAsync(6_000));
	expect(pendingMessages).toHaveLength(count);
	expect(pendingCompactions).toHaveLength(0);
});

it.each([409, 524])('refreshes after an HTTP %s without treating an old result as this request', async status => {
	await confirmManualCompaction('provider_response');
	await act(async () => pendingCompactions[0]!.resolve(json({ ok: false, error: 'conflict', message: 'Could not confirm compaction.' }, status)));
	await answerMessages(2, [loopMessage(1, 'Kept history')], undefined, {
		status: {
			botId: bot.id, enabled: true, status: 'idle',
			manualCompaction: { sessionId: 'older', runId: 'older-run', outcome: { kind: 'succeeded', summarySeq: 6 } },
		},
	});
	expect(container.textContent).toContain('Could not confirm compaction.');
	expect(container.textContent).not.toContain('Chat compacted.');
	expect(pendingCompactions).toHaveLength(1);
});

it('reports a missing accepted session even when the current session succeeded', async () => {
	await confirmManualCompaction('provider_response');
	await act(async () => pendingCompactions[0]!.resolve(json({
		ok: true, data: { compaction: { kind: 'accepted', sessionId: 'accepted', runId: 'manual' } },
	}, 202)));
	await answerMessages(2, [loopMessage(2, 'Current history')], undefined, {
		status: {
			botId: bot.id, enabled: true, status: 'idle',
			manualCompaction: { sessionId: 'newer', runId: 'newer-run', outcome: { kind: 'succeeded', summarySeq: 2 } },
		},
	});
	expect(pendingSessions[0]?.path).toContain('/compaction-sessions/accepted?status=1');
	await act(async () => pendingSessions[0]!.resolve(json({ ok: false, error: 'not_found', message: 'The compaction session is not retained.' }, 404)));
	expect(container.textContent).toContain('The compaction session is not retained.');
	expect(container.textContent).not.toContain('Chat compacted.');
	expect(pendingSessions).toHaveLength(1);
	expect(pendingCompactions).toHaveLength(1);
});

it('shows a manual compaction error without reporting success or losing history', async () => {
	await confirmManualCompaction('provider_response');
	const message = 'Compaction could not produce a shorter summary.';
	const usageFetches = tokenUsagePaths.length;
	await act(async () => pendingCompactions[0]!.resolve(json({ ok: false, error: 'bad_request', message, details: { compactionFailure: { kind: 'validation', issue: 'non_reducing_compaction', message } } }, 422)));
	expect(tokenUsagePaths).toHaveLength(usageFetches);
	expect(container.textContent).toContain(message);
	expect(container.textContent).toContain('Kept history');
	expect(container.textContent).not.toContain('Compacted 1 loop chat message');
	expect(container.querySelector('.modal')).toBeNull();
	expect(pendingMessages).toHaveLength(3);
});

it('shows nothing to compact and keeps the summary after the manual request', async () => {
	await confirmManualCompaction('compaction');
	const usageFetches = tokenUsagePaths.length;
	await act(async () => pendingCompactions[0]!.resolve(json({ ok: true, data: { compacted: { messageCount: 0 } } })));
	await answerMessages(2, [{ ...loopMessage(1, 'Kept history'), origin: 'compaction' }]);
	expect(tokenUsagePaths).toHaveLength(usageFetches);
	expect(container.textContent).toContain('There is no new loop history to compact.');
	expect(container.textContent).toContain('Kept history');
	expect(container.textContent).not.toContain('Compacted 1 loop chat message');
	expect(container.querySelector('.modal')).toBeNull();
});

it('keeps the monitor and restores the Loop scroll offset when chat view closes', async () => {
	vi.stubGlobal('matchMedia', () => ({ matches: false }));
	await answerMessages(0, [loopMessage(1, 'A retained response')]);
	const log = container.querySelector<HTMLDivElement>('.agent-log-scroll')!;
	log.scrollTop = 123;
	const entry = [...container.querySelectorAll<HTMLButtonElement>('button')].find(button => button.textContent === 'Chat view')!;
	await act(async () => entry.click());
	expect(container.querySelector('.loop-chat')).not.toBeNull(); expect(MonitorSocket.instances).toHaveLength(1);
	await act(async () => { history.replaceState({}, '', '/'); window.dispatchEvent(new PopStateEvent('popstate')); });
	expect(container.querySelector('.loop-chat')).toBeNull(); expect(container.querySelector('.agent-log-scroll')!.scrollTop).toBe(123);
	expect(MonitorSocket.instances).toHaveLength(1);
});
it('keeps a pasted archive selection when the monitor opens before the first snapshot', async () => {
	vi.stubGlobal('matchMedia', () => ({ matches: false }));
	await act(async () => root.unmount()); pendingMessages = [];
	history.replaceState({}, '', '/w/local/u/runtime-dom/loop?page=2&view=chat'); root = createRoot(container);
	await act(async () => root.render(<BotRuntimePanel bot={bot} busy={false} onSave={async () => true} />));
	expect(pendingMessages).toHaveLength(0);
	await act(async () => MonitorSocket.instances.at(-1)!.open());
	expect(pendingMessages[0]!.path).toContain('page=2');
	const archive = page(2, { 50: 2 }, [{ page: 1, messageCount: 1 }, { page: 2, messageCount: 1, sourceCompactionSeq: 50 }]);
	await answerMessages(0, [loopMessage(4, 'Selected archive')], archive);
	expect(container.textContent).toContain('Selected archive'); expect(container.textContent).not.toContain('Stale archive');
	expect(container.textContent).toContain('Page 1 · archive');
});
it('restores the entry scroll offset after Back reloads its page', async () => {
	vi.stubGlobal('matchMedia', () => ({ matches: false }));
	history.replaceState({}, '', '/w/local/u/runtime-dom/loop');
	const pages = [{ page: 1, messageCount: 1 }, { page: 2, messageCount: 1, sourceCompactionSeq: 50 }];
	await answerMessages(0, [loopMessage(10, 'Newest response')], page(1, { 50: 2 }, pages));
	container.querySelector('.agent-log-scroll')!.scrollTop = 123;
	await act(async () => [...container.querySelectorAll<HTMLButtonElement>('button')].find(button => button.textContent === 'Chat view')!.click());
	await act(async () => container.querySelector<HTMLButtonElement>('.chat-page-chip')!.click());
	await act(async () => [...container.querySelectorAll<HTMLButtonElement>('.loop-chat-pages button')].find(button => button.textContent === 'Page 1')!.click());
	await answerMessages(1, [loopMessage(4, 'Archive response')], page(2, { 50: 2 }, pages));
	await act(async () => { history.replaceState({}, '', '/w/local/u/runtime-dom/loop'); window.dispatchEvent(new PopStateEvent('popstate')); });
	await answerMessages(2, [loopMessage(10, 'Newest response')], page(1, { 50: 2 }, pages));
	expect(container.querySelector('.agent-log-scroll')!.scrollTop).toBe(123);
});

it('keeps the bottom pin at the 24 px boundary', async () => {
	await answerMessages(0, [loopMessage(1, 'First response')]);
	const log = container.querySelector('.agent-log-scroll')!;
	Object.defineProperties(log, { scrollHeight: { configurable: true, value: 1000 }, clientHeight: { configurable: true, value: 400 }, scrollTop: { configurable: true, writable: true, value: 576 } });
	await act(async () => log.dispatchEvent(new Event('scroll')));
	const bottom = vi.spyOn(runtimeUtils, 'scrollLogToBottom');
	await act(async () => MonitorSocket.instances.at(-1)!.emit({ type: 'loop_message', loopMessage: loopMessage(2, 'Another response') }));
	expect(bottom).toHaveBeenCalled();
});

async function openChatWithPrependedArchive() {
	vi.stubGlobal('matchMedia', () => ({ matches: false }));
	const pages = [{ page: 1, messageCount: 1 }, { page: 2, messageCount: 1, sourceCompactionSeq: 50 }];
	await answerMessages(0, [loopMessage(10, 'Newest retained content')], page(1, { 50: 2 }, pages));
	await act(async () => [...container.querySelectorAll<HTMLButtonElement>('button')].find(button => button.textContent === 'Chat view')!.click());
	await act(async () => [...container.querySelectorAll<HTMLButtonElement>('button')].find(button => button.textContent === 'Load page 1')!.click());
	await answerMessages(1, [loopMessage(4, 'Prepended archive content')], page(2, { 50: 2 }, pages));
}
it('selects the main section rather than the whole log after prepending', async () => {
	await openChatWithPrependedArchive();
	const main = container.querySelector('[data-chat-page="1"]')!;
	const scroll = vi.spyOn(main, 'scrollIntoView');
	await act(async () => container.querySelector<HTMLButtonElement>('.chat-page-chip')!.click());
	await act(async () => [...container.querySelectorAll<HTMLButtonElement>('.loop-chat-pages button')].find(button => button.textContent === 'Page 2')!.click());
	expect(scroll).toHaveBeenCalledWith({ block: 'start' });
});
it('removes prepended archive content after a history-cleared monitor frame', async () => {
	await openChatWithPrependedArchive(); expect(container.textContent).toContain('Prepended archive content');
	await act(async () => MonitorSocket.instances.at(-1)!.emit({ type: 'history_cleared' }));
	expect(container.textContent).not.toContain('Prepended archive content');
	expect(container.querySelectorAll('[data-chat-page]')).toHaveLength(1);
});
it('scopes the compaction shortcut to the selected main page', async () => {
	vi.stubGlobal('matchMedia', () => ({ matches: false }));
	const previous = globalThis.fetch;
	vi.stubGlobal('fetch', (input: RequestInfo | URL, init?: RequestInit) => String(input).includes('/runtime/compaction-sessions/') ? Promise.resolve(json({ ok: false, error: 'not_found', message: 'No retained session' }, 404)) : previous(input, init));
	const pages = [{ page: 1, messageCount: 1 }, { page: 2, messageCount: 1, sourceCompactionSeq: 50 }, { page: 3, messageCount: 1, sourceCompactionSeq: 25 }];
	const notice = (id: string): AgentLogEntry => ({ kind: 'notice', position: 1, notice: { kind: 'compaction_started', sessionId: id, outcome: { kind: 'succeeded', summarySeq: 50 }, createdAt: '2026-08-23T00:00:00.000Z', requestCount: 1, attemptCount: 1 } });
	await answerMessages(0, [loopMessage(80, 'Current summary')], page(1, { 50: 2, 25: 3 }, pages));
	const pageTwo = container.querySelector<HTMLAnchorElement>('a[title^="Open loop page 2"]')!;
	await act(async () => pageTwo.dispatchEvent(new MouseEvent('click', { bubbles: true, cancelable: true })));
	await act(async () => pendingMessages[1]!.resolve({ messages: [], entries: [notice('selected-session')], page: page(2, { 50: 2, 25: 3 }, pages) }));
	await act(async () => [...container.querySelectorAll<HTMLButtonElement>('button')].find(button => button.textContent === 'Chat view')!.click());
	await act(async () => [...container.querySelectorAll<HTMLButtonElement>('button')].find(button => button.textContent === 'Load page 1')!.click());
	await act(async () => pendingMessages[2]!.resolve({ messages: [], entries: [notice('older-session')], page: page(3, { 50: 2, 25: 3 }, pages) }));
	const selected = container.querySelector('#loop-session-selected-session')!, older = container.querySelector('#loop-session-older-session')!;
	const selectedScroll = vi.spyOn(selected, 'scrollIntoView'), olderScroll = vi.spyOn(older, 'scrollIntoView');
	await act(async () => container.querySelector<HTMLButtonElement>('.chat-page-chip')!.click());
	await act(async () => [...container.querySelectorAll<HTMLButtonElement>('button')].find(button => button.textContent === 'Open the compaction notice for page 2')!.click());
	expect(selectedScroll).toHaveBeenCalledWith({ block: 'center' }); expect(olderScroll).not.toHaveBeenCalled();
});
it('loads the visible archive when exiting a pasted chat link in place', async () => {
	vi.stubGlobal('matchMedia', () => ({ matches: false }));
	await act(async () => root.unmount()); pendingMessages = [];
	history.replaceState({}, '', '/w/local/u/runtime-dom/loop?view=chat'); root = createRoot(container);
	await act(async () => root.render(<BotRuntimePanel bot={bot} busy={false} onSave={async () => true} />));
	await act(async () => MonitorSocket.instances.at(-1)!.open());
	const pages = [{ page: 1, messageCount: 1 }, { page: 2, messageCount: 1, sourceCompactionSeq: 50 }];
	await answerMessages(0, [loopMessage(10, 'Newest content')], page(1, { 50: 2 }, pages));
	await act(async () => [...container.querySelectorAll<HTMLButtonElement>('button')].find(button => button.textContent === 'Load page 1')!.click());
	const archived = { ...loopMessage(4, 'Visible archive content'), compactedBy: 50 };
	await answerMessages(1, [archived], page(2, { 50: 2 }, pages));
	const log = container.querySelector('.loop-chat-log')!;
	vi.spyOn(log, 'getBoundingClientRect').mockReturnValue({ top: 50 } as DOMRect);
	for (const section of log.querySelectorAll('[data-chat-page]')) vi.spyOn(section, 'getBoundingClientRect').mockReturnValue({ bottom: 200 } as DOMRect);
	await act(async () => new Promise<void>(resolve => window.requestAnimationFrame(() => resolve())));
	await act(async () => log.dispatchEvent(new Event('scroll')));
	expect(new URLSearchParams(location.search).get('page')).toBe('2');
	await act(async () => container.querySelector<HTMLButtonElement>('[aria-label="Exit chat view"]')!.click());
	expect(pendingMessages[2]!.path).toContain('page=2');
	await answerMessages(2, [archived], page(2, { 50: 2 }, pages));
	expect(container.querySelector('.loop-chat')).toBeNull();
	expect(container.querySelector('.agent-log-caption')?.textContent).toBe('archive');
	expect(container.textContent).toContain('Visible archive content');
});


it('guards injection in the shared controller across both views', async () => {
	vi.stubGlobal('matchMedia', () => ({ matches: false }));
	let finish!: (response: Response) => void;
	const previous = globalThis.fetch;
	const requests = vi.fn(() => new Promise<Response>(resolve => { finish = resolve; }));
	vi.stubGlobal('fetch', (input: RequestInfo | URL, init?: RequestInit) => String(input).endsWith('/runtime/inject') ? requests() : previous(input, init));
	await answerMessages(0, [loopMessage(10, 'Newest content')]);
	const field = container.querySelector<HTMLInputElement>('[aria-label="Inject a thought or focus"]')!;
	await act(async () => {
		Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value')!.set!.call(field, 'One thought');
		field.dispatchEvent(new Event('input', { bubbles: true }));
	});
	const form = field.form!;
	await act(async () => {
		form.dispatchEvent(new Event('submit', { bubbles: true, cancelable: true }));
		form.dispatchEvent(new Event('submit', { bubbles: true, cancelable: true }));
	});
	expect(requests).toHaveBeenCalledOnce();
	expect(form.querySelector<HTMLButtonElement>('[type="submit"]')!.disabled).toBe(true);
	await act(async () => container.querySelector<HTMLButtonElement>('.loop-chat-enter')!.click());
	expect(container.querySelector<HTMLButtonElement>('[aria-label="Inject"]')!.disabled).toBe(true);
	await act(async () => container.querySelector('form')!.dispatchEvent(new Event('submit', { bubbles: true, cancelable: true })));
	expect(requests).toHaveBeenCalledOnce();
	await act(async () => finish(json({ ok: false, error: 'unavailable', message: 'Try again' }, 503)));
	expect(container.querySelector<HTMLButtonElement>('[aria-label="Inject"]')!.disabled).toBe(false);
	expect(container.querySelector('textarea')!.value).toBe('One thought');
	await act(async () => container.querySelector('form')!.dispatchEvent(new Event('submit', { bubbles: true, cancelable: true })));
	expect(requests).toHaveBeenCalledTimes(2);
	await act(async () => finish(json({ ok: true, data: {} })));
	expect(container.querySelector('textarea')!.value).toBe('');
});

function markdownEntry(seq: number, content: string, author: AgentLogAuthor = { kind: 'model' }): Extract<AgentLogEntry, { kind: 'message' }> {
	const entry = messageFixture(seq, author, content);
	entry.requestId = author.kind === 'model' ? `request-${seq}` : null;
	if (author.kind === 'tool_result') entry.message.message.tool_call_id = `call-${seq}`;
	return entry;
}

function jsonToolEntry(seq: number): Extract<AgentLogEntry, { kind: 'message' }> {
	const entry = markdownEntry(seq, '{"unrecognized":true}', { kind: 'tool_result', synthetic: false });
	entry.message.contentFormat = 'json';
	return entry;
}

async function showEntries(entries: AgentLogEntry[]): Promise<void> {
	await act(async () => pendingMessages[0]!.resolve({
		messages: entries.flatMap(entry => entry.kind === 'message' ? [entry.message] : []),
		entries,
		page: page(1, {}, [{ page: 1, messageCount: entries.length }]),
	}));
}

it('does not parse visible markdown while the classic inject field changes', async () => {
	const entries = [
		markdownEntry(1, 'Markdown message'),
		markdownEntry(2, 'Second markdown'),
		markdownEntry(3, '### Markdown tool', { kind: 'tool_result', synthetic: false }),
		jsonToolEntry(4),
	];
	await showEntries(entries);
	expect(container.textContent).toContain('"unrecognized"');
	expect(takeMarkdownTexts()).toEqual(['Markdown message', 'Second markdown', '### Markdown tool']);
	const field = container.querySelector<HTMLInputElement>('[aria-label="Inject a thought or focus"]')!;
	let draft = '';
	for (const char of 'Hello') {
		draft += char;
		await act(async () => {
			Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value')!.set!.call(field, draft);
			field.dispatchEvent(new Event('input', { bubbles: true }));
		});
	}
	expect(field.value).toBe('Hello');
	expect(takeMarkdownTexts()).toEqual([]);
});

it('does not parse unchanged markdown for an identical snapshot, and parses one changed message', async () => {
	await remount(bot, { fakeTimers: true });
	const kept = markdownEntry(1, 'Kept markdown');
	const other = markdownEntry(2, 'Other markdown');
	const tool = markdownEntry(3, '### Tool markdown', { kind: 'tool_result', synthetic: false });
	const entries = [kept, other, tool];
	const responsePage = page(1, {}, [{ page: 1, messageCount: entries.length }]);
	await showEntries(entries);
	expect(takeMarkdownTexts()).toEqual(['Kept markdown', 'Other markdown', '### Tool markdown']);
	const refresh = [...container.querySelectorAll<HTMLButtonElement>('button')].find((button) => button.textContent === 'Refresh log')!;
	await act(async () => refresh.click());
	expect(pendingMessages).toHaveLength(2);
	await act(async () => pendingMessages[1]!.resolve(structuredClone({
		messages: entries.map(entry => entry.message),
		entries,
		page: responsePage,
	})));
	expect(takeMarkdownTexts()).toEqual([]);
	await act(async () => refresh.click());
	const changed = structuredClone({
		messages: entries.map(entry => entry.message),
		entries,
		page: responsePage,
	});
	const changedEntry = changed.entries[0];
	if (!changedEntry || changedEntry.kind !== 'message') throw new Error('expected a message entry');
	changedEntry.message.message.content = 'Changed markdown';
	changed.messages[0]!.message.content = 'Changed markdown';
	await act(async () => pendingMessages[2]!.resolve(changed));
	expect(takeMarkdownTexts()).toEqual(['Changed markdown']);
});

it('does not parse completed markdown when a stream delta arrives', async () => {
	const completed = [
		markdownEntry(1, 'Completed one'),
		markdownEntry(2, 'Completed two'),
		markdownEntry(3, '### Completed tool', { kind: 'tool_result', synthetic: false }),
	];
	await showEntries(completed);
	takeMarkdownTexts();
	await act(async () => streamDelta(MonitorSocket.instances[0]!, 'live-growth', 'Live partial', 1));
	const recorded = takeMarkdownTexts();
	expect(recorded.length).toBeGreaterThan(0);
	expect(recorded.every(text => text === 'Live partial')).toBe(true);
	expect(container.textContent).toContain('Completed one');
	expect(container.textContent).toContain('Live partial');
});

it('reconnects the pin observer when the composer grows just after entering chat', async () => {
	vi.stubGlobal('matchMedia', () => ({ matches: false }));
	const observers: { targets: Set<Element>; callback: ResizeObserverCallback; disconnected: boolean }[] = [];
	vi.stubGlobal('ResizeObserver', class {
		item: typeof observers[number];
		constructor(callback: ResizeObserverCallback) { this.item = { callback, targets: new Set(), disconnected: false }; observers.push(this.item); }
		observe(target: Element) { this.item.targets.add(target); }
		disconnect() { this.item.disconnected = true; }
	});
	await answerMessages(0, [loopMessage(10, 'Newest content')]);
	const normal = container.querySelector('.agent-log-scroll')!;
	await act(async () => container.querySelector<HTMLButtonElement>('.loop-chat-enter')!.click());
	const chatLog = container.querySelector<HTMLElement>('.loop-chat-log')!;
	let height = 500;
	Object.defineProperty(chatLog, 'scrollHeight', { configurable: true, get: () => height });
	const observer = observers.find(item => !item.disconnected && item.targets.has(chatLog));
	expect(observer).toBeDefined();
	expect(observers.filter(item => item.targets.has(normal)).every(item => item.disconnected)).toBe(true);
	height += 70;
	await act(async () => {
		observer!.callback([], {} as ResizeObserver);
		await new Promise<void>(resolve => requestAnimationFrame(() => resolve()));
	});
	expect(chatLog.scrollTop).toBe(570);
});

it.each(['Refresh log', 'reconnect'])('refreshes loaded archives by source after %s misses a deletion', async trigger => {
	vi.stubGlobal('matchMedia', () => ({ matches: false }));
	const pages = [{ page: 1, messageCount: 1 }, { page: 2, messageCount: 2, sourceCompactionSeq: 50 }];
	await answerMessages(0, [loopMessage(10, 'Newest content')], page(1, { 50: 2 }, pages));
	await act(async () => container.querySelector<HTMLButtonElement>('.loop-chat-enter')!.click());
	await act(async () => [...container.querySelectorAll<HTMLButtonElement>('button')].find(button => button.textContent === 'Load page 1')!.click());
	await answerMessages(1, [{ ...loopMessage(4, 'Deleted elsewhere'), compactedBy: 50 }, { ...loopMessage(5, 'Still retained'), compactedBy: 50 }], page(2, { 50: 2 }, pages));
	expect(container.textContent).toContain('Deleted elsewhere');
	if (trigger === 'reconnect') await act(async () => MonitorSocket.instances.at(-1)!.open());
	else {
		await act(async () => container.querySelector<HTMLButtonElement>('[aria-label="More"]')!.click());
		await act(async () => [...container.querySelectorAll<HTMLButtonElement>('button')].find(button => button.textContent === 'Refresh log')!.click());
	}
	const freshPages = [pages[0]!, { ...pages[1]!, messageCount: 1 }];
	await answerMessages(2, [loopMessage(10, 'Newest content')], page(1, { 50: 2 }, freshPages));
	expect(pendingMessages[3]!.path).toContain('page=2');
	await answerMessages(3, [{ ...loopMessage(5, 'Still retained'), compactedBy: 50 }], page(2, { 50: 2 }, freshPages));
	expect(container.querySelectorAll('[data-chat-page]')).toHaveLength(2);
	expect(container.textContent).not.toContain('Deleted elsewhere');
	expect(container.textContent).toContain('Still retained');
});

it('keeps the watched archive and marks a failed refresh at scroll offset zero', async () => {
	history.replaceState({}, '', '/w/local/u/runtime-dom/loop');
	vi.stubGlobal('matchMedia', () => ({ matches: false }));
	const previous = globalThis.fetch;
	let failArchive = false;
	vi.stubGlobal('fetch', (input: RequestInfo | URL, init?: RequestInit) => failArchive && String(input).includes('/runtime/messages?page=2&panel=page')
		? Promise.resolve(json({ ok: false, error: 'unavailable', message: 'Archive unavailable' }, 422)) : previous(input, init));
	const pages = [{ page: 1, messageCount: 1 }, { page: 2, messageCount: 1, sourceCompactionSeq: 50 }];
	await answerMessages(0, [loopMessage(10, 'Newest content')], page(1, { 50: 2 }, pages));
	await act(async () => container.querySelector<HTMLButtonElement>('.loop-chat-enter')!.click());
	await act(async () => [...container.querySelectorAll<HTMLButtonElement>('button')].find(button => button.textContent === 'Load page 1')!.click());
	await answerMessages(1, [{ ...loopMessage(4, 'Watched archive content'), compactedBy: 50 }], page(2, { 50: 2 }, pages));
	const log = container.querySelector<HTMLElement>('.loop-chat-log')!;
	vi.spyOn(log, 'getBoundingClientRect').mockReturnValue({ top: 50 } as DOMRect);
	for (const section of log.querySelectorAll('[data-chat-page]')) vi.spyOn(section, 'getBoundingClientRect').mockReturnValue({ bottom: 200 } as DOMRect);
	await act(async () => new Promise<void>(resolve => requestAnimationFrame(() => resolve())));
	log.scrollTop = 0;
	await act(async () => log.dispatchEvent(new Event('scroll')));
	expect(container.querySelector('.chat-page-chip')?.textContent).toBe('Page 1 · archive');
	failArchive = true;
	await act(async () => container.querySelector<HTMLButtonElement>('[aria-label="More"]')!.click());
	await act(async () => [...container.querySelectorAll<HTMLButtonElement>('button')].find(button => button.textContent === 'Refresh log')!.click());
	await answerMessages(2, [loopMessage(10, 'Newest content')], page(1, { 50: 2 }, pages));
	expect(log.scrollTop).toBe(0);
	expect(container.textContent).toContain('Watched archive content');
	expect(container.textContent).toContain('Failed to refresh an archive. Showing its saved messages. Try Refresh log again.');
	expect(container.querySelector('.chat-page-chip')?.textContent).toBe('Page 1 · archive');
	expect(new URLSearchParams(location.search).get('page')).toBe('2');
	expect(container.querySelector('.loop-chat-archive-hint')).not.toBeNull();
	await act(async () => container.querySelector<HTMLButtonElement>('[aria-label="More"]')!.click());
	expect([...container.querySelectorAll<HTMLButtonElement>('button')].find(button => button.textContent === 'Compact chat')!.disabled).toBe(true);
});


it.each([true, false])('replays actual typed runtime reasoning after an older snapshot when completed=%s', async completed => {
	const output = await reasoningRuntimeOutput(completed);
	await answerMessages(0, []);
	const socket = MonitorSocket.instances.at(-1)!;
	await act(async () => { for (const event of output.events.slice(0, 2)) socket.emit({ type: 'stream_delta', event }); });
	const refresh = [...container.querySelectorAll<HTMLButtonElement>('button')].find(button => button.textContent === 'Refresh log')!;
	await act(async () => refresh.click());
	await act(async () => { for (const event of output.events.slice(2)) socket.emit({ type: 'stream_delta', event }); });
	await act(async () => pendingMessages[1]!.resolve({ messages: [], entries: output.snapshots[1]!, page: page(1, {}, [{ page: 1, messageCount: 0 }]) }));
	const assertSafe = () => {
		const reasoning = container.querySelector('.agent-log-reasoning')!.textContent!;
		expect(reasoning).toContain('Readable thought.');
		expect(reasoning.match(/Looking at the result\./g)).toHaveLength(1);
		expect(reasoning).toContain('2 more parts are encrypted by the provider');
		expect(container.textContent).not.toContain('PRIVATE_ENCRYPTED_BYTES');
		expect(container.textContent).not.toContain('PRIVATE_FUTURE_TEXT');
	};
	assertSafe();
	await act(async () => refresh.click());
	await act(async () => pendingMessages[2]!.resolve({ messages: [], entries: output.snapshots.at(-1)!, page: page(1, {}, [{ page: 1, messageCount: 0 }]) }));
	assertSafe();
	await act(async () => refresh.click());
	await act(async () => pendingMessages[3]!.resolve({ messages: [], entries: output.settled, page: page(1, {}, [{ page: 1, messageCount: 0 }]) }));
	assertSafe();
});

function usageStats(model: string, promptTokens: number): BotTokenUsageStats {
	const totals = { requestCount: 1, promptTokens, completionTokens: 1, totalTokens: promptTokens + 1, cachedTokens: 0, reasoningTokens: 0, cost: null };
	return {
		generatedAt: '2026-10-24T12:06:00Z',
		windowStart: '2026-10-17T12:06:00Z',
		windowEnd: '2026-10-24T12:06:00Z',
		last24Hours: totals,
		last7Days: totals,
		dailyAverageTokens: promptTokens,
		dailyAverageDays: 1,
		buckets: [],
		models: [{ ...totals, model, providerName: 'Example provider', firstUsedAt: '2026-10-24T12:00:00Z', lastUsedAt: '2026-10-24T12:05:00Z' }],
		changeMarkers: [],
		contextWindow: {
			usedAt: '2026-10-24T12:05:00Z',
			runId: 'run',
			requestSeq: 1,
			model,
			requestedModel: model,
			contextWindowTokens: 16_000,
			promptTokens,
			baselineUsedAt: '2026-10-24T12:00:00Z',
			baselineRequestSeq: 1,
			baselinePromptTokens: promptTokens,
			initialTokens: promptTokens,
			ongoingTokens: 0,
			freeTokens: 16_000 - promptTokens,
			compactionCutoffTokens: 12_000,
			responseReserveTokens: 1_000,
		},
	};
}

function usageResponse(model: string, promptTokens: number): Response {
	return json({ ok: true, data: { usage: usageStats(model, promptTokens) } });
}

async function remount(next: BotSummary = bot, options?: { fakeTimers?: boolean }): Promise<void> {
	await act(async () => root.unmount());
	if (options?.fakeTimers) vi.useFakeTimers({ now: Date.now() });
	pendingMessages = [];
	pendingCompactions = [];
	pendingHistoryResets = [];
	pendingTokenUsage = [];
	tokenUsagePaths = [];
	pendingInference = [];
	pendingLogs = [];
	pendingRequests = [];
	MonitorSocket.instances = [];
	root = createRoot(container);
	await act(async () => root.render(<BotRuntimePanel bot={next} busy={false} onSave={async () => true} />));
	await act(async () => MonitorSocket.instances.at(-1)?.open());
}

async function openArchivePage(): Promise<void> {
	const pages = [
		{ page: 1, isNewest: true, messageCount: 1, fromSeq: 40, toSeq: 40, olderPage: 2 },
		{ page: 2, isNewest: false, messageCount: 1, fromSeq: 12, toSeq: 12, sourceCompactionSeq: 40, newerPage: 1 },
	];
	await answerMessages(0, [loopMessage(40, 'Current context')], page(1, { 40: 2 }, pages));
	const pageTwo = container.querySelector<HTMLAnchorElement>('a[title^="Open loop page 2"]')!;
	await act(async () => pageTwo.dispatchEvent(new MouseEvent('click', { bubbles: true, cancelable: true })));
	await answerMessages(1, [{ ...loopMessage(12, 'Selected archive'), compactedBy: 40 }], page(2, { 40: 2 }, pages));
}

describe('token usage refresh', () => {
	it('renders the log while token usage is still pending', async () => {
		holdTokenUsage = true;
		await remount();
		await answerMessages(0, [loopMessage(1, 'Visible before usage')]);
		expect(container.textContent).toContain('Visible before usage');
		expect(container.textContent).toContain('Loading current context...');
		expect(tokenUsagePaths).toHaveLength(1);
		expect(pendingTokenUsage).toHaveLength(1);
	});

	it('does not fetch token usage again when the socket opens during the first fetch', async () => {
		holdTokenUsage = true;
		await remount();
		await answerMessages(0, [loopMessage(1, 'Visible before usage')]);
		expect(tokenUsagePaths).toHaveLength(1);
		await act(async () => MonitorSocket.instances[0]!.open());
		expect(tokenUsagePaths).toHaveLength(1);
		await act(async () => pendingTokenUsage[0]!.resolve(usageResponse('startup-usage', 100)));
		await answerMessages(1, [loopMessage(1, 'Visible before usage')]);
		expect(tokenUsagePaths).toHaveLength(1);
		expect(container.textContent).toContain('startup-usage');
	});

	it('does not request token usage on an idle poll', async () => {
		runtimeStatus = 'idle';
		await remount(bot, { fakeTimers: true });
		await answerMessages(0, [loopMessage(1, 'Idle history')]);
		const before = tokenUsagePaths.length;
		await act(async () => { await vi.advanceTimersByTimeAsync(20_000); });
		expect(tokenUsagePaths).toHaveLength(before);
	});

	it('applies an in-flight usage result when a refresh starts', async () => {
		holdTokenUsage = true;
		await remount();
		await answerMessages(0, [loopMessage(1, 'Log before usage')]);
		expect(container.textContent).toContain('Loading current context...');
		const refresh = [...container.querySelectorAll<HTMLButtonElement>('button')].find((button) => button.textContent === 'Refresh log')!;
		await act(async () => refresh.click());
		// The usage GET is the one in flight. The refresh waits for it.
		expect(tokenUsagePaths).toHaveLength(1);
		expect(pendingMessages).toHaveLength(1);
		await act(async () => pendingTokenUsage[0]!.resolve(usageResponse('usage-still-applied', 3333)));
		expect(container.textContent).toContain('usage-still-applied');
		await answerMessages(1, [loopMessage(1, 'Log before usage')]);
		expect(container.textContent).toContain('Log before usage');
		expect(tokenUsagePaths).toHaveLength(2);
	});

	it('does not request token usage for a stream of loop messages', async () => {
		await remount(bot, { fakeTimers: true });
		await answerMessages(0, [loopMessage(1, 'Streaming history')]);
		expect(tokenUsagePaths).toHaveLength(1);
		expect(container.textContent).toContain('panel-usage');
		for (let second = 1; second <= 35; second += 1) {
			await act(async () => {
				await vi.advanceTimersByTimeAsync(700);
				MonitorSocket.instances.at(-1)!.emit({ type: 'loop_message', loopMessage: loopMessage(100 + second, `Frame ${second}`) });
			});
			await act(async () => { await vi.advanceTimersByTimeAsync(300); });
			if (pendingMessages.length > second) await answerMessages(second, [loopMessage(1, 'Streaming history')]);
		}
		expect(tokenUsagePaths).toHaveLength(1);
		expect(container.textContent).toContain('panel-usage');
	});

	it('requests token usage once when the same visit ends more than once', async () => {
		runtimeStatus = 'running';
		await remount(bot, { fakeTimers: true });
		const running = { botId: bot.id, enabled: true, status: 'running' as const, activeRunId: 'run-dup' };
		await answerMessages(0, [loopMessage(1, 'During the run')], undefined, { status: running });
		expect(tokenUsagePaths).toHaveLength(1);
		const socket = MonitorSocket.instances.at(-1)!;
		await act(async () => {
			socket.emit({ type: 'event', event: runtimeEvent(8, 'run-dup', 'tick_completed') });
			socket.emit({ type: 'event', event: runtimeEvent(9, 'run-dup', 'tick_completed') });
		});
		expect(tokenUsagePaths).toHaveLength(1);
		await act(async () => { await vi.advanceTimersByTimeAsync(300); });
		await answerMessages(pendingMessages.length - 1, [loopMessage(1, 'During the run')], undefined, {
			status: { botId: bot.id, enabled: true, status: 'idle' },
			events: [runtimeEvent(8, 'run-dup', 'tick_completed'), runtimeEvent(9, 'run-dup', 'tick_completed')],
		});
		expect(tokenUsagePaths).toHaveLength(2);
		await act(async () => socket.emit({ type: 'event', event: runtimeEvent(10, 'run-dup', 'tick_completed') }));
		await act(async () => { await vi.advanceTimersByTimeAsync(300); });
		if (pendingMessages.length > 2) await answerMessages(pendingMessages.length - 1, [loopMessage(1, 'During the run')]);
		expect(tokenUsagePaths).toHaveLength(2);
	});

	it('follows a release that arrives before the first status is on screen', async () => {
		const socket = MonitorSocket.instances[0]!;
		expect(pendingMessages).toHaveLength(1);
		await act(async () => {
			socket.emit({ type: 'event', event: runtimeEvent(3, 'run-early', 'tick_completed') });
			socket.emit({ type: 'runtime_released', runId: 'run-early' });
		});
		expect(pendingMessages).toHaveLength(1);
		await answerMessages(0, [loopMessage(1, 'Stale running page')], undefined, {
			through: 3,
			status: { botId: bot.id, enabled: true, status: 'running', activeRunId: 'run-early' },
			events: [runtimeEvent(3, 'run-early', 'tick_completed')],
		});
		await act(async () => container.querySelector<HTMLButtonElement>('.loop-chat-enter')!.click());
		expect(container.textContent).toContain('visit running');
		await act(async () => { await new Promise((resolve) => setTimeout(resolve, 300)); });
		expect(pendingMessages).toHaveLength(2);
		expect(pendingMessages[1]?.path).toContain('panel=1');
		await answerMessages(1, [loopMessage(1, 'Released page')], undefined, {
			through: 3,
			status: { botId: bot.id, enabled: true, status: 'idle' },
			events: [runtimeEvent(3, 'run-early', 'tick_completed')],
		});
		await act(async () => { await new Promise((resolve) => setTimeout(resolve, 300)); });
		expect(pendingMessages).toHaveLength(2);
		expect(tokenUsagePaths).toHaveLength(1);
		expect(container.textContent).not.toContain('visit running');
	});

	it('requests token usage once when a release and a later status change report the same visit', async () => {
		runtimeStatus = 'running';
		await remount(bot, { fakeTimers: true });
		const running = { botId: bot.id, enabled: true, status: 'running' as const, activeRunId: 'run-release' };
		await answerMessages(0, [loopMessage(1, 'During the run')], undefined, { status: running });
		expect(tokenUsagePaths).toHaveLength(1);
		const socket = MonitorSocket.instances.at(-1)!;
		await act(async () => {
			socket.emit({ type: 'runtime_released', runId: 'run-release' });
			socket.emit({ type: 'runtime_released', runId: 'run-release' });
			socket.emit({ type: 'runtime_released', runId: 'someone-else' });
		});
		expect(tokenUsagePaths).toHaveLength(1);
		await act(async () => { await vi.advanceTimersByTimeAsync(300); });
		await answerMessages(pendingMessages.length - 1, [loopMessage(1, 'During the run')], undefined, {
			status: { botId: bot.id, enabled: true, status: 'idle' },
		});
		expect(tokenUsagePaths).toHaveLength(2);
	});

	it('collapses visits that ended while disconnected into one usage read', async () => {
		runtimeStatus = 'running';
		await remount(bot, { fakeTimers: true });
		await answerMessages(0, [loopMessage(1, 'Before the gap')], undefined, {
			status: { botId: bot.id, enabled: true, status: 'running', activeRunId: 'run-gap' },
		});
		expect(tokenUsagePaths).toHaveLength(1);
		await act(async () => MonitorSocket.instances.at(-1)!.close());
		await act(async () => { await vi.advanceTimersByTimeAsync(1_100); });
		await act(async () => MonitorSocket.instances.at(-1)!.open());
		await answerMessages(pendingMessages.length - 1, [loopMessage(1, 'Before the gap')], undefined, {
			status: { botId: bot.id, enabled: true, status: 'idle' },
			events: [
				runtimeEvent(4, 'run-gap', 'tick_completed'),
				runtimeEvent(5, 'run-missed', 'tick_failed'),
				runtimeEvent(6, 'run-other', 'tick_stopped'),
			],
		});
		expect(tokenUsagePaths).toHaveLength(2);
	});

	it('reads usage once when a visit ends while the panel is hidden', async () => {
		runtimeStatus = 'running';
		await remount(bot, { fakeTimers: true });
		await answerMessages(0, [loopMessage(1, 'Visible run')], undefined, {
			status: { botId: bot.id, enabled: true, status: 'running', activeRunId: 'run-hidden' },
		});
		expect(tokenUsagePaths).toHaveLength(1);
		expect(container.textContent).toContain('panel-usage');
		await act(async () => { window.dispatchEvent(new Event('pagehide')); });
		expect(tokenUsagePaths).toHaveLength(1);
		await act(async () => { window.dispatchEvent(new Event('pageshow')); });
		await act(async () => MonitorSocket.instances.at(-1)!.open());
		await answerMessages(pendingMessages.length - 1, [loopMessage(1, 'Visible run')], undefined, {
			status: { botId: bot.id, enabled: true, status: 'running', activeRunId: 'run-hidden' },
		});
		expect(tokenUsagePaths).toHaveLength(1);
		await act(async () => { window.dispatchEvent(new Event('pagehide')); });
		await act(async () => { window.dispatchEvent(new Event('pageshow')); });
		await act(async () => MonitorSocket.instances.at(-1)!.open());
		await answerMessages(pendingMessages.length - 1, [loopMessage(1, 'Visible run')], undefined, {
			status: { botId: bot.id, enabled: true, status: 'idle' },
			events: [runtimeEvent(4, 'run-hidden', 'tick_completed')],
		});
		expect(tokenUsagePaths).toHaveLength(2);
		expect(container.textContent).toContain('panel-usage');
	});

	it('does not request token usage from a stop click while the visit is still running', async () => {
		runtimeStatus = 'running';
		await remount();
		const running = { botId: bot.id, enabled: true, status: 'running' as const, activeRunId: 'run-stop' };
		await answerMessages(0, [loopMessage(1, 'During the run')], undefined, { status: running });
		expect(tokenUsagePaths).toHaveLength(1);
		const stop = [...container.querySelectorAll<HTMLButtonElement>('button')].find((button) => button.textContent === 'Stop current visit')!;
		expect(stop.disabled).toBe(false);
		await act(async () => stop.click());
		await answerMessages(pendingMessages.length - 1, [loopMessage(1, 'During the run')], undefined, { status: running });
		expect(tokenUsagePaths).toHaveLength(1);
		expect(container.textContent).toContain('Network request failed.');
	});

	it('fetches token usage when a closed socket sees the run end, and later polls do not refetch it', async () => {
		runtimeStatus = 'running';
		await remount(bot, { fakeTimers: true });
		await answerMessages(0, [loopMessage(1, 'During the run')]);
		scriptedEvents = [runtimeEvent(3, 'run-ended', 'tick_completed')];
		const before = tokenUsagePaths.length;
		await act(async () => MonitorSocket.instances.at(-1)!.close());
		await act(async () => { await vi.advanceTimersByTimeAsync(1_100); });
		await act(async () => MonitorSocket.instances.at(-1)!.open());
		await answerMessages(pendingMessages.length - 1, [loopMessage(1, 'During the run')]);
		expect(tokenUsagePaths).toHaveLength(before + 1);
		const messagesAfter = pendingMessages.length;
		await act(async () => { await vi.advanceTimersByTimeAsync(20_000); });
		expect(pendingMessages).toHaveLength(messagesAfter);
		expect(tokenUsagePaths).toHaveLength(before + 1);
	});

	it('does not request token usage from an archive page or a loop message during a run', async () => {
		runtimeStatus = 'idle';
		await remount(bot, { fakeTimers: true });
		await openArchivePage();
		expect(tokenUsagePaths).toHaveLength(1);
		const before = tokenUsagePaths.length;
		await act(async () => { await vi.advanceTimersByTimeAsync(10_000); });
		expect(tokenUsagePaths).toHaveLength(before);
		await act(async () => MonitorSocket.instances.at(-1)!.emit({ type: 'loop_message', loopMessage: loopMessage(91, 'Live on the archive') }));
		await act(async () => { await vi.advanceTimersByTimeAsync(300); });
		expect(tokenUsagePaths).toHaveLength(before);
		expect(container.textContent).not.toContain('Live on the archive');
		expect(container.textContent).toContain('Selected archive');
	});

	it('does not poll usage or the page while a running archive stays connected', async () => {
		runtimeStatus = 'running';
		await remount(bot, { fakeTimers: true });
		await openArchivePage();
		const usageBefore = tokenUsagePaths.length;
		const messagesBefore = pendingMessages.length;
		await act(async () => { await vi.advanceTimersByTimeAsync(20_000); });
		expect(tokenUsagePaths).toHaveLength(usageBefore);
		expect(pendingMessages).toHaveLength(messagesBefore);
	});

	it('gives a first snapshot with retained terminal events the same usage fetch count as one without them', async () => {
		runtimeStatus = 'idle';
		await remount();
		await answerMessages(0, [loopMessage(1, 'Quiet history')]);
		const withoutTerminalEvents = tokenUsagePaths.length;
		scriptedEvents = [
			runtimeEvent(1, 'old-run-a', 'tick_completed'),
			runtimeEvent(2, 'old-run-b', 'tick_failed'),
			runtimeEvent(3, 'old-run-c', 'tick_stopped'),
		];
		await remount();
		await answerMessages(0, [loopMessage(1, 'Quiet history')]);
		expect(tokenUsagePaths).toHaveLength(withoutTerminalEvents);
	});

	it('does not request token usage when the owner reset succeeds', async () => {
		runtimeStatus = 'idle';
		await remount();
		await answerMessages(0, [loopMessage(1, 'History to reset')], undefined, { through: 7, events: [runtimeEvent(7, 'old-run', 'tick_completed')] });
		const before = tokenUsagePaths.length;
		const reset = () => [...container.querySelectorAll<HTMLButtonElement>('button')].find((button) => button.textContent === 'Reset loop')!;
		await act(async () => reset().click());
		await act(async () => [...document.querySelectorAll<HTMLButtonElement>('.modal button')].find((button) => button.textContent === 'Reset loop')!.click());
		await act(async () => pendingHistoryResets[0]!.resolve(json({ ok: false, error: 'conflict', message: 'Reset failed.' }, 409)));
		expect(tokenUsagePaths).toHaveLength(before);
		expect(container.textContent).toContain('Reset failed.');
		await act(async () => reset().click());
		await act(async () => [...document.querySelectorAll<HTMLButtonElement>('.modal button')].find((button) => button.textContent === 'Reset loop')!.click());
		await act(async () => pendingHistoryResets[1]!.resolve(json({ ok: true, data: { cleared: { events: 1, injections: 0, runtimeState: 0, messages: 1 } } })));
		await act(async () => { await new Promise((resolve) => setTimeout(resolve, 300)); });
		expect(pendingMessages.at(-1)?.path).toContain('afterEvent=7');
		await answerMessages(pendingMessages.length - 1, []);
		expect(tokenUsagePaths).toHaveLength(before);
	});

	it('never renders one participant\'s usage for another, including a queued follow-up', async () => {
		holdTokenUsage = true;
		await remount();
		await answerMessages(0, [loopMessage(1, 'Bot A log')]);
		expect(tokenUsagePaths).toEqual([expect.stringContaining(`/bots/${bot.id}/runtime/token-usage`)]);
		const botB = { ...bot, id: 'bot_b_usage' } as BotSummary;
		await act(async () => root.render(<BotRuntimePanel bot={botB} busy={false} onSave={async () => true} />));
		await act(async () => MonitorSocket.instances.at(-1)!.open());
		await answerMessages(1, [loopMessage(1, 'Bot B log')]);
		expect(tokenUsagePaths.filter((path) => path.includes(`/bots/${bot.id}/`))).toHaveLength(1);
		expect(tokenUsagePaths.filter((path) => path.includes('/bots/bot_b_usage/'))).toHaveLength(1);
		await act(async () => pendingTokenUsage[0]!.resolve(usageResponse('usage-model-bot-a', 1111)));
		expect(container.textContent).not.toContain('usage-model-bot-a');
		expect(tokenUsagePaths.filter((path) => path.includes(`/bots/${bot.id}/`))).toHaveLength(1);
		await act(async () => pendingTokenUsage[1]!.resolve(usageResponse('usage-model-bot-b', 2222)));
		expect(container.textContent).toContain('usage-model-bot-b');
		expect(container.textContent).not.toContain('usage-model-bot-a');
	});
});

describe('read demands', () => {
	function stopEnabled(): boolean {
		return [...container.querySelectorAll<HTMLButtonElement>('button')].find((button) => button.textContent === 'Stop current visit')?.disabled === false;
	}

	it('follows a release after an idle snapshot', async () => {
		runtimeStatus = 'idle';
		await remount(bot, { fakeTimers: true });
		const socket = MonitorSocket.instances[0]!;
		const first = pendingMessages.length - 1;
		await answerMessages(first, []);
		const start = runtimeEvent(1, 'short', 'tick_started');
		const end = runtimeEvent(2, 'short', 'tick_stopped');
		await act(async () => socket.emit({ type: 'event', event: start }));
		await act(async () => { await vi.advanceTimersByTimeAsync(75); });
		await act(async () => socket.emit({ type: 'event', event: end }));
		await act(async () => { await vi.advanceTimersByTimeAsync(500); });
		const stale = pendingMessages.length - 1;
		expect(stale).toBeGreaterThan(first);
		await act(async () => socket.emit({ type: 'runtime_released', runId: 'short' }));
		await answerMessages(stale, [], undefined, {
			through: 2,
			events: [],
			status: { botId: bot.id, enabled: true, status: 'running', activeRunId: 'short' },
		});
		expect(stopEnabled()).toBe(true);
		await act(async () => { await vi.advanceTimersByTimeAsync(6_000); });
		expect(pendingMessages.length).toBeGreaterThan(stale + 1);
		await answerMessages(pendingMessages.length - 1, []);
		expect(stopEnabled()).toBe(false);
	});

	it('follows a release for a different run than the one on screen', async () => {
		runtimeStatus = 'running';
		await remount(bot, { fakeTimers: true });
		await answerMessages(0, [], undefined, {
			status: { botId: bot.id, enabled: true, status: 'running', activeRunId: 'run-shown' },
		});
		const socket = MonitorSocket.instances.at(-1)!;
		await act(async () => socket.emit({ type: 'event', event: runtimeEvent(2, 'run-other', 'tick_started') }));
		await act(async () => { await vi.advanceTimersByTimeAsync(300); });
		const inflight = pendingMessages.length - 1;
		expect(inflight).toBeGreaterThan(0);
		await act(async () => socket.emit({ type: 'runtime_released', runId: 'run-other' }));
		await answerMessages(inflight, [], undefined, {
			through: 2,
			events: [runtimeEvent(2, 'run-other', 'tick_started')],
			status: { botId: bot.id, enabled: true, status: 'running', activeRunId: 'run-other' },
		});
		await act(async () => { await vi.advanceTimersByTimeAsync(300); });
		expect(pendingMessages).toHaveLength(inflight + 2);
	});

	it('follows a release that arrives during the reconnect read', async () => {
		runtimeStatus = 'idle';
		await remount(bot, { fakeTimers: true });
		await answerMessages(0, []);
		await act(async () => window.dispatchEvent(new Event('pagehide')));
		await act(async () => window.dispatchEvent(new Event('pageshow')));
		const socket = MonitorSocket.instances.at(-1)!;
		await act(async () => socket.open());
		expect(pendingMessages).toHaveLength(2);
		await act(async () => socket.emit({ type: 'runtime_released', runId: 'hidden-run' }));
		await answerMessages(1, [loopMessage(1, 'Completed')], undefined, {
			through: 4,
			status: { botId: bot.id, enabled: true, status: 'running', activeRunId: 'hidden-run' },
			events: [runtimeEvent(1, 'hidden-run', 'tick_started'), runtimeEvent(4, 'hidden-run', 'tick_completed')],
		});
		await act(async () => container.querySelector<HTMLButtonElement>('.loop-chat-enter')!.click());
		// The panel stops a read after 10s. Answer the follow-up before that, or the idle body is dropped.
		await act(async () => { await vi.advanceTimersByTimeAsync(1_000); });
		expect(pendingMessages).toHaveLength(3);
		await answerMessages(2, [loopMessage(1, 'Completed')], undefined, {
			through: 4,
			status: { botId: bot.id, enabled: true, status: 'idle' },
			events: [runtimeEvent(4, 'hidden-run', 'tick_completed')],
		});
		expect(container.textContent).not.toContain('visit running');
		await act(async () => { await vi.advanceTimersByTimeAsync(1_000); });
		expect(pendingMessages).toHaveLength(3);
	});

	it('reads usage that was waiting when the panel hides', async () => {
		runtimeStatus = 'idle';
		await remount(bot, { fakeTimers: true });
		await act(async () => window.dispatchEvent(new Event('pagehide')));
		await answerMessages(0, []);
		await act(async () => window.dispatchEvent(new Event('pageshow')));
		await act(async () => MonitorSocket.instances.at(-1)!.open());
		await answerMessages(1, [loopMessage(1, 'Loaded')]);
		await act(async () => { await vi.advanceTimersByTimeAsync(5_000); });
		expect(tokenUsagePaths).toHaveLength(1);
		expect(container.textContent).toContain('Loaded');
		expect(container.textContent).not.toContain('Loading current context...');
	});

	it('keeps an inference link when the page hides during the lookup', async () => {
		await act(async () => root.unmount());
		pendingMessages = [];
		pendingInference = [];
		MonitorSocket.instances = [];
		window.history.replaceState({}, '', `/w/primary/u/runtime-dom/loop?inference=7&sourceBot=${bot.id}&runId=run-source`);
		root = createRoot(container);
		await act(async () => root.render(<BotRuntimePanel bot={bot} busy={false} onSave={async () => true} />));
		const socket = MonitorSocket.instances[0]!;
		await act(async () => socket.open());
		const target = { ...loopMessage(12, 'Source response'), runId: 'run-source', hasLogs: true };
		await answerMessages(pendingMessages.length - 1, [target]);
		expect(pendingInference).toHaveLength(1);
		await act(async () => window.dispatchEvent(new Event('pagehide')));
		await act(async () => pendingInference[0]!.resolve(json({ ok: true, data: { message: target, logs: [] } })));
		await act(async () => window.dispatchEvent(new Event('pageshow')));
		if (MonitorSocket.instances.at(-1) !== socket) await act(async () => MonitorSocket.instances.at(-1)!.open());
		if (pendingInference[1]) await act(async () => pendingInference[1]!.resolve(json({ ok: true, data: { message: target, logs: [] } })));
		await answerMessages(pendingMessages.length - 1, [target]);
		await act(async () => new Promise((resolve) => setTimeout(resolve, 400)));
		expect(container.querySelector('.source-message-highlight')?.textContent ?? '').toContain('Source response');
	});

	it('refreshes a request dialog opened while its card is still streaming', async () => {
		await remount(bot, { fakeTimers: true });
		const socket = MonitorSocket.instances[0]!;
		const latest = pendingMessages.length - 1;
		await act(async () => pendingMessages[latest]!.resolve({
			messages: [],
			entries: [liveEntry('request-example', 'Partial')],
			page: page(1, {}, [{ page: 1, messageCount: 0 }]),
		}));
		await act(async () => container.querySelector<HTMLButtonElement>('.is-live .agent-log-info')!.click());
		const pending = {
			...requestFixture,
			state: 'pending' as const,
			runId: 'run-request-example',
			messageSeq: null,
			attempts: [{ ...requestFixture.attempts[0]!, outcome: null, partialResponse: null }],
		};
		const msg = { ...loopMessage(3, 'Final response'), runId: 'run-request-example' };
		await act(async () => {
			socket.emit({ type: 'loop_message', loopMessage: msg });
			socket.emit({ type: 'event', event: runtimeEvent(12, 'run-request-example', 'tick_completed') });
			socket.emit({ type: 'runtime_released', runId: 'run-request-example' });
			await vi.advanceTimersByTimeAsync(400);
		});
		await act(async () => pendingRequests[0]!.resolve(json({ ok: true, data: { request: pending } })));
		await act(async () => { await vi.advanceTimersByTimeAsync(500); });
		for (let i = latest + 1; i < pendingMessages.length; i += 1) await answerMessages(i, [msg], undefined, { through: 12 });
		await act(async () => { await vi.advanceTimersByTimeAsync(300); });
		expect(pendingRequests.length).toBeGreaterThan(1);
		const settled = {
			...pending,
			state: 'succeeded' as const,
			messageSeq: 3,
			attempts: [{ ...pending.attempts[0]!, outcome: { kind: 'success' as const, response: JSON.stringify({ content: 'Final response' }) } }],
		};
		await act(async () => pendingRequests[1]!.resolve(json({ ok: true, data: { request: settled } })));
		expect(container.querySelector('.modal')?.textContent).not.toContain('No response yet.');
		expect(container.querySelector('.modal')?.textContent).toContain('Final response');
	});

	it('refreshes a session dialog opened while compaction is still streaming', async () => {
		await remount(bot, { fakeTimers: true });
		const notice: AgentLogEntry = {
			kind: 'notice',
			position: 1,
			notice: {
				kind: 'compaction_started',
				sessionId: 'session-live',
				outcome: { kind: 'pending' },
				createdAt: '2026-08-23T00:00:00.000Z',
				requestCount: 1,
				attemptCount: 1,
			},
		};
		await act(async () => pendingMessages[0]!.resolve({
			messages: [],
			entries: [notice],
			page: page(1, {}, [{ page: 1, messageCount: 0 }]),
		}));
		await act(async () => container.querySelector<HTMLButtonElement>('.agent-log-compaction')!.click());
		expect(pendingSessions).toHaveLength(1);
		await act(async () => {
			MonitorSocket.instances[0]!.emit({ type: 'event', event: runtimeEvent(4, 'run-session', 'compaction') });
			await vi.advanceTimersByTimeAsync(400);
		});
		const pending = { ...sessionFixture, id: 'session-live', outcome: { kind: 'pending' as const } };
		await act(async () => pendingSessions[0]!.resolve(json({ ok: true, data: { session: pending } })));
		await act(async () => { await vi.advanceTimersByTimeAsync(500); });
		for (let i = 1; i < pendingMessages.length; i += 1) await answerMessages(i, [], undefined, { through: 4 });
		await act(async () => { await vi.advanceTimersByTimeAsync(300); });
		expect(pendingSessions.length).toBeGreaterThan(1);
		const settled = { ...sessionFixture, id: 'session-live', outcome: { kind: 'succeeded' as const, summarySeq: 50 } };
		await act(async () => pendingSessions[1]!.resolve(json({ ok: true, data: { session: settled } })));
		expect(container.querySelector('.modal')?.textContent).toContain('Compaction succeeded');
		expect(container.querySelector('.modal')?.textContent).not.toContain('Compaction in progress');
	});

	it('polls a disconnected running visit again when the live revision changes', async () => {
		runtimeStatus = 'running';
		await remount(bot, { fakeTimers: true });
		const respond = async (index: number): Promise<void> => {
			await act(async () => pendingMessages[index]!.resolve({
				messages: [],
				entries: [liveEntry('stream', `Text revision ${index}`, index + 1, 7)],
				page: page(1, {}, [{ page: 1, messageCount: 0 }]),
				through: 2,
				status: { botId: bot.id, enabled: true, status: 'running', activeRunId: 'run-stream' },
			}));
		};
		await respond(0);
		await act(async () => MonitorSocket.instances[0]!.close());
		for (let index = 1; index <= 3; index += 1) {
			await act(async () => { await vi.advanceTimersByTimeAsync(15_000); });
			expect(pendingMessages).toHaveLength(index + 1);
			await respond(index);
		}
		expect(container.querySelector('.is-live')?.textContent).toContain('Text revision 3');
	});

	it('slows the disconnected poll when the live revision stays the same', async () => {
		runtimeStatus = 'running';
		await remount(bot, { fakeTimers: true });
		const same = liveEntry('stream', 'Same text', 4, 7);
		const respond = async (index: number): Promise<void> => {
			await act(async () => pendingMessages[index]!.resolve({
				messages: [],
				entries: [same],
				page: page(1, {}, [{ page: 1, messageCount: 0 }]),
				through: 2,
				status: { botId: bot.id, enabled: true, status: 'running', activeRunId: 'run-stream' },
			}));
		};
		await respond(0);
		await act(async () => MonitorSocket.instances[0]!.close());
		await act(async () => { await vi.advanceTimersByTimeAsync(15_000); });
		expect(pendingMessages).toHaveLength(2);
		await respond(1);
		await act(async () => { await vi.advanceTimersByTimeAsync(15_000); });
		expect(pendingMessages).toHaveLength(2);
		await act(async () => { await vi.advanceTimersByTimeAsync(15_000); });
		expect(pendingMessages).toHaveLength(3);
	});

	it('polls the page while usage stays unavailable and the socket is down', async () => {
		const original = globalThis.fetch;
		vi.stubGlobal('fetch', (input: RequestInfo | URL, init?: RequestInit) => {
			const path = typeof input === 'string' ? input : input instanceof URL ? input.toString() : input.url;
			if (path.endsWith('/runtime/token-usage')) {
				return Promise.resolve(json({ ok: false, error: 'offline', message: 'unavailable' }, 503));
			}
			return original(input, init);
		});
		runtimeStatus = 'running';
		await remount(bot, { fakeTimers: true });
		await answerMessages(pendingMessages.length - 1, [loopMessage(1, 'Before')]);
		const before = pendingMessages.length;
		await act(async () => MonitorSocket.instances[0]!.close());
		runtimeStatus = 'idle';
		let next = before;
		for (let step = 0; step < 45; step += 1) {
			await act(async () => { await vi.advanceTimersByTimeAsync(1_000); });
			while (next < pendingMessages.length) {
				await answerMessages(next, [loopMessage(2, 'After visit')]);
				next += 1;
			}
		}
		expect(container.textContent).toContain('After visit');
	});

	it('refreshes an open request dialog when a disconnected snapshot shows the result', async () => {
		runtimeStatus = 'running';
		await remount(bot, { fakeTimers: true });
		const socket = MonitorSocket.instances[0]!;
		await act(async () => pendingMessages.at(-1)!.resolve({
			messages: [],
			entries: [liveEntry('request-example', 'Partial')],
			page: page(1, {}, [{ page: 1, messageCount: 0 }]),
			through: 11,
			status: { botId: bot.id, enabled: true, status: 'running', activeRunId: 'run-request-example' },
		}));
		await act(async () => container.querySelector<HTMLButtonElement>('.is-live .agent-log-info')!.click());
		const pending = {
			...requestFixture,
			state: 'pending' as const,
			runId: 'run-request-example',
			messageSeq: null,
			attempts: [{ ...requestFixture.attempts[0]!, outcome: null, partialResponse: null }],
		};
		await act(async () => pendingRequests[0]!.resolve(json({ ok: true, data: { request: pending } })));
		expect(container.querySelector('.modal')?.textContent).toContain('No response yet.');
		await act(async () => socket.close());
		runtimeStatus = 'idle';
		const msg = { ...loopMessage(3, 'Final response'), runId: 'run-request-example' };
		const settled = {
			...requestFixture,
			state: 'succeeded' as const,
			runId: msg.runId,
			messageSeq: 3,
			attempts: [{ ...requestFixture.attempts[0]!, outcome: { kind: 'success' as const, response: JSON.stringify({ content: 'Detail result arrived' }) } }],
		};
		let next = pendingMessages.length;
		let detail = 1;
		for (let step = 0; step < 30; step += 1) {
			await act(async () => { await vi.advanceTimersByTimeAsync(1_000); });
			while (next < pendingMessages.length) {
				const index = next;
				next += 1;
				await act(async () => pendingMessages[index]!.resolve({
					messages: [msg],
					entries: [{
						kind: 'message',
						position: 3,
						message: msg,
						author: { kind: 'model' },
						requestId: 'request-example',
						sessionId: null,
						attempts: { count: 1, failures: [] },
					}],
					page: page(1, {}, [{ page: 1, messageCount: 1 }]),
					through: 12,
					events: [runtimeEvent(12, msg.runId, 'tick_completed')],
					status: { botId: bot.id, enabled: true, status: 'idle' },
				}));
			}
			while (detail < pendingRequests.length) {
				const index = detail;
				detail += 1;
				await act(async () => pendingRequests[index]!.resolve(json({ ok: true, data: { request: settled } })));
			}
		}
		expect(pendingRequests).toHaveLength(2);
		expect(container.querySelector('.modal')?.textContent ?? '').toContain('Detail result arrived');
		expect(container.querySelector('.modal')?.textContent ?? '').not.toContain('No response yet.');
	});

	async function runManualCompactionDialog(mode: 'settled-first' | 'pending-on-return'): Promise<void> {
		runtimeStatus = 'idle';
		await remount(bot, { fakeTimers: true });
		const setVisibility = async (state: DocumentVisibilityState): Promise<void> => {
			await act(async () => {
				Object.defineProperty(document, 'visibilityState', { configurable: true, value: state });
				document.dispatchEvent(new Event('visibilitychange'));
			});
		};
		const advance = async (ms: number): Promise<void> => {
			await act(async () => { await vi.advanceTimersByTimeAsync(ms); });
		};
		const old = loopMessage(41, 'Watched original');
		const runId = 'manual-run';
		const id = 'manual-session';
		const succeeded = { kind: 'succeeded' as const, summarySeq: 80 };
		const request = { ...requestFixture, id: 'summary-request', purpose: 'compaction' as const, runId, sessionId: id };
		const detail = (done: boolean) => json({
			ok: true,
			data: {
				session: {
					...sessionFixture,
					id,
					trigger: { kind: 'manual' as const },
					outcome: done ? succeeded : { kind: 'pending' as const },
					requests: [done
						? { ...request, messageSeq: 80 }
						: { ...request, state: 'pending' as const, messageSeq: null, attempts: [{ ...request.attempts[0]!, outcome: null }] }],
				},
			},
		});
		const notice = (done: boolean): AgentLogEntry => ({
			kind: 'notice',
			position: 41.5,
			notice: {
				kind: 'compaction_started',
				sessionId: id,
				outcome: done ? succeeded : { kind: 'pending' },
				createdAt: sessionFixture.createdAt,
				requestCount: 1,
				attemptCount: 1,
			},
		});
		const entry = (message: BotLoopMessage, summary = false): AgentLogEntry => ({
			kind: 'message',
			position: 41,
			message,
			author: { kind: summary ? 'compaction_summary' : 'model' },
			requestId: null,
			sessionId: summary ? id : null,
			attempts: null,
		});
		try {
			await answerMessages(0, [old]);
			const start = [...container.querySelectorAll<HTMLButtonElement>('button')].find((button) => button.textContent === 'Compact chat');
			await act(async () => start?.click());
			const confirm = [...document.querySelectorAll<HTMLButtonElement>('.modal button')].find((button) => button.textContent === 'Compact chat');
			await act(async () => confirm?.click());
			expect(pendingCompactions).toHaveLength(1);
			await act(async () => MonitorSocket.instances[0]!.emit({
				type: 'event',
				event: { ...runtimeEvent(1, runId, 'compaction'), payload: { mode: 'manual', status: 'pending' } },
			}));
			await advance(400);
			let next = 1;
			let details = 0;
			const pendingPage = async (): Promise<void> => {
				const index = next;
				next += 1;
				await act(async () => pendingMessages[index]!.resolve({
					messages: [old],
					entries: [entry(old), notice(false)],
					page: page(1, {}, [{ page: 1, messageCount: 1 }]),
					through: 1,
				}));
			};
			const answerDetails = async (done: boolean): Promise<void> => {
				while (details < pendingSessions.length) {
					const index = details;
					details += 1;
					await act(async () => pendingSessions[index]!.resolve(detail(done)));
				}
			};
			await pendingPage();
			await act(async () => container.querySelector<HTMLButtonElement>('.agent-log-compaction')!.click());
			await answerDetails(false);
			expect(container.querySelector('.modal')?.textContent).toContain('Compaction in progress');
			if (mode === 'pending-on-return') {
				await setVisibility('hidden');
				await advance(2_000);
				await setVisibility('visible');
				await advance(3_100);
			} else {
				await act(async () => MonitorSocket.instances[0]!.close());
				await advance(4_000);
			}
			if (mode !== 'settled-first') await pendingPage();
			await answerDetails(false);
			const beforeSettlement = details;
			await advance(4_000);
			await act(async () => pendingCompactions[0]!.resolve(json({
				ok: true,
				data: { compacted: { messageCount: 1, fromSeq: 41, toSeq: 41 } },
			})));
			const summary = { ...loopMessage(80, 'Summary text'), origin: 'compaction' as const, runId };
			const archived = { ...old, compactedBy: 80 };
			const pages = [
				{ page: 1, isNewest: true, messageCount: 1, fromSeq: 80, toSeq: 80, olderPage: 2 },
				{ page: 2, isNewest: false, messageCount: 1, fromSeq: 41, toSeq: 41, sourceCompactionSeq: 80, newerPage: 1 },
			];
			const finalPage = async (): Promise<void> => {
				const item = pendingMessages[next];
				if (!item) return;
				next += 1;
				const archive = item.path.includes('page=2');
				await act(async () => item.resolve({
					messages: archive ? [archived] : [summary],
					entries: archive ? [entry(archived), notice(true)] : [entry(summary, true)],
					page: { ...page(archive ? 2 : 1, { 80: 2 }, pages), ...(archive ? { newerPage: 1 } : { olderPage: 2 }) },
					through: 1,
				}));
			};
			await finalPage();
			if (pendingLogs[0]) await act(async () => pendingLogs[0]!.resolve(json({ ok: true, data: { message: archived, logs: [] } })));
			if (pendingMessages[next]) await finalPage();
			await answerDetails(true);
			expect(pendingSessions).toHaveLength(beforeSettlement + 1);
			expect(container.querySelector('.modal')?.textContent ?? '').toContain('Compaction succeeded');
			expect(container.querySelector('.modal')?.textContent ?? '').not.toContain('Compaction in progress');
			const afterSettlement = pendingSessions.length;
			await advance(61_000);
			while (pendingMessages[next]) await finalPage();
			await answerDetails(true);
			expect(pendingSessions).toHaveLength(afterSettlement);
		} finally {
			Reflect.deleteProperty(document, 'visibilityState');
		}
	}

	it('refreshes a session dialog when the first disconnected snapshot already shows the completed compaction', async () => {
		await runManualCompactionDialog('settled-first');
	});

	it('refreshes a session dialog after an app switch whose early detail read is still pending', async () => {
		await runManualCompactionDialog('pending-on-return');
	});

	async function runTwoBatchSessionDialog(mode: 'blocked-monitor' | 'lost-monitor'): Promise<void> {
		runtimeStatus = 'idle';
		await act(async () => root.unmount());
		vi.useFakeTimers({ now: Date.now() });
		pendingMessages = [];
		pendingSessions = [];
		pendingLogs = [];
		MonitorSocket.instances = [];
		root = createRoot(container);
		await act(async () => root.render(<BotRuntimePanel bot={bot} busy={false} onSave={async () => true} />));
		const sessionId = 'batch-session';
		const summary = (seq: number, text: string): BotLoopMessage => ({ ...loopMessage(seq, text), origin: 'compaction', runId: 'batch-run' });
		const summaryEntry = (message: BotLoopMessage): AgentLogEntry => ({
			kind: 'message',
			position: message.seq,
			message,
			author: { kind: 'compaction_summary' },
			requestId: null,
			sessionId,
			attempts: null,
		});
		const first = summary(3, 'First batch summary');
		const second = summary(4, 'Second batch summary');
		const kept = loopMessage(2, 'Message that stays beside the first summary');
		const pendingNotice: AgentLogEntry = {
			kind: 'notice',
			position: 3.5,
			notice: {
				kind: 'compaction_started',
				sessionId,
				outcome: { kind: 'pending' },
				createdAt: sessionFixture.createdAt,
				requestCount: 2,
				attemptCount: 2,
			},
		};
		const midPages = [
			{ page: 1, isNewest: true, messageCount: 2, fromSeq: 2, toSeq: 3, olderPage: 2 },
			{ page: 2, isNewest: false, messageCount: 1, fromSeq: 1, toSeq: 1, sourceCompactionSeq: 3, newerPage: 1 },
		];
		const donePages = [
			{ page: 1, isNewest: true, messageCount: 2, fromSeq: 3, toSeq: 4, olderPage: 2 },
			{ page: 2, isNewest: false, messageCount: 1, fromSeq: 2, toSeq: 2, sourceCompactionSeq: 4, newerPage: 1 },
			{ page: 3, isNewest: false, messageCount: 1, fromSeq: 1, toSeq: 1, sourceCompactionSeq: 3, newerPage: 1 },
		];
		const sessionBody = (done: boolean) => json({
			ok: true,
			data: {
				session: {
					...sessionFixture,
					id: sessionId,
					outcome: done ? { kind: 'succeeded' as const, summarySeq: 4 } : { kind: 'pending' as const },
				},
			},
		});
		const advance = async (ms: number): Promise<void> => {
			await act(async () => { await vi.advanceTimersByTimeAsync(ms); });
		};
		if (mode === 'blocked-monitor') await advance(3_100);
		else await act(async () => MonitorSocket.instances[0]!.open());
		await act(async () => pendingMessages[0]!.resolve({
			messages: [first, kept],
			entries: [summaryEntry(first), {
				kind: 'message',
				position: kept.seq,
				message: kept,
				author: { kind: 'model' },
				requestId: null,
				sessionId: null,
				attempts: null,
			}, pendingNotice],
			page: page(1, { 3: 2 }, midPages),
			through: 2,
		}));
		const open = [...container.querySelectorAll<HTMLButtonElement>('button')].find((button) => button.textContent === 'Open the session log');
		await act(async () => open?.click());
		expect(pendingSessions[0]?.path).toContain(sessionId);
		await act(async () => pendingSessions[0]!.resolve(sessionBody(false)));
		expect(container.querySelector('.modal')?.textContent).toContain('Compaction in progress');
		if (mode === 'lost-monitor') await act(async () => MonitorSocket.instances[0]!.close());
		let next = 1;
		let details = 1;
		for (let step = 0; step < 2; step += 1) {
			await advance(61_000);
			while (next < pendingMessages.length) {
				const index = next;
				next += 1;
				await act(async () => pendingMessages[index]!.resolve({
					messages: [first, second],
					entries: [summaryEntry(first), summaryEntry(second)],
					page: page(1, { 3: 3, 4: 2 }, donePages),
					through: 2,
				}));
			}
			while (details < pendingSessions.length) {
				const index = details;
				details += 1;
				await act(async () => pendingSessions[index]!.resolve(sessionBody(true)));
			}
		}
		expect(container.querySelectorAll('.tint-summary')).toHaveLength(2);
		expect(container.querySelector('.modal')?.textContent ?? '').toContain('Compaction succeeded');
		expect(container.querySelector('.modal')?.textContent ?? '').not.toContain('Compaction in progress');
	}

	it('refreshes a pending session dialog when a disconnected poll no longer shows the compaction notice', async () => {
		await runTwoBatchSessionDialog('blocked-monitor');
	});

	it('refreshes a pending session dialog after the monitor drops and the notice leaves the page', async () => {
		await runTwoBatchSessionDialog('lost-monitor');
	});

	it('makes no reads while a settled dialog stays open on a connected idle page', async () => {
		runtimeStatus = 'idle';
		await remount(bot, { fakeTimers: true });
		const message = { ...loopMessage(3, 'Settled summary'), origin: 'compaction' as const, runId: 'settled-run' };
		await act(async () => pendingMessages[0]!.resolve({
			messages: [message],
			entries: [{
				kind: 'message',
				position: 3,
				message,
				author: { kind: 'compaction_summary' },
				requestId: null,
				sessionId: 'settled-session',
				attempts: null,
			}],
			page: page(1, {}, [{ page: 1, isNewest: true, messageCount: 1, fromSeq: 3, toSeq: 3 }]),
		}));
		const open = [...container.querySelectorAll<HTMLButtonElement>('button')].find((button) => button.textContent === 'Open the session log');
		await act(async () => open?.click());
		await act(async () => pendingSessions[0]!.resolve(json({
			ok: true,
			data: { session: { ...sessionFixture, id: 'settled-session', outcome: { kind: 'succeeded', summarySeq: 3 } } },
		})));
		expect(container.querySelector('.modal')?.textContent).toContain('Compaction succeeded');
		const pages = pendingMessages.length;
		const sessions = pendingSessions.length;
		const requests = pendingRequests.length;
		const usage = tokenUsagePaths.length;
		const socket = MonitorSocket.instances.at(-1)!;
		// A silent socket closes itself after 45 seconds. A pong keeps this visit connected past the idle poll.
		for (let step = 0; step < 4; step += 1) {
			await act(async () => { await vi.advanceTimersByTimeAsync(30_000); });
			await act(async () => socket.emit({ type: 'pong' }));
		}
		expect(pendingMessages).toHaveLength(pages);
		expect(pendingSessions).toHaveLength(sessions);
		expect(pendingRequests).toHaveLength(requests);
		expect(tokenUsagePaths).toHaveLength(usage);
	});
});
