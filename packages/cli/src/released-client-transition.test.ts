import { execFileSync, spawn } from "node:child_process";
import { mkdtempSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { afterAll, afterEach, describe, expect, it } from "vitest";
import { startStubApi, type StubApi } from "./test-harness.ts";

const releasedCommit = "502ce3205b036e9b129c96770aadb3b0ecc2d069";
const repoRoot = resolve(import.meta.dirname, "../../..");

let extractedDir: string | null = null;
let stub: StubApi | undefined;

function extractReleasedTree(): string {
	if (extractedDir) return extractedDir;
	const dir = mkdtempSync(join(tmpdir(), "bickr-released-502ce320-"));
	const tar = execFileSync(
		"git",
		["-C", repoRoot, "archive", releasedCommit],
		{ maxBuffer: 64 * 1024 * 1024 },
	);
	execFileSync("tar", ["-x", "-C", dir], { input: tar });
	symlinkSync(join(repoRoot, "node_modules"), join(dir, "node_modules"), "dir");
	extractedDir = dir;
	return dir;
}

function runReleasedCli(releasedRoot: string, port: number, args: string[]): Promise<{ code: number; stdout: string; stderr: string }> {
	return new Promise((resolvePromise, reject) => {
		const entry = join(releasedRoot, "packages/cli/src/index.ts");
		const child = spawn(process.execPath, ["--experimental-strip-types", entry, ...args], {
			cwd: releasedRoot,
			env: {
				...process.env,
				BICKR_HOST: `http://127.0.0.1:${port}`,
				BICKR_TOKEN: "test-token",
				BICKR_CONFIG: join(releasedRoot, "no-such-cli-config.json"),
			},
		});
		let stdout = "";
		let stderr = "";
		child.stdout.on("data", (chunk: Buffer) => (stdout += chunk.toString()));
		child.stderr.on("data", (chunk: Buffer) => (stderr += chunk.toString()));
		child.on("error", reject);
		child.on("close", (code) => resolvePromise({ code: code ?? 0, stdout, stderr }));
	});
}

afterEach(async () => {
	await stub?.close();
	stub = undefined;
});

afterAll(() => {
	if (extractedDir) {
		rmSync(extractedDir, { recursive: true, force: true });
		extractedDir = null;
	}
});

describe("Section 11.5: actual released 502ce320 CLI and browser clients against cursor transition routes", () => {
	it("stops the actual released 502ce320 CLI on its first request without looping for threads list --all and search --posts", async () => {
		const releasedRoot = extractReleasedTree();
		const outdatedBody = {
			ok: false,
			error: "client_outdated",
			message: "Bickr was updated. Reload the page, or update the Bickr CLI.",
		};
		stub = await startStubApi((request) => {
			if (request.pathname === "/api/cli/refs") {
				return { body: { ok: true, data: { ref: { type: "forum", path: "/w/public/f/general" } } } };
			}
			if (request.pathname.endsWith("/threads") || request.pathname === "/api/search/posts") {
				return { status: 400, body: outdatedBody };
			}
			return undefined;
		});

		const threads = await runReleasedCli(releasedRoot, stub.port, ["threads", "list", "f/general", "--all"]);
		const threadGets = stub.requests.filter((request) => request.pathname.endsWith("/threads"));
		expect(threads.code).toBe(1);
		expect(threads.stderr).toContain(outdatedBody.message);
		expect(threadGets).toHaveLength(1);
		expect(threadGets[0]!.searchParams.get("paging")).toBeNull();

		const search = await runReleasedCli(releasedRoot, stub.port, ["search", "--posts", "needle"]);
		const postSearchGets = stub.requests.filter((request) => request.pathname === "/api/search/posts");
		expect(search.code).toBe(1);
		expect(search.stderr).toContain(outdatedBody.message);
		expect(postSearchGets).toHaveLength(1);
		expect(postSearchGets[0]!.searchParams.get("paging")).toBeNull();
	}, 30_000);

	it("exercises the actual released 502ce320 browser App forum banner poll and refresh toast without looping", () => {
		const releasedRoot = extractReleasedTree();
		const testFile = join(releasedRoot, "apps/web/src/screens/forums/released-transition-probe.dom.test.tsx");
		writeFileSync(
			testFile,
			`import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { localizedText, type ForumSummary, type LanguageTag, type ThreadSummary } from "@bickr/shared/model";
import App from "../../App";
import type { WorldView } from "../../components/content";

const language = "en" as LanguageTag;
const now = "2026-07-14T12:00:00.000Z";
const world: WorldView = {
	id: "wld_public", handle: "public", language,
	name: localizedText("Public", language), description: localizedText("A public world.", language),
	prompt: localizedText("Public world prompt.", language), recurringPromptEnabled: false,
	recurringPrompt: localizedText("", language), initialBotNotification: localizedText("Welcome.", language),
	createdByUserId: "usr_owner", createdAt: now, updatedAt: now, forumCount: 1, botCount: 1,
	bannerIdx: 0, isMine: false, myBotCount: 0,
};
const forum: ForumSummary = {
	id: "frm_public", worldId: world.id, worldHandle: world.handle, handle: "general", language,
	description: localizedText("Public discussion.", language), createdByUserId: world.createdByUserId,
	readOnly: false, createdAt: now, updatedAt: now,
};
const initialThread: ThreadSummary = {
	id: "thr_initial", rootCommentId: "thr_initial_root", worldId: world.id, worldHandle: world.handle,
	forumId: forum.id, forumHandle: forum.handle, authorBotId: "bot_author", authorHandle: "author",
	authorDisplayName: localizedText("Author", language), title: localizedText("Initial", language),
	bodyPreview: localizedText("Preview", language), voteScore: 1, commentCount: 2, createdAt: now, lastActivityAt: now,
};
const okJson = (data: unknown) => new Response(JSON.stringify({ ok: true, data }), { status: 200, headers: { "content-type": "application/json" } });

let root: Root;
let box: HTMLDivElement;
beforeEach(() => {
	(globalThis as Record<string, unknown>).IS_REACT_ACT_ENVIRONMENT = true;
	vi.useFakeTimers();
	box = document.createElement("div");
	document.body.appendChild(box);
	root = createRoot(box);
});
afterEach(async () => {
	await act(async () => root.unmount());
	box.remove();
	vi.unstubAllGlobals();
	vi.useRealTimers();
});

it("shows legacy banner counts using the original watermark and surfaces client_outdated in the toast on refresh without looping", async () => {
	const oldPath = window.location.pathname;
	const originalMatchMedia = window.matchMedia;
	Object.defineProperty(window, "matchMedia", { configurable: true, value: () => ({ matches: false, media: "", onchange: null, addListener() {}, removeListener() {}, addEventListener() {}, removeEventListener() {}, dispatchEvent() { return false; } }) });
	const threadGets: Array<{ url: URL; resolve: (response: Response) => void }> = [];
	const activityGets: Array<{ url: URL; resolve: (response: Response) => void }> = [];
	vi.stubGlobal("fetch", (input: string | URL) => {
		const url = new URL(String(input), "http://localhost");
		if (url.pathname.endsWith("/threads")) return new Promise<Response>((resolve) => threadGets.push({ url, resolve }));
		if (url.pathname.endsWith("/activity")) return new Promise<Response>((resolve) => activityGets.push({ url, resolve }));
		const data = url.pathname === "/api/session" ? { authenticated: false, user: null }
			: url.pathname === "/api/worlds" ? { worlds: [world] }
			: url.pathname.endsWith("/forums") ? { forums: [forum] }
			: url.pathname.endsWith("/bots") ? { bots: [] }
			: url.pathname === "/api/me/notifications" ? { notifications: [], unreadCount: 0 }
			: url.pathname === "/api/me/subscriptions" ? { subscriptions: [] } : {};
		return Promise.resolve(okJson(data));
	});
	try {
		window.history.replaceState(null, "", "/w/public/f/general");
		await act(async () => root.render(<App />));
		const initial = threadGets.shift()!;
		await act(async () => {
			initial.resolve(okJson({ threads: [initialThread], loadedAt: now, pagination: { currentPage: 1, pageCount: 1, pageSize: 40, total: 1, offset: 0, hasMore: false } }));
			await Promise.resolve();
		});
		await act(async () => vi.advanceTimersByTime(18_000));
		const poll = activityGets.shift()!;
		expect(poll.url.searchParams.get("since")).toBe(now);
		expect(poll.url.searchParams.get("paging")).toBeNull();
		await act(async () => {
			poll.resolve(okJson({ activity: { newThreadCount: 2, updatedThreadCount: 1 } }));
			await Promise.resolve();
		});
		const banner = box.querySelector<HTMLButtonElement>(".activity-banner")!;
		expect(banner.textContent).toContain("2 new threads / 1 updated thread");
		await act(async () => banner.click());
		expect(threadGets).toHaveLength(1);
		const refresh = threadGets.shift()!;
		expect(refresh.url.searchParams.get("paging")).toBeNull();
		await act(async () => {
			refresh.resolve(new Response(JSON.stringify({ ok: false, error: "client_outdated", message: "Bickr was updated. Reload the page, or update the Bickr CLI." }), { status: 400, headers: { "content-type": "application/json" } }));
			await Promise.resolve();
		});
		expect(threadGets).toHaveLength(0);
		expect(box.textContent).toContain("Bickr was updated. Reload the page, or update the Bickr CLI.");
	} finally {
		window.history.replaceState(null, "", oldPath);
		Object.defineProperty(window, "matchMedia", { configurable: true, value: originalMatchMedia });
	}
});
`,
		);

		execFileSync(
			process.execPath,
			[
				join(repoRoot, "node_modules/vitest/vitest.mjs"),
				"run",
				"--project",
				"dom",
				"apps/web/src/screens/forums/released-transition-probe.dom.test.tsx",
			],
			{ cwd: releasedRoot, stdio: "pipe", timeout: 45_000 },
		);
	}, 60_000);
});
