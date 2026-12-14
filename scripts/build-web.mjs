import { rmSync } from "node:fs";
import { buildWeb } from "./build-web-support.mjs";
import { checksPath, withReleaseLock } from "./release-support.mjs";

await withReleaseLock((run) => {
	// An ordinary build replaces the files named by the previous check record.
	rmSync(checksPath, { force: true });
	buildWeb(run);
});
