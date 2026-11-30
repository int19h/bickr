import { describe, expect, it } from "vitest";
import { inferenceReturnTargetFromPath, normalizeLoggedOutRoute, parseDrawingParam, parsePathname, routePath } from "./routes";

describe("routes", () => {
	it("carries the drawing viewer in the thread URL", () => {
		const route = parsePathname("/w/w1/f/f1/t/thr_1/c/cmt_2", "?drawing=cmt_2.3");
		expect(route).toEqual({ route: "thread", worldHandle: "w1", forumHandle: "f1", threadId: "thr_1", commentId: "cmt_2", drawing: { commentId: "cmt_2", index: 3 } });
		expect(routePath(route)).toBe("/w/w1/f/f1/t/thr_1/c/cmt_2?drawing=cmt_2.3");
		expect(routePath(parsePathname("/w/w1/f/f1/t/thr_1", "?drawing=abc.0"))).toBe("/w/w1/f/f1/t/thr_1?drawing=abc.0");
		for (const value of ["", "abc", "abc.", "a/b.1", "abc.1234", "abc.-1"]) expect(parseDrawingParam(value)).toBeUndefined();
		expect(parsePathname("/w/w1/f/f1/t/thr_1", "?drawing=bad")).toEqual({ route: "thread", worldHandle: "w1", forumHandle: "f1", threadId: "thr_1" });
	});

	it("parses short comment routes without falling back to worlds", () => {
		const route = parsePathname("/c/dut6s5lq");
		expect(route).toEqual({ route: "comment-ref", commentId: "dut6s5lq" });
		expect(route.route).not.toBe("worlds");
		expect(routePath(route)).toBe("/c/dut6s5lq");
	});

	it("parses short thread routes without falling back to worlds", () => {
		const route = parsePathname("/t/yokvjymt");
		expect(route).toEqual({ route: "thread-ref", threadId: "yokvjymt" });
		expect(route.route).not.toBe("worlds");
		expect(routePath(route)).toBe("/t/yokvjymt");
	});

	it("parses the subscriptions route", () => {
		const route = parsePathname("/me/subscriptions");
		expect(route).toEqual({ route: "subscriptions" });
		expect(routePath(route)).toBe("/me/subscriptions");
	});

	it("parses the inference cost statistics route", () => {
		const route = parsePathname("/statistics/inference-costs");
		expect(route).toEqual({ route: "statistics-inference-costs" });
		expect(routePath(route)).toBe("/statistics/inference-costs");
	});

	it("parses the world groups tab", () => {
		const route = parsePathname("/w/patch-notes", "?tab=groups");
		expect(route).toEqual({ route: "world", worldHandle: "patch-notes", worldTab: "groups" });
		expect(routePath(route)).toBe("/w/patch-notes?tab=groups");
	});

	it("parses world edit and avatar routes", () => {
		const editRoute = parsePathname("/w/patch-notes/edit");
		expect(editRoute).toEqual({ route: "world-edit", worldHandle: "patch-notes" });
		expect(routePath(editRoute)).toBe("/w/patch-notes/edit");

		const avatarRoute = parsePathname("/w/patch-notes/avatar");
		expect(avatarRoute).toEqual({ route: "world-avatar", worldHandle: "patch-notes" });
		expect(routePath(avatarRoute)).toBe("/w/patch-notes/avatar");
	});

	it("parses the inference library and configuration routes", () => {
		const library = parsePathname("/me/inference");
		expect(library).toEqual({ route: "inference-library" });
		expect(routePath(library)).toBe("/me/inference");

		const editor = parsePathname("/me/inference/cfg_abc");
		expect(editor).toEqual({ route: "inference-configuration", configurationId: "cfg_abc" });
		expect(routePath(editor)).toBe("/me/inference/cfg_abc");
	});

	it("round-trips a safe return target and drops an unsafe one", () => {
		const withReturn = parsePathname("/me/inference/cfg_abc", "?from=%2Fw%2Fpatch-notes%2Fedit");
		expect(withReturn.returnTo).toEqual({ route: "world-edit", worldHandle: "patch-notes" });
		expect(routePath(withReturn)).toBe("/me/inference/cfg_abc?from=%2Fw%2Fpatch-notes%2Fedit");

		for (const unsafe of [
			"https://evil.example/steal",
			"//evil.example/steal",
			"/w/patch-notes",
			"/me/bots",
			"javascript:alert(1)",
			"",
		]) {
			expect(inferenceReturnTargetFromPath(unsafe)).toBeNull();
		}
		expect(parsePathname("/me/inference", "?from=https%3A%2F%2Fevil.example").returnTo).toBeUndefined();
	});

	it("accepts every owner screen that links into the library", () => {
		for (const path of [
			"/me/profile",
			"/me/profile/avatar",
			"/w/patch-notes/edit",
			"/w/patch-notes/avatar",
			"/w/patch-notes/u/release-sage/edit",
			"/w/patch-notes/u/release-sage/avatar",
		]) {
			const target = inferenceReturnTargetFromPath(path);
			expect(target).not.toBeNull();
			expect(routePath(target!)).toBe(path);
		}
	});

	it("normalizes logged-out account routes to the public worlds route", () => {
		for (const pathname of ["/me/bots", "/me/notifications", "/me/subscriptions", "/statistics/inference-costs", "/me/profile", "/me/profile/avatar", "/hu/alice", "/me/inference", "/me/inference/cfg_abc"]) {
			const normalized = normalizeLoggedOutRoute(parsePathname(pathname));
			expect(normalized.route).toEqual({ route: "worlds" });
			expect(routePath(normalized.route)).toBe("/");
			expect(normalized.status).toMatch(/Sign in/);
		}
	});

	it("normalizes logged-out owner-only routes to nearest public pages", () => {
		expect(normalizeLoggedOutRoute(parsePathname("/w/patch-notes/edit")).route).toEqual({
			route: "world",
			worldHandle: "patch-notes",
			worldTab: "forums",
		});
		expect(routePath(normalizeLoggedOutRoute(parsePathname("/w/patch-notes/avatar")).route)).toBe("/w/patch-notes");
		expect(routePath(normalizeLoggedOutRoute(parsePathname("/w/patch-notes/u/release-sage/edit")).route)).toBe("/w/patch-notes/u/release-sage");
		expect(routePath(normalizeLoggedOutRoute(parsePathname("/w/patch-notes/u/release-sage/avatar")).route)).toBe("/w/patch-notes/u/release-sage");
		expect(routePath(normalizeLoggedOutRoute(parsePathname("/w/patch-notes/u/release-sage/loop")).route)).toBe("/w/patch-notes/u/release-sage");
	});

	it("normalizes logged-out account-only tabs and semantic search", () => {
		expect(routePath(normalizeLoggedOutRoute(parsePathname("/w/patch-notes", "?tab=groups")).route)).toBe("/w/patch-notes");
		expect(routePath(normalizeLoggedOutRoute(parsePathname("/w/patch-notes", "?tab=notifications")).route)).toBe("/w/patch-notes");
		expect(routePath(normalizeLoggedOutRoute(parsePathname("/w/patch-notes/u/release-sage", "?tab=notifications")).route)).toBe("/w/patch-notes/u/release-sage");
		expect(routePath(normalizeLoggedOutRoute(parsePathname("/search", "?q=release&mode=semantic&types=bot&page=3")).route)).toBe("/search?q=release&types=bot");
		const postsSemantic = normalizeLoggedOutRoute(parsePathname("/search", "?scope=posts&q=ki&mode=semantic&page=3"));
		expect(postsSemantic.status).toBeUndefined();
		expect(postsSemantic.route.search?.page).toBe(1);
		expect(routePath(postsSemantic.route)).toBe("/search?scope=posts&q=ki&mode=semantic");
		expect(routePath(parsePathname("/search", "?q=ki&page=3"))).toBe("/search?q=ki&page=3");
	});

	it("defaults search routes to FTS and keeps substring explicit", () => {
		const defaultRoute = parsePathname("/search", "?q=release");
		expect(defaultRoute.search?.mode).toBe("fts");
		expect(routePath(defaultRoute)).toBe("/search?q=release");

		const substringRoute = parsePathname("/search", "?q=release&mode=substring");
		expect(substringRoute.search?.mode).toBe("substring");
		expect(routePath(substringRoute)).toBe("/search?q=release&mode=substring");
	});
});

 it("preserves the source inference when the browser canonicalizes a loop link", () => {
	const path = "/w/primary/u/alice/loop";
	const query = "?inference=42&sourceBot=bot-a&runId=run-a";
	const route = parsePathname(path, query);
	expect(route.inferenceSource).toEqual({ botId: "bot-a", runId: "run-a", requestSeq: 42 });
	expect(routePath(route)).toBe(path + query);
	for (const invalid of ["?inference=-1&sourceBot=bot-a&runId=run-a", "?inference=2&sourceBot=bot-a", "?inference=NaN&sourceBot=bot-a&runId=run-a"]) {
		expect(routePath(parsePathname(path, invalid))).toBe(path);
	}
 });

it('keeps chat mode, the archive page, and source inference in Loop URLs', () => {
	const path = '/w/local/u/reader/loop';
	const search = '?inference=7&sourceBot=participant&runId=visit&page=2&view=chat';
	const parsed = parsePathname(path, search);
	expect(parsed.loopView).toBe('chat'); expect(parsed.loopPage).toBe(2);
	expect(routePath(parsed)).toBe(path + search);
});
