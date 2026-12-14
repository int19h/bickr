import { mkdirSync, mkdtempSync, readFileSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { parseArgs } from "node:util";
import { buildWeb } from "./build-web-support.mjs";
import { assertCommit, buildManifest, checksPath, repoRoot, sha256, withReleaseLock } from "./release-support.mjs";

const { values } = parseArgs({ options: { commit: { type: "string" } } });
await withReleaseLock((run) => {
	assertCommit(values.commit);
	// A failed check must not leave a previous success available for release.
	rmSync(checksPath, { force: true });
	run("npm", ["ci"], { stdio: "inherit" });
	run("npm", ["test", "--", "--maxWorkers=2"], { stdio: "inherit" });
	const env = { ...process.env, BICKR_RELEASE_COMMIT: values.commit };
	run("npm", ["run", "build:prepare"], { stdio: "inherit", env });
	buildWeb(run, env);
	assertCommit(values.commit);
	const checks = {
		kind: "release-checks", schemaVersion: 1, status: "passed", commit: values.commit,
		completedAt: new Date().toISOString(), nodeVersion: process.version,
		lockfileSha256: sha256(readFileSync(join(repoRoot, "package-lock.json"))),
		build: buildManifest(),
	};
	mkdirSync(dirname(checksPath), { recursive: true });
	const staging = mkdtempSync(join(repoRoot, ".wrangler/local-checks-"));
	try {
		const record = join(staging, "checks.json");
		writeFileSync(record, `${JSON.stringify(checks, null, 2)}\n`);
		renameSync(record, checksPath);
	} finally {
		rmSync(staging, { recursive: true, force: true });
	}
	console.log(`Checks passed for ${values.commit}. Record: ${checksPath}`);
});
