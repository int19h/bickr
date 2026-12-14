import { execFileSync, spawn } from "node:child_process";
import {
	copyFileSync,
	cpSync,
	existsSync,
	mkdirSync,
	mkdtempSync,
	readdirSync,
	readFileSync,
	rmSync,
	symlinkSync,
	writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { afterAll, afterEach, describe, expect, it } from "vitest";
import type { SpotlightDeliveryResult } from "@bickr/shared/model";
import { runCli, startStubApi, type StubApi } from "./test-harness.ts";

/**
 * Released client transition fixture from commit `502ce3205b036e9b129c96770aadb3b0ecc2d069`
 * (base before the bounded-search-cost cursor transition).
 *
 * Packaged as committed plain-text `.txt` fixtures under
 * `packages/cli/src/__fixtures__/released-502ce320/` so these tests run in a
 * shallow (`--depth=1`) CI checkout without querying Git history:
 *   - packages/cli/src/index.ts
 *   - apps/web/src/App.tsx
 *   - apps/web/src/routes.ts
 *   - apps/web/src/components/page-selector.tsx
 *   - apps/web/src/screens/bots/activity-feed.tsx
 *   - apps/web/src/screens/bots/profile.tsx
 *   - apps/web/src/screens/bots/use-activity-feed.ts
 *   - apps/web/src/screens/forums/forum-page.tsx
 *   - apps/web/src/screens/forums/index.ts
 *   - apps/web/src/screens/forums/thread-page.tsx
 *   - apps/web/src/screens/search/index.tsx
 *   - apps/web/src/screens/worlds/world-detail.tsx
 *   - packages/shared/src/activity-kinds.ts
 *   - packages/shared/src/api.ts
 *   - packages/shared/src/indexed-substring-search.ts
 *   - packages/shared/src/model/api.ts
 *   - packages/shared/src/model/entities.ts
 *   - packages/shared/src/post-search.ts
 */
const releasedFixtureRoot = resolve(import.meta.dirname, "__fixtures__/released-502ce320");
const releasedFixtureFiles = [
	"packages/cli/src/index.ts",
	"apps/web/src/App.tsx",
	"apps/web/src/routes.ts",
	"apps/web/src/components/page-selector.tsx",
	"apps/web/src/screens/bots/activity-feed.tsx",
	"apps/web/src/screens/bots/profile.tsx",
	"apps/web/src/screens/bots/use-activity-feed.ts",
	"apps/web/src/screens/forums/forum-page.tsx",
	"apps/web/src/screens/forums/index.ts",
	"apps/web/src/screens/forums/thread-page.tsx",
	"apps/web/src/screens/search/index.tsx",
	"apps/web/src/screens/worlds/world-detail.tsx",
	"packages/shared/src/activity-kinds.ts",
	"packages/shared/src/api.ts",
	"packages/shared/src/indexed-substring-search.ts",
	"packages/shared/src/model/api.ts",
	"packages/shared/src/model/entities.ts",
	"packages/shared/src/post-search.ts",
] as const;
const repoRoot = resolve(import.meta.dirname, "../../..");

let extractedDir: string | null = null;
const extraTempDirs: string[] = [];
let stub: StubApi | undefined;

function createReleasedTree(): string {
	const dir = mkdtempSync(join(tmpdir(), "bickr-released-502ce320-"));
	for (const file of ["package.json", "tsconfig.base.json", "tsconfig.json", "vitest.config.mts"]) {
		copyFileSync(join(repoRoot, file), join(dir, file));
	}
	for (const linkedDir of ["scripts", "test", "workers"]) {
		symlinkSync(join(repoRoot, linkedDir), join(dir, linkedDir), "dir");
	}
	const skipDirNames = new Set(["node_modules", "dist", ".wrangler", "coverage", "__fixtures__"]);
	for (const copiedDir of ["packages/cli", "packages/shared", "apps/web"]) {
		cpSync(join(repoRoot, copiedDir), join(dir, copiedDir), {
			recursive: true,
			filter: (src) => {
				const parts = src.split(/[\\/]/);
				return !parts.some((part) => skipDirNames.has(part));
			},
		});
	}
	// Construct a real node_modules directory whose external packages link to the
	// repo cache while `@bickr/*` workspace links point into this extracted tree
	// so both CLI and Vite/Vitest execute the packaged released shared modules
	// rather than resolving back to the candidate checkout.
	const targetNodeModules = join(dir, "node_modules");
	const sourceNodeModules = join(repoRoot, "node_modules");
	mkdirSync(targetNodeModules, { recursive: true });
	for (const entry of readdirSync(sourceNodeModules)) {
		if (entry === "@bickr") continue;
		symlinkSync(join(sourceNodeModules, entry), join(targetNodeModules, entry));
	}
	const workspaceScopeDir = join(targetNodeModules, "@bickr");
	mkdirSync(workspaceScopeDir, { recursive: true });
	const workspaceTargets: Record<string, string> = {
		shared: join(dir, "packages/shared"),
		cli: join(dir, "packages/cli"),
		web: join(dir, "apps/web"),
		"agent-runtime": join(dir, "workers/agent-runtime"),
		"forum-coordinator": join(dir, "workers/forum-coordinator"),
	};
	for (const [pkg, target] of Object.entries(workspaceTargets)) {
		if (existsSync(target)) {
			symlinkSync(target, join(workspaceScopeDir, pkg), "dir");
		}
	}
	for (const relPath of releasedFixtureFiles) {
		const srcPath = join(releasedFixtureRoot, `${relPath}.txt`);
		if (!existsSync(srcPath)) {
			throw new Error(`Missing released 502ce320 fixture file: ${srcPath}`);
		}
		const dstPath = join(dir, relPath);
		mkdirSync(dirname(dstPath), { recursive: true });
		copyFileSync(srcPath, dstPath);
	}
	return dir;
}

function extractReleasedTree(): string {
	if (extractedDir) return extractedDir;
	extractedDir = createReleasedTree();
	return extractedDir;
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
	while (extraTempDirs.length > 0) {
		const dir = extraTempDirs.pop()!;
		rmSync(dir, { recursive: true, force: true });
	}
});

const browserTransitionProbeSource = `import { act } from "react";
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
`;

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
		writeFileSync(testFile, browserTransitionProbeSource);

		execFileSync(
			process.execPath,
			[
				join(releasedRoot, "node_modules/vitest/vitest.mjs"),
				"run",
				"--project",
				"dom",
				"apps/web/src/screens/forums/released-transition-probe.dom.test.tsx",
			],
			{ cwd: releasedRoot, stdio: "pipe", timeout: 45_000 },
		);
	}, 60_000);

	it("executes the packaged released @bickr/shared modules rather than the candidate checkout", () => {
		const mutatedRoot = createReleasedTree();
		extraTempDirs.push(mutatedRoot);
		const classifierPath = join(mutatedRoot, "packages/shared/src/indexed-substring-search.ts");
		const originalClassifier = readFileSync(classifierPath, "utf8");
		const marker = "PACKAGED_RELEASED_CLASSIFIER_MARKER";
		const patchedClassifier = originalClassifier.replace(
			"export function classifySubstringQuery(",
			`export function classifySubstringQuery(raw: string): never { void raw; throw new Error("${marker}"); }\nfunction _unusedClassifySubstringQuery(`,
		);
		expect(patchedClassifier).not.toBe(originalClassifier);
		writeFileSync(classifierPath, patchedClassifier);

		const relProbe = "apps/web/src/screens/forums/released-transition-probe.dom.test.tsx";
		writeFileSync(join(mutatedRoot, relProbe), browserTransitionProbeSource);

		let failedOutput = "";
		let threw = false;
		try {
			execFileSync(
				process.execPath,
				[
					join(mutatedRoot, "node_modules/vitest/vitest.mjs"),
					"run",
					"--project",
					"dom",
					relProbe,
				],
				{ cwd: mutatedRoot, stdio: "pipe", timeout: 45_000, encoding: "utf8" },
			);
		} catch (error) {
			threw = true;
			const err = error as { stdout?: string; stderr?: string };
			failedOutput = `${err.stdout ?? ""}\n${err.stderr ?? ""}`;
		}
		expect(threw).toBe(true);
		expect(failedOutput).toContain(marker);
	}, 60_000);

	it("gives the released 502ce320 CLI and the candidate CLI the same counts for a read receipt and the new pending reasons across two batches", async () => {
		const releasedRoot = extractReleasedTree();
		// The results that the candidate Pages route sends for each case, as
		// test/spotlight-queue-overload.spec.ts and test/spotlight-batch.spec.ts
		// assert them: a read receipt, a refused start, a paused participant that
		// holds the Spotlight, and an unresolved released-runtime replay.
		const uncertain = "Bickr could not confirm whether this participant already received the spotlight. Retry to ask again.";
		const results: Record<string, SpotlightDeliveryResult> = {
			bot_read: { status: "already_delivered", botId: "bot_read" },
			bot_busy: { status: "tick_pending", botId: "bot_busy", injectionId: "inj_busy", reason: "retry_after_busy" },
			bot_paused: { status: "tick_pending", botId: "bot_paused", injectionId: "inj_paused", reason: "awaiting_resume" },
			bot_unresolved: { status: "not_injected", botId: "bot_unresolved", cause: "inject_error", message: uncertain },
		};
		const bots = Object.keys(results).map((id) => ({ id, handle: id.replace("bot_", ""), homeWorldHandle: "main", tickSettings: { enabled: true } }));
		const sends: { botIds: string[]; spotlightId: string }[] = [];
		stub = await startStubApi((request) => {
			if (request.pathname === "/api/cli/refs") {
				return { body: { ok: true, data: { ref: { id: "thr_1", path: "/w/main/f/lounge/t/thr_1", type: "thread" } } } };
			}
			if (request.pathname === "/api/cli/resolve/bots") return { body: { ok: true, data: { bots } } };
			if (request.pathname === "/api/worlds/main/forums/lounge/spotlight/send") {
				const call = request.body as unknown as { botIds: string[]; spotlightId: string };
				sends.push({ botIds: call.botIds, spotlightId: call.spotlightId });
				return { body: { ok: true, data: { spotlightId: call.spotlightId, deliveries: call.botIds.map((botId) => results[botId]) } } };
			}
			return undefined;
		});
		const args = ["spotlight", "send", "w/main/f/lounge/t/thr_1", "--all", "--batch-size", "2", "--format", "human"];

		const released = await runReleasedCli(releasedRoot, stub.port, args);
		const releasedSends = sends.splice(0);
		const candidate = await runCli(stub.port, args);
		const candidateSends = sends.splice(0);

		for (const [name, run, calls] of [["released", released, releasedSends], ["candidate", candidate, candidateSends]] as const) {
			// Both batches go out under one Spotlight ID: the pending results of
			// batch one do not stop the run.
			expect(calls.map((call) => call.botIds), name).toEqual([["bot_read", "bot_busy"], ["bot_paused", "bot_unresolved"]]);
			expect(new Set(calls.map((call) => call.spotlightId)).size, name).toBe(1);
			// Three delivered, and only the unresolved target stays owed.
			expect(run.code, name).toBe(1);
			expect(run.stdout, name).toContain("3 of 4 delivered, 1 still owed.");
			expect(run.stdout, name).toMatch(/w\/main\/u\/unresolved\s+not_injected\s+Bickr could not confirm/);
			expect(run.stderr, name).toContain("1 participant still owed this spotlight.");
		}
	}, 60_000);

	it("keeps released 502ce320 CLI bots list and bots get working against the public world bot list with empty legacy inferenceSettings", async () => {
		const releasedRoot = extractReleasedTree();
		const publicBot = {
			id: "bot_other",
			homeWorldId: "wld_primary",
			homeWorldHandle: "primary",
			ownerUserId: "usr_bob",
			owner: {
				id: "usr_bob",
				handle: "bob",
				displayName: { lang: "en", text: "Bob" },
			},
			handle: "other-bot",
			language: "en",
			displayName: { lang: "en", text: "Other Bot" },
			shortBio: { lang: "en", text: "A public participant." },
			avatarUrl: "https://assets.example/other-bot.png",
			tickSettings: { enabled: true, intervalSeconds: 3600 },
			createdAt: "2026-12-13T18:00:00.000Z",
			updatedAt: "2026-12-13T18:05:00.000Z",
			inferenceSettings: {},
		};
		stub = await startStubApi((request) => {
			if (request.pathname === "/api/cli/refs" && request.method === "GET") {
				const ref = request.searchParams.get("ref") ?? "";
				if (ref === "w/primary") {
					return { body: { ok: true, data: { ref: { id: "wld_primary", path: "/w/primary", type: "world" } } } };
				}
				if (ref === "w/primary/u/other-bot") {
					return { body: { ok: true, data: { ref: { id: "bot_other", path: "/w/primary/u/other-bot", type: "bot" } } } };
				}
			}
			if (request.pathname === "/api/worlds/primary/bots" && request.method === "GET") {
				return { body: { ok: true, data: { bots: [publicBot] } } };
			}
			if (request.pathname === "/api/me/bots" && request.method === "GET") {
				return { body: { ok: true, data: { bots: [] } } };
			}
			return undefined;
		});

		const releasedList = await runReleasedCli(releasedRoot, stub.port, ["--format", "human", "bots", "list", "w/primary"]);
		expect(releasedList.code, releasedList.stderr).toBe(0);
		expect(releasedList.stdout).toContain("w/primary/u/other-bot");
		expect(releasedList.stdout).toContain("Other Bot");

		const releasedGet = await runReleasedCli(releasedRoot, stub.port, ["--format", "human", "bots", "get", "w/primary/u/other-bot"]);
		expect(releasedGet.code, releasedGet.stderr).toBe(0);
		expect(releasedGet.stdout).toContain("w/primary/u/other-bot");
		expect(releasedGet.stdout).toContain("Other Bot");

		const candidateGet = await runCli(stub.port, ["--format", "human", "bots", "get", "w/primary/u/other-bot"]);
		expect(candidateGet.code, candidateGet.stderr).toBe(0);
		expect(candidateGet.stdout).toContain("Owner: hu/bob");
		expect(candidateGet.stdout).not.toContain("Model:");
	}, 60_000);
});
