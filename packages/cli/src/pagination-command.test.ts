import { afterEach, expect, it } from "vitest";
import { runCli, startStubApi, type StubApi } from "./test-harness.ts";
let stub: StubApi | undefined;
afterEach(async () => { await stub?.close(); stub = undefined; });
it("follows thread nextCursor until null with paging=cursor and limit=100", async () => {
	stub = await startStubApi((request) => {
		if (request.pathname === "/api/cli/refs") return {body: {ok: true, data: {ref: {type: "forum", path: "/w/test/f/pages"}}}};
		if (request.pathname.endsWith("/threads")) {
			const cursor = request.searchParams.get("cursor");
			if (!cursor) {
				return {body: {ok: true, data: {threads: [{id: "t0"}], nextCursor: "cur_1", searchedBackTo: null}}};
			}
			if (cursor === "cur_1") {
				return {body: {ok: true, data: {threads: [], nextCursor: "cur_2", searchedBackTo: "2026-08-01T00:00:00.000Z"}}};
			}
			return {body: {ok: true, data: {threads: [{id: "t1"}], nextCursor: null, searchedBackTo: null}}};
		}
		return undefined;
	});
	const result = await runCli(stub.port, ["--json", "threads", "list", "f/pages", "--all"]);
	expect(result.code, result.stderr).toBe(0);
	expect(JSON.parse(result.stdout)).toEqual({threads: [{id: "t0"}, {id: "t1"}], nextCursor: null, searchedBackTo: null});
	const threadReqs = stub.requests.filter((r) => r.pathname.endsWith("/threads"));
	expect(threadReqs.map((r) => ({
		paging: r.searchParams.get("paging"),
		limit: r.searchParams.get("limit"),
		cursor: r.searchParams.get("cursor"),
	}))).toEqual([
		{paging: "cursor", limit: "100", cursor: null},
		{paging: "cursor", limit: "100", cursor: "cur_1"},
		{paging: "cursor", limit: "100", cursor: "cur_2"},
	]);
}, 30_000);
it("rejects oversized notification ranges before sending a request", async () => {
	stub = await startStubApi(() => undefined);
	const result = await runCli(stub.port, ["notifications", "list", "--range", "1-101"]);
	expect(result.code).toBe(1);
	expect(result.stderr).toContain("at most 100");
	expect(stub.requests).toEqual([]);
}, 30_000);
