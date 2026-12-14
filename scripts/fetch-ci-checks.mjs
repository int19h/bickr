import { closeSync, mkdirSync, mkdtempSync, openSync, readFileSync, renameSync, rmSync, statSync, writeFileSync } from "node:fs";
import { dirname, join, relative } from "node:path";
import { parseArgs } from "node:util";
import { unzipSync } from "fflate";
import { assertChecks, assertCommit, buildDirectory, buildManifest, checksPath, repoRoot, run, sha256, withReleaseLock } from "./release-support.mjs";

const repository = "int19h/bickr";
const workflow = "checks.yml";
const pageSize = 25;
const maxPageBytes = 2 * 1024 * 1024;
const maxZipBytes = 64 * 1024 * 1024;
const maxExtractedBytes = 256 * 1024 * 1024;
const recordEntry = relative(repoRoot, checksPath);
const buildEntry = relative(repoRoot, buildDirectory);
const ghApi = (path) => ["api", "--hostname", "github.com", `repos/${repository}/actions/${path}`];

function readGitHub(path) {
	try {
		return JSON.parse(run("gh", ghApi(path), { maxBuffer: maxPageBytes }));
	} catch (error) {
		if (error.code === "ENOBUFS") throw new Error(`GitHub response exceeds 2 MiB for ${path}. Cannot prove candidate uniqueness.`, { cause: error });
		throw error;
	}
}

function* listGitHub(path, key, maxRows) {
	const separator = path.includes("?") ? "&" : "?";
	const seen = new Set();
	let total;
	for (let page = 1; ; page++) {
		const response = readGitHub(`${path}${separator}per_page=${pageSize}&page=${page}`);
		const rows = response[key];
		total ??= response.total_count;
		if (!Number.isSafeInteger(total) || total < 0 || total > maxRows) {
			throw new Error(`GitHub row count for ${path} exceeds the supported limit of ${maxRows} or is invalid. Cannot prove candidate uniqueness.`);
		}
		if (response.total_count !== total || !Array.isArray(rows) || rows.length !== Math.min(pageSize, total - seen.size)) {
			throw new Error(`GitHub returned incomplete or changing pages for ${path}. Cannot prove candidate uniqueness.`);
		}
		for (const row of rows) {
			if (!Number.isSafeInteger(row.id) || row.id < 1 || seen.has(row.id)) {
				throw new Error(`GitHub returned an invalid or repeated ID for ${path}. Cannot prove candidate uniqueness.`);
			}
			seen.add(row.id);
			yield row;
		}
		if (seen.size === total) return;
	}
}

function successfulMainRun(run, commit) {
	return run.name === "Candidate checks" && run.path === `.github/workflows/${workflow}` &&
		run.event === "push" && run.head_branch === "main" && run.head_sha === commit &&
		run.head_repository?.full_name === repository && run.status === "completed" && run.conclusion === "success";
}

function findCandidate(commit, name) {
	const path = `workflows/${workflow}/runs?branch=main&event=push&head_sha=${commit}&status=success`;
	let foundRun = false;
	let candidate;
	// GitHub caps filtered searches at 1,000 rows. The cap cannot prove completeness.
	for (const run of listGitHub(path, "workflow_runs", 999)) {
		if (!successfulMainRun(run, commit)) continue;
		foundRun = true;
		for (const artifact of listGitHub(`runs/${run.id}/artifacts`, "artifacts", 10_000)) {
			if (!artifact.name.startsWith("candidate-")) continue;
			if (candidate) throw new Error(`More than one candidate artifact for ${commit}.`);
			candidate = { run, artifact };
		}
	}
	if (!foundRun) throw new Error(`No successful Candidate checks run for ${commit} on a push to main.`);
	if (candidate?.artifact.name !== name) throw new Error(`No ${name} artifact on a successful Candidate checks run.`);
	const { run, artifact } = candidate;
	if (artifact.expired !== false) throw new Error(`The ${name} artifact expired or has unknown expiration status.`);
	if (!Number.isSafeInteger(run.run_attempt) || run.run_attempt < 1 || !/^sha256:[a-f0-9]{64}$/.test(artifact.digest ?? "")) {
		throw new Error("GitHub did not provide a valid run attempt and artifact digest.");
	}
	if (!Number.isSafeInteger(artifact.size_in_bytes) || artifact.size_in_bytes <= 0 || artifact.size_in_bytes > maxZipBytes) {
		throw new Error("GitHub reported an invalid artifact size or a size above 64 MiB.");
	}
	return { runId: run.id, attempt: run.run_attempt, artifactId: artifact.id, digest: artifact.digest, url: run.html_url };
}

function downloadCandidate(candidate, staging) {
	const archive = join(staging, "candidate.zip");
	const fd = openSync(archive, "wx");
	try {
		// The ZIP goes straight to disk, so its bytes do not use the child-process output buffer.
		run("gh", ghApi(`artifacts/${candidate.artifactId}/zip`), { stdio: ["ignore", fd, "inherit"] });
	} finally {
		closeSync(fd);
	}
	if (statSync(archive).size > maxZipBytes) throw new Error("The downloaded candidate exceeds 64 MiB.");
	const bytes = readFileSync(archive);
	if (`sha256:${sha256(bytes)}` !== candidate.digest) throw new Error("The downloaded candidate differs from GitHub's artifact digest.");

	const entries = new Set();
	let size = 0;
	const files = unzipSync(bytes, { filter: ({ name, originalSize }) => {
		if (name !== recordEntry && (!name.startsWith(`${buildEntry}/`) || name.endsWith("/"))) return false;
		if (name.includes("\\") || name.split("/").some((part) => part === "" || part === "." || part === "..") || entries.has(name)) {
			throw new Error(`Invalid or duplicate candidate archive path: ${name}`);
		}
		entries.add(name);
		size += originalSize;
		if (size > maxExtractedBytes) throw new Error("The extracted candidate exceeds 256 MiB.");
		return true;
	} });
	for (const [name, content] of Object.entries(files)) {
		const target = join(staging, name);
		mkdirSync(dirname(target), { recursive: true });
		writeFileSync(target, content, { flag: "wx" });
	}
}

function assertSameCandidate(candidate, commit, name) {
	const latest = findCandidate(commit, name);
	if (latest.runId !== candidate.runId || latest.attempt !== candidate.attempt ||
		latest.artifactId !== candidate.artifactId || latest.digest !== candidate.digest) {
		throw new Error("The Candidate checks run attempt or artifact changed during the download.");
	}
	// The filtered search and artifact pages are separate requests. Read the run's
	// current attempt last so a rerun during the artifact lookup cannot pass.
	const run = readGitHub(`runs/${candidate.runId}`);
	if (run.id !== candidate.runId || run.run_attempt !== candidate.attempt || !successfulMainRun(run, commit)) {
		throw new Error("The Candidate checks run attempt changed or no longer succeeded.");
	}
}

const { values: { commit } } = parseArgs({ options: { commit: { type: "string" } } });
assertCommit(commit);
const name = `candidate-${commit}`;
const candidate = findCandidate(commit, name);

const stateDirectory = join(repoRoot, ".wrangler");
mkdirSync(stateDirectory, { recursive: true });
const staging = mkdtempSync(join(stateDirectory, "ci-checks-"));
try {
	downloadCandidate(candidate, staging);
	const downloadedChecks = join(staging, recordEntry);
	const downloadedBuild = join(staging, buildEntry);
	const checks = JSON.parse(readFileSync(downloadedChecks, "utf8"));

	await withReleaseLock(() => {
		assertChecks(checks, commit, buildManifest(downloadedBuild));
		assertSameCandidate(candidate, commit, name);
		assertCommit(commit);
		mkdirSync(dirname(buildDirectory), { recursive: true });
		mkdirSync(dirname(checksPath), { recursive: true });
		// Publish the record last so an interrupted replacement leaves no release approval.
		rmSync(checksPath, { force: true });
		rmSync(buildDirectory, { recursive: true, force: true });
		renameSync(downloadedBuild, buildDirectory);
		renameSync(downloadedChecks, checksPath);
	});
} finally {
	rmSync(staging, { recursive: true, force: true });
}

console.log(`CI checks passed for ${commit}.`);
console.log(candidate.url);
