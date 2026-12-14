import { rmSync } from "node:fs";
import { createRequire } from "node:module";
import { dirname, join } from "node:path";
import { checksPath, repoRoot, withReleaseLock } from "./release-support.mjs";

export function buildWeb(run, env = process.env) {
	const cwd = join(repoRoot, "apps/web");
	const require = createRequire(join(cwd, "package.json"));
	const vite = join(dirname(require.resolve("vite/package.json")), "bin/vite.js");
	const options = { cwd, env, stdio: "inherit" };
	run(process.execPath, [vite, "build"], options);
	run(process.execPath, [vite, "build", "--config", "vite.diagram.config.ts"], options);
	run(process.execPath, [join(repoRoot, "scripts/check-pages-static-config.mjs")], options);
}

if (import.meta.main) {
	await withReleaseLock((run) => {
		// An ordinary build replaces the files named by the previous check record.
		rmSync(checksPath, { force: true });
		buildWeb(run);
	});
}
