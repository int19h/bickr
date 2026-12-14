import { spawn, spawnSync } from "node:child_process";
import { once } from "node:events";
import { copyFileSync, existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { delimiter, dirname, join } from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import { strToU8, zipSync } from "fflate";
import { afterEach, beforeEach, expect, it } from "vitest";
import { buildManifest, sha256 } from "./release-support.mjs";

const checksPath = ".wrangler/release/checks.json";
const buildDirectory = "apps/web/dist/client";
const indexPath = `${buildDirectory}/index.html`;
const lockfile = "{}\n";
const checkedHtml = "<html>Checked build</html>";
const runUrl = "https://github.com/int19h/bickr/actions/runs/123";
let scratch, worktree, commit, fixtureCount;

function write(root, path, contents) {
	const target = join(root, path);
	mkdirSync(dirname(target), { recursive: true });
	writeFileSync(target, contents);
}

function git(...args) {
	const result = spawnSync("git", args, { cwd: worktree, encoding: "utf8" });
	if (result.status !== 0) throw new Error(result.stderr, { cause: result.error });
	return result.stdout.trim();
}

function record(html) {
	return {
		kind: "release-checks", schemaVersion: 1, status: "passed", commit,
		lockfileSha256: sha256(lockfile), build: { "index.html": sha256(html) },
	};
}

beforeEach(() => {
	scratch = mkdtempSync(join(tmpdir(), "bickr-ci-fetch-"));
	fixtureCount = 0;
	worktree = join(scratch, "worktree");
	mkdirSync(join(worktree, "scripts"), { recursive: true });
	for (const name of [
		"fetch-ci-checks.mjs", "release-support.mjs", "release.mjs", "verify-release.mjs",
		"check-release.mjs", "build-web.mjs", "build-web-support.mjs",
	]) {
		copyFileSync(new URL(name, import.meta.url), join(worktree, "scripts", name));
	}
	write(worktree, ".gitignore", ".wrangler/\napps/web/dist/\nnode_modules/\n");
	write(worktree, "package-lock.json", lockfile);
	write(worktree, "scripts/check-pages-static-config.mjs", 'console.log("fixture static check");\n');
	git("init", "--quiet", "--template=");
	git("add", ".");
	git("-c", "user.name=Fixture", "-c", "user.email=fixture@example.com", "-c", "commit.gpgsign=false",
		"-c", "core.hooksPath=/dev/null", "commit", "--quiet", "-m", "Fixture");
	commit = git("rev-parse", "HEAD");
	mkdirSync(join(worktree, "node_modules"));
	symlinkSync(new URL("../node_modules/fflate", import.meta.url), join(worktree, "node_modules/fflate"), "dir");

	writeFileSync(join(scratch, "gh"), `#!/usr/bin/env node
const fs = require("node:fs");
const path = require("node:path");
const root = process.env.TEST_GITHUB_FIXTURE;
const fixture = JSON.parse(fs.readFileSync(path.join(root, "fixture.json")));
const args = process.argv.slice(2);
fs.appendFileSync(path.join(root, "gh.log"), JSON.stringify(args) + "\\n");
const [command, flag, host, endpoint] = args;
if (command !== "api" || flag !== "--hostname" || host !== "github.com" || !endpoint.startsWith("repos/int19h/bickr/actions/")) {
	throw new Error("Unexpected gh arguments: " + args.join(" "));
}
const url = new URL("https://api.github.com/" + endpoint);
const action = url.pathname.split("/actions/")[1];
const afterDownload = fs.existsSync(path.join(root, "downloaded"));
if (action === "artifacts/101/zip") {
	fs.writeFileSync(path.join(root, "downloaded"), "");
	process.stdout.write(fs.readFileSync(path.join(root, "archive.zip")));
} else if (action === "runs/123") {
	console.log(JSON.stringify(fixture.currentRun));
} else {
	const runs = action === "workflows/checks.yml/runs";
	const run = /^runs\\/(\\d+)\\/artifacts$/.exec(action);
	if (!runs && !run) throw new Error("Unexpected GitHub endpoint: " + action);
	if (runs && (url.searchParams.get("branch") !== "main" || url.searchParams.get("event") !== "push" ||
		url.searchParams.get("head_sha") !== fixture.currentRun.head_sha || url.searchParams.get("status") !== "success")) {
		throw new Error("The run query must name the successful main push and exact commit.");
	}
	const key = runs ? "workflow_runs" : "artifacts";
	const rows = runs ? (afterDownload ? fixture.finalRuns : fixture.runs) :
		(afterDownload ? fixture.finalArtifacts : fixture.artifacts)[run[1]] ?? [];
	const size = Number(url.searchParams.get("per_page"));
	const page = Number(url.searchParams.get("page"));
	if (size !== 25 || page < 1) throw new Error("Expected one bounded page.");
	const total = runs ? fixture.reportedRunCount ?? rows.length : rows.length;
	console.log(JSON.stringify({ total_count: total, [key]: rows.slice((page - 1) * size, page * size) }));
}
`, { mode: 0o755 });
	// A lock regression must not start a real npm command in this fixture.
	writeFileSync(join(scratch, "npm"), "#!/bin/sh\necho 'Unexpected npm command' >&2\nexit 72\n", { mode: 0o755 });
	write(worktree, checksPath, JSON.stringify(record("old Pages build")));
	write(worktree, indexPath, "old Pages build");
});

afterEach(() => rmSync(scratch, { recursive: true, force: true }));

function fixture({
	runFields = {}, finalRunFields = {}, currentRunFields = {}, artifactRows, finalArtifactRows,
	otherRuns = [], otherArtifacts = {}, html = checkedHtml, recordHtml = checkedHtml, reportedRunCount, extraEntries = {},
} = {}) {
	const root = join(scratch, String(++fixtureCount));
	const run = {
		id: 123, run_attempt: 1, name: "Candidate checks", path: ".github/workflows/checks.yml", event: "push",
		head_branch: "main", head_sha: commit, head_repository: { full_name: "int19h/bickr" },
		status: "completed", conclusion: "success", html_url: runUrl, ...runFields,
	};
	const archive = zipSync({
		[checksPath]: strToU8(JSON.stringify(record(recordHtml))), [indexPath]: strToU8(html), ...extraEntries,
	}, { level: 0 });
	const artifact = {
		id: 101, name: `candidate-${commit}`, expired: false, digest: `sha256:${sha256(archive)}`, size_in_bytes: archive.byteLength,
	};
	const artifacts = { ...otherArtifacts, 123: artifactRows?.(artifact) ?? [artifact] };
	write(root, "fixture.json", JSON.stringify({
		runs: [...otherRuns, run], finalRuns: [...otherRuns, { ...run, ...finalRunFields }],
		artifacts, finalArtifacts: { ...artifacts, 123: finalArtifactRows?.(artifact) ?? artifacts[123] },
		currentRun: { ...run, ...finalRunFields, ...currentRunFields }, reportedRunCount,
	}));
	write(root, "archive.zip", archive);
	return root;
}

function commandOptions(root) {
	return {
		cwd: worktree, env: {
			...process.env, PATH: `${scratch}${delimiter}${process.env.PATH}`,
			TEST_GITHUB_FIXTURE: root,
		},
	};
}

function fetch(root = fixture(), requestedCommit = commit) {
	const result = spawnSync(process.execPath, ["scripts/fetch-ci-checks.mjs", "--commit", requestedCommit], {
		...commandOptions(root), encoding: "utf8", timeout: 25_000,
	});
	const log = join(root, "gh.log");
	const calls = existsSync(log) ? readFileSync(log, "utf8").trim().split("\n").map((line) => JSON.parse(line)) : [];
	return { ...result, calls };
}

function assertInstalled(html) {
	const checks = JSON.parse(readFileSync(join(worktree, checksPath), "utf8"));
	expect(readFileSync(join(worktree, indexPath), "utf8")).toBe(html);
	expect(checks).toEqual(record(html));
	expect(buildManifest(join(worktree, buildDirectory))).toEqual(checks.build);
}

it("installs the exact candidate ID for a stable successful rerun", () => {
	const root = fixture({ runFields: { run_attempt: 2 } });
	write(worktree, `${buildDirectory}/stale.js`, "old file");
	const result = fetch(root);
	expect(result.status, result.stderr).toBe(0);
	expect(result.stdout).toContain(commit);
	expect(result.stdout).toContain(runUrl);
	expect(result.calls).toHaveLength(6);
	expect(result.calls[2]).toEqual(["api", "--hostname", "github.com", "repos/int19h/bickr/actions/artifacts/101/zip"]);
	expect(result.calls.at(-1).at(-1)).toBe("repos/int19h/bickr/actions/runs/123");
	assertInstalled(checkedHtml);
	expect(readdirSync(join(worktree, buildDirectory))).toEqual(["index.html"]);
	expect(readdirSync(join(worktree, ".wrangler")).sort()).toEqual(["release", "release.lock"]);
});

it("refuses a dirty worktree before it calls GitHub", () => {
	write(worktree, "untracked.txt", "dirty");
	const result = fetch();
	expect(result.status).toBe(1);
	expect(result.stderr).toContain("The release worktree must be clean.");
	expect(result.calls).toEqual([]);
});

it("refuses a different HEAD before it calls GitHub", () => {
	const result = fetch(fixture(), "f".repeat(40));
	expect(result.status).toBe(1);
	expect(result.stderr).toContain("HEAD does not match --commit.");
	expect(result.calls).toEqual([]);
});

it.each([
	["pull request", { event: "pull_request" }],
	["other branch", { head_branch: "feature" }],
	["failed", { conclusion: "failure" }],
	["cancelled", { conclusion: "cancelled" }],
])("refuses a %s run before it lists artifacts", (_label, runFields) => {
	const result = fetch(fixture({ runFields }));
	expect(result.status).toBe(1);
	expect(result.stderr).toContain("No successful Candidate checks run");
	expect(result.calls).toHaveLength(1);
});

it.each([
	["a changed attempt", { finalRunFields: { run_attempt: 2 } }, "run attempt or artifact changed"],
	["a replaced artifact", { finalArtifactRows: (item) => [{ ...item, id: 102 }] }, "run attempt or artifact changed"],
	["an archive with the wrong digest", { artifactRows: (item) => [{ ...item, digest: `sha256:${"0".repeat(64)}` }] }, "differs from GitHub's artifact digest"],
	["a now expired artifact", { finalArtifactRows: (item) => [{ ...item, expired: true }] }, "artifact expired"],
	["an expired duplicate", { finalArtifactRows: (item) => [item, { ...item, id: 102, expired: true }] }, "More than one candidate artifact"],
	["an attempt that starts after the final run search", { currentRunFields: { run_attempt: 2, status: "in_progress" } }, "run attempt changed or no longer succeeded"],
	["a manifest mismatch", { html: "Changed build" }, "The Pages build differs from the checked build."],
	["a path outside the archive root", { extraEntries: { [`${buildDirectory}/../../../escaped.txt`]: strToU8("unexpected") } }, "Invalid or duplicate candidate archive path"],
])("refuses %s before it replaces either file", (_label, input, message) => {
	const result = fetch(fixture(input));
	expect(result.status).toBe(1);
	expect(result.stderr).toContain(message);
	assertInstalled("old Pages build");
});

it("counts candidates across artifact pages and across runs", () => {
	const other = { id: 124, run_attempt: 1, name: "Candidate checks", path: ".github/workflows/checks.yml", event: "push",
		head_branch: "main", head_sha: commit, head_repository: { full_name: "int19h/bickr" }, status: "completed", conclusion: "success" };
	const otherArtifacts = {
		124: [
			...Array.from({ length: 25 }, (_, index) => ({ id: index + 1, name: `other-${index}` })),
			{ id: 120, name: `candidate-${commit}`, expired: true },
		],
	};
	const result = fetch(fixture({ otherRuns: [other], otherArtifacts }));
	expect(result.status).toBe(1);
	expect(result.stderr).toContain("More than one candidate artifact");
	expect(result.calls.some(([, , , endpoint]) => endpoint.endsWith("runs/124/artifacts?per_page=25&page=2"))).toBe(true);
	expect(result.calls).toHaveLength(4);
});

it("scans full-size run and artifact rows whose complete responses exceed 1 MiB", () => {
	const runDetails = "x".repeat(11_600);
	const otherRuns = Array.from({ length: 100 }, (_, index) => ({ id: index + 200, conclusion: "failure", details: runDetails }));
	const artifactDetails = "x".repeat(640);
	const otherArtifacts = Array.from({ length: 1_700 }, (_, index) => ({ id: index + 200, name: `other-${index}`, details: artifactDetails }));
	expect(Buffer.byteLength(JSON.stringify(otherRuns))).toBeGreaterThan(1_048_576);
	expect(Buffer.byteLength(JSON.stringify(otherArtifacts))).toBeGreaterThan(1_048_576);
	const html = "x".repeat(1_100_000);
	const result = fetch(fixture({ otherRuns, html, recordHtml: html, artifactRows: (candidate) => [...otherArtifacts, candidate] }));
	expect(result.status, result.stderr).toBe(0);
	assertInstalled(html);
}, 30_000);

it("refuses a capped run list", () => {
	const result = fetch(fixture({ reportedRunCount: 1000 }));
	expect(result.status).toBe(1);
	expect(result.stderr).toContain("Cannot prove candidate uniqueness");
	expect(result.calls).toHaveLength(1);
});

it("refuses a response page over the metadata buffer bound", () => {
	const result = fetch(fixture({ runFields: { details: "x".repeat(2 * 1024 * 1024) } }));
	expect(result.status).toBe(1);
	expect(result.stderr).toContain("GitHub response exceeds 2 MiB");
	expect(result.calls).toHaveLength(1);
});

it.each(["local check", "ordinary Pages build", "Pages build without import.meta.main"])("builds under the lock from the %s entry point", (mode) => {
	writeFileSync(join(scratch, "npm"), '#!/bin/sh\nprintf "npm %s\\n" "$*"\n');
	write(worktree, "node_modules/vite/package.json", '{"type":"module"}');
	write(worktree, "node_modules/vite/bin/vite.js", `
import { existsSync, fstatSync, writeFileSync } from "node:fs";
if (existsSync("../../.wrangler/release/checks.json")) throw new Error("The old record still exists.");
fstatSync(3);
console.log("vite " + process.argv.slice(2).join(" "));
if (process.argv.length === 3) writeFileSync("dist/client/index.html", process.env.BICKR_RELEASE_COMMIT ?? "development build");
`);
	const localCheck = mode === "local check";
	const args = localCheck ? ["scripts/check-release.mjs", "--commit", commit] : ["scripts/build-web.mjs"];
	if (mode === "Pages build without import.meta.main") {
		// Node 24.0 and 24.1 omit this property. Reproduce that on newer CI runners.
		write(scratch, "omit-main.mjs", `
const entry = new URL("./worktree/scripts/build-web.mjs", import.meta.url).href;
export async function load(url, context, nextLoad) {
	const loaded = await nextLoad(url, context);
	if (url !== entry) return loaded;
	return { ...loaded, source: "Reflect.deleteProperty(import.meta, 'main');\\n" + Buffer.from(loaded.source).toString("utf8") };
}
`);
		args.unshift("--experimental-loader", join(scratch, "omit-main.mjs"));
	}
	const result = spawnSync(process.execPath, args, { ...commandOptions(fixture()), encoding: "utf8" });
	expect(result.status, result.stderr).toBe(0);
	const expected = ["vite build", "vite build --config vite.diagram.config.ts", "fixture static check"];
	if (localCheck) {
		expect(result.stdout.split("\n").slice(0, 6)).toEqual([
			"npm ci", "npm test -- --maxWorkers=2", "npm run build:prepare", ...expected,
		]);
		const checks = JSON.parse(readFileSync(join(worktree, checksPath), "utf8"));
		expect(checks.build).toEqual(record(commit).build);
		expect(checks.commit).toBe(commit);
	} else {
		expect(result.stdout.trim().split("\n")).toEqual(expected);
		expect(existsSync(join(worktree, checksPath))).toBe(false);
		expect(readFileSync(join(worktree, indexPath), "utf8")).toBe("development build");
	}
});

it("reports the missing flock prerequisite before it changes the build or record", () => {
	const result = spawnSync(process.execPath, ["scripts/build-web.mjs"], {
		cwd: worktree, encoding: "utf8", env: { ...process.env, PATH: scratch },
	});
	expect(result.status).toBe(1);
	expect(result.stderr).toContain("Install flock and add it to PATH.");
	assertInstalled("old Pages build");
});

it.each(["complete", "interrupted"])("excludes other writers and readers when a fetch is %s", async (mode) => {
	const root = fixture();
	const marker = join(root, "build-replaced");
	const pause = join(root, "pause.mjs");
	write(root, "pause.mjs", `
import fs from "node:fs";
import { syncBuiltinESMExports } from "node:module";
const rename = fs.renameSync;
fs.renameSync = (source, destination) => {
	rename(source, destination);
	if (destination.endsWith("/apps/web/dist/client")) {
		fs.writeFileSync(${JSON.stringify(marker)}, "");
		process.kill(process.pid, "SIGSTOP");
	}
};
syncBuiltinESMExports();
`);
	const first = spawn(process.execPath, ["--import", pause, "scripts/fetch-ci-checks.mjs", "--commit", commit], {
		...commandOptions(root), stdio: "ignore",
	});
	const exited = once(first, "exit");
	try {
		for (let tries = 0; !existsSync(marker) && tries < 250; tries++) {
			if (first.exitCode !== null || first.signalCode !== null) break;
			await delay(10);
		}
		expect(existsSync(marker)).toBe(true);
		expect(existsSync(join(worktree, checksPath))).toBe(false);
		expect(readFileSync(join(worktree, indexPath), "utf8")).toBe(checkedHtml);
		const nextHtml = "<html>Other checked build</html>";
		const next = fixture({ html: nextHtml, recordHtml: nextHtml });
		const overlapping = fetch(next);
		expect(overlapping.status).toBe(1);
		expect(overlapping.stderr).toContain("holds the worktree lock");
		for (const args of [
			["scripts/check-release.mjs", "--commit", commit],
			["scripts/release.mjs", "--environment", "test", "--commit", commit],
			["scripts/build-web.mjs"],
		]) {
			const blocked = spawnSync(process.execPath, args, { ...commandOptions(root), encoding: "utf8" });
			expect(blocked.status).toBe(1);
			expect(blocked.stderr).toContain("holds the worktree lock");
		}
		first.kill(mode === "complete" ? "SIGCONT" : "SIGKILL");
		expect(await exited).toEqual(mode === "complete" ? [0, null] : [null, "SIGKILL"]);
		if (mode === "complete") assertInstalled(checkedHtml);
		else expect(existsSync(join(worktree, checksPath))).toBe(false);
		const retry = fetch(next);
		expect(retry.status, retry.stderr).toBe(0);
		assertInstalled(nextHtml);
	} finally {
		first.kill("SIGKILL");
		await exited;
	}
}, 12_000);
