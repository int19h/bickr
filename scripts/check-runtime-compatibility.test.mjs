import { spawnSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { expect, it } from 'vitest';

const guard = fileURLToPath(new URL('./check-runtime-compatibility.mjs', import.meta.url));
const date = '2026-12-01';
const olderDate = '2026-11-30';
const deploy = 'apps/web/wrangler.jsonc';
const vitest = 'apps/web/wrangler.test.jsonc';
const rollback = 'workers/agent-runtime/wrangler.rollback-commit.jsonc';
const fixtures = {
	[deploy]: { compatibility_date: date, env: { preview: {} } },
	[vitest]: { compatibility_date: date, compatibility_flags: ['nodejs_als'] },
	[rollback]: { compatibility_date: date, compatibility_flags: ['nodejs_als'] },
	'workers/other/wrangler.toml': `compatibility_date = "${date}"\n`,
};

function runGuard(overrides = {}) {
	const root = mkdtempSync(join(tmpdir(), 'bickr-runtime-compatibility-'));
	try {
		for (const [path, config] of Object.entries({ ...fixtures, ...overrides })) {
			if (config === undefined) continue;
			const target = join(root, path);
			mkdirSync(dirname(target), { recursive: true });
			writeFileSync(target, typeof config === 'string' ? config : JSON.stringify(config));
		}
		return spawnSync(process.execPath, [guard], { cwd: root, encoding: 'utf8' });
	} finally {
		rmSync(root, { recursive: true, force: true });
	}
}

it('accepts matching dates and an inherited environment date', () => {
	const result = runGuard();
	expect(result.status).toBe(0);
	expect(result.stdout).toContain('4 Wrangler configurations');
});

it.each([
	[vitest, { ...fixtures[vitest], compatibility_date: olderDate }, vitest],
	[rollback, { ...fixtures[rollback], compatibility_date: olderDate }, rollback],
	[deploy, { ...fixtures[deploy], env: { preview: { compatibility_date: olderDate } } }, `${deploy} (env.preview)`],
	['tools/new-worker/wrangler.toml', `compatibility_date = "${olderDate}"\n`, 'tools/new-worker/wrangler.toml'],
])('rejects a different date in %s', (path, config, label) => {
	const result = runGuard({ [path]: config });
	expect(result.status).toBe(1);
	expect(result.stderr).toContain(`${label} must use compatibility_date ${date} from ${deploy}, found ${olderDate}.`);
});

it('rejects a missing Vitest configuration', () => {
	const result = runGuard({ [vitest]: undefined });
	expect(result.status).toBe(1);
	expect(result.stderr).toContain(`${vitest} is required`);
});
