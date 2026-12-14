import { spawnSync } from "node:child_process";
import { copyFileSync, existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { delimiter, dirname, join } from "node:path";
import { afterEach, beforeEach, expect, it } from "vitest";
import { sha256 } from "./release-support.mjs";

const checksPath = ".wrangler/release/checks.json";
const buildDirectory = "apps/web/dist/client";
const indexPath = `${buildDirectory}/index.html`;
const lockfile = "{}\n";
const checkedHtml = "<html>Checked build</html>";
const runUrl = "https://github.com/int19h/bickr/actions/runs/123";
let scratch, worktree, commit;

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

beforeEach(() => {
	scratch = mkdtempSync(join(tmpdir(), "bickr-ci-fetch-"));
	worktree = join(scratch, "worktree");
	mkdirSync(join(worktree, "scripts"), { recursive: true });
	for (const name of ["fetch-ci-checks.mjs", "release-support.mjs"]) {
		copyFileSync(new URL(name, import.meta.url), join(worktree, "scripts", name));
	}
	write(worktree, ".gitignore", ".wrangler/\napps/web/dist/\n");
	write(worktree, "package-lock.json", lockfile);
	git("init", "--quiet", "--template=");
	git("add", ".");
	git("-c", "user.name=Fixture", "-c", "user.email=fixture@example.com", "-c", "commit.gpgsign=false",
		"-c", "core.hooksPath=/dev/null", "commit", "--quiet", "-m", "Fixture");
	commit = git("rev-parse", "HEAD");

	// This executable shadows gh on PATH. It logs calls and supplies API responses and an extracted artifact.
	writeFileSync(join(scratch, "gh"), `#!/usr/bin/env node
const fs = require("node:fs");
const path = require("node:path");
const fixture = JSON.parse(fs.readFileSync(path.join(__dirname, "fixture.json")));
const args = process.argv.slice(2);
fs.appendFileSync(path.join(__dirname, "gh.log"), JSON.stringify(args) + "\\n");
if (args[0] === "api" && Object.hasOwn(fixture.responses, args.at(-1))) {
	console.log(JSON.stringify(fixture.responses[args.at(-1)]));
} else if (args[0] === "run" && args[1] === "download") {
	const destination = args[args.indexOf("--dir") + 1];
	if (fs.readdirSync(destination).length !== 0) throw new Error("Expected an empty download directory.");
	for (const [relative, contents] of Object.entries(fixture.files)) {
		const target = path.join(destination, relative);
		fs.mkdirSync(path.dirname(target), { recursive: true });
		fs.writeFileSync(target, contents);
	}
} else {
	throw new Error("Unexpected gh arguments: " + args.join(" "));
}
`, { mode: 0o755 });
	write(worktree, checksPath, "old record");
	write(worktree, indexPath, "old Pages build");
	write(worktree, `${buildDirectory}/stale.js`, "old file");
});

afterEach(() => rmSync(scratch, { recursive: true, force: true }));

function fetch({ requestedCommit = commit, runFields = {}, artifactPages, html = checkedHtml } = {}) {
	const name = `candidate-${commit}`;
	const run = {
		id: 123, name: "Candidate checks", path: ".github/workflows/checks.yml", event: "push",
		head_branch: "main", head_sha: commit, head_repository: { full_name: "int19h/bickr" },
		status: "completed", conclusion: "success", html_url: runUrl, ...runFields,
	};
	const checks = {
		kind: "release-checks", schemaVersion: 1, status: "passed", commit,
		lockfileSha256: sha256(lockfile), build: { "index.html": sha256(checkedHtml) },
	};
	const responses = {
		[`repos/int19h/bickr/actions/workflows/checks.yml/runs?branch=main&event=push&head_sha=${commit}&status=success&per_page=100`]: [
			{ workflow_runs: [run] },
		],
		"repos/int19h/bickr/actions/runs/123/artifacts?per_page=100": artifactPages ?? [
			{ artifacts: [{ name, expired: false }] },
		],
	};
	write(scratch, "fixture.json", JSON.stringify({ responses, files: { [checksPath]: JSON.stringify(checks), [indexPath]: html } }));
	const result = spawnSync(process.execPath, ["scripts/fetch-ci-checks.mjs", "--commit", requestedCommit], {
		cwd: worktree, encoding: "utf8", env: { ...process.env, PATH: `${scratch}${delimiter}${process.env.PATH}` },
	});
	const log = join(scratch, "gh.log");
	const calls = existsSync(log) ? readFileSync(log, "utf8").trim().split("\n").map((line) => JSON.parse(line)) : [];
	return { ...result, calls };
}

it("replaces the old record and build with a candidate from the successful main push", () => {
	const result = fetch();
	expect(result.status, result.stderr).toBe(0);
	expect(result.stdout).toContain(commit);
	expect(result.stdout).toContain(runUrl);
	expect(result.calls).toHaveLength(3);
	for (const args of result.calls.slice(0, 2)) {
		expect(args.slice(0, -1)).toEqual(["api", "--hostname", "github.com", "--paginate", "--slurp"]);
	}
	expect(result.calls[2].slice(0, -1)).toEqual([
		"run", "download", "123", "--repo", "github.com/int19h/bickr", "--name", `candidate-${commit}`, "--dir",
	]);
	expect(JSON.parse(readFileSync(join(worktree, checksPath), "utf8")).commit).toBe(commit);
	expect(readFileSync(join(worktree, indexPath), "utf8")).toBe(checkedHtml);
	expect(readdirSync(join(worktree, buildDirectory))).toEqual(["index.html"]);
	expect(readdirSync(join(worktree, dirname(checksPath)))).toEqual(["checks.json"]);
});

it("refuses a dirty worktree before it calls GitHub", () => {
	write(worktree, "untracked.txt", "dirty");
	const result = fetch();
	expect(result.status).toBe(1);
	expect(result.stderr).toContain("The release worktree must be clean.");
	expect(result.calls).toEqual([]);
});

it("refuses a different HEAD before it calls GitHub", () => {
	const result = fetch({ requestedCommit: "f".repeat(40) });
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
	const result = fetch({ runFields });
	expect(result.status).toBe(1);
	expect(result.stderr).toContain("No successful Candidate checks run");
	expect(result.calls).toHaveLength(1);
});

it("refuses multiple candidate artifacts across pages", () => {
	const candidate = { name: `candidate-${commit}`, expired: false };
	const result = fetch({ artifactPages: [{ artifacts: [candidate] }, { artifacts: [candidate] }] });
	expect(result.status).toBe(1);
	expect(result.stderr).toContain("More than one candidate artifact");
	expect(result.calls).toHaveLength(2);
});

it("refuses a manifest mismatch before it replaces the existing files", () => {
	const result = fetch({ html: "Changed build" });
	expect(result.status).toBe(1);
	expect(result.stderr).toContain("The Pages build differs from the checked build.");
	expect(result.calls).toHaveLength(3);
	expect(readFileSync(join(worktree, checksPath), "utf8")).toBe("old record");
	expect(readFileSync(join(worktree, indexPath), "utf8")).toBe("old Pages build");
	expect(readdirSync(join(worktree, dirname(checksPath)))).toEqual(["checks.json"]);
});
