import { describe, expect, it, vi } from "vitest";
import {
	fetchServiceJson,
	readLimitedResponseText,
	ServiceRequestTimeoutError,
} from "../apps/web/functions/api/_proxy";

function bodyWithoutEof() {
	let markPending!: () => void;
	const pending = new Promise<void>((resolve) => { markPending = resolve; });
	let sent = false;
	const response = new Response(new ReadableStream<Uint8Array>({
		pull(stream) {
			if (sent) markPending();
			else {
				stream.enqueue(new TextEncoder().encode('{"ok":true}'));
				sent = true;
			}
		},
	}, { highWaterMark: 0 }));
	return { response, pending };
}

describe("Pages proxy deadlines", () => {
	it("rejects a response when aborting its body supplies EOF to a pending read", async () => {
		const { response, pending } = bodyWithoutEof();
		const controller = new AbortController();
		const result = readLimitedResponseText(response, controller.signal, {
			maxBytes: 100,
			timeoutCancelReason: "Test timeout",
			timeoutMessage: "Test timeout",
			tooLargeCancelReason: "Test size limit",
			tooLargeMessage: "Test size limit",
		}).catch((error: unknown) => error);
		await pending;
		controller.abort();
		expect(await result).toMatchObject({ message: "Test timeout" });
	});

	it("returns its timeout while the service still waits for response headers", async () => {
		vi.useFakeTimers();
		try {
			let respond!: (response: Response) => void;
			const service = {
				fetch: () => new Promise<Response>((resolve) => { respond = resolve; }),
			} as unknown as Fetcher;
			const result = fetchServiceJson(service, new Request("https://agent.internal/test")).catch((error: unknown) => error);
			let settled = false;
			void result.then(() => { settled = true; });
			await vi.advanceTimersByTimeAsync(30_000);
			expect(settled).toBe(true);
			respond(Response.json({ ok: true }));
			expect(await result).toBeInstanceOf(ServiceRequestTimeoutError);
		} finally {
			vi.useRealTimers();
		}
	});
});
