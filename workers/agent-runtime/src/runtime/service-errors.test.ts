import { describe, expect, it } from 'vitest';
import { botServiceIssue, botServiceIssueManifest, isCommittedBotServiceIssue } from '@bickr/shared/bot-service-issues';
import { parseInstructionIssue } from '@bickr/shared/instruction-issues';
import { parseCreateCommentInput, InputError } from '@bickr/shared/validation';
import { RepositoryError } from '@bickr/shared/repository';
import { maintenanceFailureResponse } from '@bickr/shared/maintenance';
import { BotRuntime, apiErrorPayload, toolFailurePayload } from './bot-runtime';
import { ToolCommittedOutcomeError, ToolOutcomeUnknownError, runtimeErrorCause } from '../errors';
import { ServiceBusyError, isRefusedOverload, serviceBusyMessage, serviceBusyUnknownOutcomeMessage } from '@bickr/shared/d1-errors';
import { botText } from '../localization';

const text = botText('en');

// Exercise the service boundary with real response decoding but no persistent state.
function request(response: Response | Error): Promise<unknown> {
	const runtime = Object.create(BotRuntime.prototype) as BotRuntime;
	Object.assign(runtime, { env: { FORUM_COORDINATOR_SERVICE: { fetch: async () => {
		if (response instanceof Error) throw response;
		return response;
	} } } });
	return (runtime as unknown as { forumService(path: string, botId: string, body: unknown, signal: AbortSignal, onDispatch: () => void): Promise<unknown> })
		.forumService('/votes', 'bot_test', {}, new AbortController().signal, () => {});
}
function refused(status: number, issue?: unknown): Response {
	return Response.json({ ok: false, error: 'server_error', message: 'Owner-only provider detail', ...(issue ? { details: { botIssue: issue } } : {}) }, { status });
}

describe('bot service errors', () => {
	it('rejects unknown keys, extra fields, and invalid parameters at the boundary', () => {
		const issue = botServiceIssue('issue.service.textTooLong', { field: 'body.text', count: 4 });
		expect(parseInstructionIssue(botServiceIssueManifest, issue)).toEqual(issue);
		for (const invalid of [
			{ ...issue, key: 'issue.args.readOnly' }, { ...issue, extra: true },
			{ ...issue, parameters: { field: 'body.text', count: -1 } },
			{ ...issue, parameters: { field: 'body text', count: 4 } },
			{ ...issue, parameters: { field: 'body.text', count: 4, secret: 'ignored' } },
		]) expect(parseInstructionIssue(botServiceIssueManifest, invalid)).toBeNull();
	});

	it('retains opaque authored text and never interprets it as a template', () => {
		const title = '{{field}} $` <script> 日本語';
		const issue = botServiceIssue('issue.service.duplicateTitle', { title, forumRef: 'f/a', threadRef: 't/b' });
		expect(text.formatDescriptor(issue)).toContain(title);
	});

	it('gives writer validation a technical field and a typed issue', () => {
		let error: unknown;
		try { parseCreateCommentInput({ body: { lang: 'en', text: '' } }); } catch (caught) { error = caught; }
		expect(error).toBeInstanceOf(InputError);
		expect((error as InputError).botIssue).toEqual(botServiceIssue('issue.service.textRequired', { field: 'body.text' }));
	});

	it('renders a typed issue while keeping owner diagnostics out of the result', () => {
		const error = new RepositoryError('bad_request', 'Private transport diagnostic', 400, { botIssue: botServiceIssue('issue.service.textRequired', { field: 'body.text' }) });
		expect(toolFailurePayload(text, 'reply_to_comment', {}, error).message).toBe('body.text is required.');
		expect(JSON.stringify(toolFailurePayload(text, 'reply_to_comment', {}, new Error('Secret provider diagnostic')))).not.toContain('Secret');
	});

	it('classifies a typed maintenance refusal as not committed despite HTTP 503', async () => {
		await expect(request(maintenanceFailureResponse(new Error('unavailable')))).rejects.toBeInstanceOf(RepositoryError);
	});

	it('keeps a forum overload typed: an unknown write outcome keeps its busy cause', async () => {
		const unknown = await request(Response.json({ ok: false, error: 'service_busy_unknown_outcome', message: serviceBusyUnknownOutcomeMessage }, { status: 503 })).catch(error => error);
		expect(unknown).toBeInstanceOf(ToolOutcomeUnknownError);
		const original = (unknown as ToolOutcomeUnknownError).originalError;
		expect(original).toBeInstanceOf(ServiceBusyError);
		expect((original as ServiceBusyError).code).toBe('service_busy_unknown_outcome');
		expect(runtimeErrorCause(unknown)).toEqual({ kind: 'tool_outcome_unknown', cause: { kind: 'service_busy' } });
		expect(isRefusedOverload(original)).toBe(false);
	});

	it('keeps a forum pure-read overload refusal as a refusal, not an unknown outcome', async () => {
		const refusal = await request(Response.json({ ok: false, error: 'service_busy', message: serviceBusyMessage }, { status: 503 })).catch(error => error);
		expect(refusal).toBeInstanceOf(ServiceBusyError);
		expect(isRefusedOverload(refusal)).toBe(true);
		expect(runtimeErrorCause(refusal)).toEqual({ kind: 'service_busy' });
	});

	it('classifies an acknowledged write with a deleted result as completed', async () => {
		const issue = botServiceIssue('issue.service.mutationResultDeleted', {});
		expect(isCommittedBotServiceIssue(issue)).toBe(true);
		await expect(request(refused(410, issue))).rejects.toBeInstanceOf(ToolCommittedOutcomeError);
	});

	it('keeps an untyped server failure or a lost response unknown', async () => {
		await expect(request(refused(503))).rejects.toBeInstanceOf(ToolOutcomeUnknownError);
		await expect(request(new Error('connection lost'))).rejects.toBeInstanceOf(ToolOutcomeUnknownError);
	});

	it('rejects a stored search-rebuilding issue at the service boundary', () => {
		expect(Object.hasOwn(botServiceIssueManifest, 'issue.service.searchRebuilding')).toBe(false);
		expect(parseInstructionIssue(botServiceIssueManifest, { key: 'issue.service.searchRebuilding', parameters: {} })).toBeNull();
	});

	it('does not trust a forged known refusal with an invalid key, parameter value, or shape', async () => {
		for (const invalid of [
			{ key: 'issue.args.readOnly', parameters: {} },
			{ key: 'issue.service.textTooLong', parameters: { field: 'body.text', count: -1 } },
			{ key: 'issue.service.maintenanceEnabled', parameters: 'bad' },
		]) {
			await expect(request(refused(503, invalid))).rejects.toBeInstanceOf(ToolOutcomeUnknownError);
			expect(apiErrorPayload({ ok: false, error: 'bad_request', message: 'bad', details: { botIssue: invalid } })?.details).toBeUndefined();
		}
	});

	it('code-review r4 Finding 3: projects declared issue fields and drops extra fields for both 410 and 503 committed responses', async () => {
		const deletedWithExtra = {
			...botServiceIssue('issue.service.mutationResultDeletedInThread', { threadRef: 't/thr_1' }),
			privateTop: 'LEAK_TOP',
			parameters: { threadRef: 't/thr_1', privateParam: 'LEAK_PARAM' },
		};
		let caught410: unknown;
		try {
			await request(Response.json(
				{ ok: false, error: 'not_found', message: 'Deleted after commit.', details: { botIssue: deletedWithExtra } },
				{ status: 410 },
			));
		} catch (error) {
			caught410 = error;
		}
		expect(caught410).toBeInstanceOf(ToolCommittedOutcomeError);
		expect((caught410 as ToolCommittedOutcomeError).issue).toEqual({
			key: 'issue.service.mutationResultDeletedInThread',
			parameters: { threadRef: 't/thr_1' },
		});
		expect(JSON.stringify((caught410 as ToolCommittedOutcomeError).issue)).not.toContain('LEAK_');

		const receiptWithExtra = {
			...botServiceIssue('issue.service.mutationReceiptUnavailable', {}),
			privateTop: 'LEAK_TOP',
			parameters: { privateParam: 'LEAK_PARAM' },
		};
		let caught503: unknown;
		try {
			await request(refused(503, receiptWithExtra));
		} catch (error) {
			caught503 = error;
		}
		expect(caught503).toBeInstanceOf(ToolCommittedOutcomeError);
		expect((caught503 as ToolCommittedOutcomeError).issue).toEqual({
			key: 'issue.service.mutationReceiptUnavailable',
			parameters: {},
		});
		expect(JSON.stringify((caught503 as ToolCommittedOutcomeError).issue)).not.toContain('LEAK_');
	});
});
