import { execFile } from "node:child_process";
import { join } from "node:path";
import { promisify } from "node:util";
import { describe, expect, it } from "vitest";
import { runCli, startStubApi } from "./test-harness";

const run = promisify(execFile);
const entry = join(import.meta.dirname, "index.ts");

async function usage(): Promise<string> {
	const { stdout } = await run(process.execPath, ["--experimental-strip-types", entry, "--help"]);
	return stdout;
}

/**
 * The CLI is executed by Node itself, not by a bundler, so it is the one place
 * where an extensionless relative import inside `@bickr/shared` is fatal:
 * Node's ESM resolver will not guess the `.ts`. Vitest resolves those specifiers
 * happily, so no amount of unit testing sees it — only actually starting the
 * program does.
 *
 * This test asserts nothing about what the program says, so that it can only
 * ever fail for that reason.
 */
describe("bickr entry point", () => {
	it("starts under Node", async () => {
		expect(await usage()).toContain("Usage: bickr");
	}, 30_000);
});

describe("bickr usage", () => {
	it("documents the spotlight command and the shared bot target grammar", async () => {
		const text = await usage();
		expect(text).toContain("bickr spotlight send");
		expect(text).toContain("w/world/g/GROUP");
	}, 30_000);

	it("documents the participant notification commands", async () => {
		const text = await usage();
		expect(text).toContain("bickr bots notifications list <bot> [--limit 1-50]");
		expect(text).toContain("bickr bots notifications read <bot> <notification-id...>");
	}, 30_000);
});

it("prints compact acceptance as data or a raw envelope", async () => {
	const data = { compaction: { kind: "accepted", sessionId: "session", runId: "run" } };
	const envelope = { ok: true, data };
	const api = await startStubApi(() => ({ status: 202, body: envelope }));
	try {
		const args = ["bots", "runtime", "compact", "bot_test"];
		const [normal, raw] = await Promise.all([runCli(api.port, args), runCli(api.port, [...args, "--raw"])]);
		expect(normal.code).toBe(0);
		expect(raw.code).toBe(0);
		expect(JSON.parse(normal.stdout)).toEqual(data);
		expect(JSON.parse(raw.stdout)).toEqual(envelope);
		expect(api.requests.map(item => [item.method, item.pathname, item.searchParams.toString()])).toEqual([
			["POST", "/api/me/bots/bot_test/runtime/compact", "async=1"],
			["POST", "/api/me/bots/bot_test/runtime/compact", "async=1"],
		]);
	} finally {
		await api.close();
	}
}, 10_000);
