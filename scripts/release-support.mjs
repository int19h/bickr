import { createHash } from "node:crypto";
import { spawnSync } from "node:child_process";
import { closeSync, lstatSync, mkdirSync, openSync, readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { fileURLToPath } from "node:url";

export const repoRoot = fileURLToPath(new URL("..", import.meta.url));
export const accountId = "fe55e0fbc7fbba2097b5f1e31957470f";
export const checksPath = join(repoRoot, ".wrangler/release/checks.json");
export const buildDirectory = join(repoRoot, "apps/web/dist/client");
const commandStdio = ["ignore", "pipe", "inherit"];

export function run(command, args, options = {}) {
	const result = spawnSync(command, args, {
		cwd: repoRoot, encoding: "utf8", stdio: commandStdio, ...options,
	});
	if (result.error) throw result.error;
	if (result.status !== 0) throw new Error(`${command} failed (exit ${result.status ?? result.signal}).`);
	return result.stdout?.trim() ?? "";
}

export async function withReleaseLock(action) {
	const directory = join(repoRoot, ".wrangler");
	mkdirSync(directory, { recursive: true });
	// Keep this inode. Removing the file lets another process lock a different inode.
	const fd = openSync(join(directory, "release.lock"), "a");
	try {
		const lock = spawnSync("flock", ["--nonblock", "--conflict-exit-code", "99", "3"], {
			stdio: ["ignore", "ignore", "inherit", fd],
		});
		if (lock.error?.code === "ENOENT") {
			throw new Error("Install flock and add it to PATH. Pages builds and releases require flock.", { cause: lock.error });
		}
		if (lock.error) throw lock.error;
		if (lock.status === 99) throw new Error("Another release or Pages build holds the worktree lock. Retry when it finishes.");
		if (lock.status !== 0) throw new Error(`Cannot lock the release worktree (flock exit ${lock.status ?? lock.signal}).`);
		// A child that still uses the build keeps the lock if this process exits.
		const runLocked = (command, args, { stdio, ...options } = {}) => run(command, args, {
			...options, stdio: [...(stdio === "inherit" ? ["inherit", "inherit", "inherit"] : commandStdio), fd],
		});
		return await action(runLocked);
	} finally {
		closeSync(fd);
	}
}

export function assertCommit(commit) {
	if (!/^[a-f0-9]{40}$/.test(commit ?? "")) throw new Error("--commit must be a full Git commit SHA.");
	if (run("git", ["rev-parse", "HEAD"]) !== commit) throw new Error("HEAD does not match --commit.");
	if (run("git", ["status", "--porcelain", "--untracked-files=normal"])) throw new Error("The release worktree must be clean.");
}

export function sha256(value) {
	return createHash("sha256").update(value).digest("hex");
}

export function buildManifest(directory = buildDirectory) {
	const files = {};
	function visit(relative) {
		for (const name of readdirSync(join(directory, relative)).sort()) {
			const path = join(relative, name);
			const stat = lstatSync(join(directory, path));
			if (stat.isSymbolicLink()) throw new Error(`Build contains a symbolic link: ${path}`);
			if (stat.isDirectory()) visit(path);
			else files[path] = sha256(readFileSync(join(directory, path)));
		}
	}
	visit("");
	if (!files["index.html"]) throw new Error("The Pages build has no index.html.");
	return files;
}

export function assertChecks(checks, commit, manifest) {
	if (checks.kind !== "release-checks" || checks.schemaVersion !== 1 || checks.status !== "passed" || checks.commit !== commit) {
		throw new Error("Run npm run check:release for this exact commit first.");
	}
	if (checks.lockfileSha256 !== sha256(readFileSync(join(repoRoot, "package-lock.json")))) {
		throw new Error("The dependency lockfile differs from the checked version.");
	}
	if (JSON.stringify(checks.build) !== JSON.stringify(manifest)) throw new Error("The Pages build differs from the checked build.");
}

export function releasePlan(environment, commit) {
	if (environment !== "test" && environment !== "production") throw new Error("--environment must be test or production.");
	if (!/^[a-f0-9]{40}$/.test(commit ?? "")) throw new Error("--commit must be a full Git commit SHA.");
	const test = environment === "test";
	const workers = ["forum-coordinator", "agent-runtime"].map((name) => ({
		name: `bickr-${name}${test ? "-test" : ""}`,
		// Wrangler runs custom builds from its working directory, not the config directory.
		config: ["--cwd", join(repoRoot, "workers", name), "--config",
			join(repoRoot, "workers", name, `wrangler${test ? "" : ".deploy"}.jsonc`), "--env", test ? "test" : ""],
	}));
	return {
		environment, commit, accountId,
		origin: test ? "https://test.bickr.social" : "https://bickr.social",
		workers,
		migrations: ["d1", "migrations", "apply", "BICKR_D1", "--remote", ...workers[0].config],
		pages: ["pages", "deploy", "dist/client", "--project-name=bickr", `--branch=${test ? "test" : "main"}`,
			`--commit-hash=${commit}`, "--commit-dirty=false", `--commit-message=Release ${commit}`],
	};
}

export function migrationState(local, remote) {
	const applied = new Set(remote);
	const known = new Set(local);
	const unknown = remote.filter((name) => !known.has(name));
	if (unknown.length) throw new Error(`Remote migrations are absent from this commit: ${unknown.join(", ")}`);
	return { applied: remote, pending: local.filter((name) => !applied.has(name)) };
}

export function workerDeploymentMatches(deployment, versionId) {
	return deployment.versions?.length === 1 && deployment.versions[0].version_id === versionId && deployment.versions[0].percentage === 100;
}
