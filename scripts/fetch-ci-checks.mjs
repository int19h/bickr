import { lstatSync, mkdirSync, mkdtempSync, readFileSync, renameSync, rmSync } from "node:fs";
import { dirname, join, relative } from "node:path";
import { parseArgs } from "node:util";
import { assertChecks, assertCommit, buildDirectory, buildManifest, checksPath, repoRoot, run } from "./release-support.mjs";

const host = "github.com";
const repository = "int19h/bickr";
const workflow = "checks.yml";

function listGitHub(path, key) {
	const pages = JSON.parse(run("gh", [
		"api", "--hostname", host, "--paginate", "--slurp", `repos/${repository}/actions/${path}`,
	]));
	return pages.flatMap((page) => page[key]);
}

function findCandidate(commit, name) {
	const runs = listGitHub(
		`workflows/${workflow}/runs?branch=main&event=push&head_sha=${commit}&status=success&per_page=100`,
		"workflow_runs",
	).filter((run) =>
		run.name === "Candidate checks" && run.path === `.github/workflows/${workflow}` &&
		run.event === "push" && run.head_branch === "main" && run.head_sha === commit &&
		run.head_repository?.full_name === repository && run.status === "completed" && run.conclusion === "success"
	);
	if (!runs.length) throw new Error(`No successful Candidate checks run for ${commit} on a push to main.`);

	const candidates = runs.flatMap((run) => listGitHub(`runs/${run.id}/artifacts?per_page=100`, "artifacts")
		.filter((artifact) => artifact.name.startsWith("candidate-"))
		.map((artifact) => ({ artifact, run })));
	if (candidates.length > 1) throw new Error(`More than one candidate artifact for ${commit}.`);

	const candidate = candidates[0];
	if (candidate?.artifact.name !== name) throw new Error(`No ${name} artifact on a successful Candidate checks run.`);
	if (candidate.artifact.expired) throw new Error(`The ${name} artifact expired.`);
	return candidate.run;
}

const { values: { commit } } = parseArgs({ options: { commit: { type: "string" } } });
assertCommit(commit);
const name = `candidate-${commit}`;
const candidate = findCandidate(commit, name);

const releaseDirectory = dirname(checksPath);
mkdirSync(releaseDirectory, { recursive: true });
const staging = mkdtempSync(join(releaseDirectory, "ci-checks-"));
try {
	run("gh", ["run", "download", String(candidate.id), "--repo", `${host}/${repository}`, "--name", name, "--dir", staging]);

	const downloadedChecks = join(staging, relative(repoRoot, checksPath));
	const downloadedBuild = join(staging, relative(repoRoot, buildDirectory));
	if (!lstatSync(downloadedChecks).isFile() || !lstatSync(downloadedBuild).isDirectory()) {
		throw new Error("The candidate must contain a regular check record and a Pages build directory.");
	}
	const checks = JSON.parse(readFileSync(downloadedChecks, "utf8"));
	assertCommit(commit);
	assertChecks(checks, commit, buildManifest(downloadedBuild));

	mkdirSync(dirname(buildDirectory), { recursive: true });
	// Publish the record last so an interrupted replacement leaves no release approval.
	rmSync(checksPath, { force: true });
	rmSync(buildDirectory, { recursive: true, force: true });
	renameSync(downloadedBuild, buildDirectory);
	renameSync(downloadedChecks, checksPath);
} finally {
	rmSync(staging, { recursive: true, force: true });
}

console.log(`CI checks passed for ${commit}.`);
console.log(candidate.html_url);
