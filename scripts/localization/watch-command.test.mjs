import { spawn } from 'node:child_process';
import { cpSync, mkdirSync, mkdtempSync, readFileSync, renameSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { expect, it } from 'vitest';
import { repository } from './paths.ts';

const stops = [
	['invalid sources', null, 1],
	['template edits', null, 1, true],
	...(process.platform === 'win32' ? [] : [['terminal hangup', 'SIGHUP', 129], ['terminal quit', 'SIGQUIT', 131]]),
];

function replaceSource(root, path, contents) {
	// Stage outside the watched source trees so generation only sees complete files.
	const staged = join(root, 'source-edit.tmp');
	writeFileSync(staged, contents);
	renameSync(staged, path);
}

function killProcessGroup(pid) {
	try { process.kill(-pid, 'SIGKILL'); }
	catch (error) { if (error.code !== 'ESRCH') throw error; }
}

it.each(stops)('restarts with edited catalog text and stops on %s', async (_label, signal, code, templateEdit) => {
	const temporaryRoot = join(repository, '.wrangler/localization-watch-tests');
	mkdirSync(temporaryRoot, { recursive: true });
	const root = mkdtempSync(join(temporaryRoot, 'fixture-'));
	for (const path of ['packages/shared/src', 'workers/agent-runtime/src/localization', 'scripts/localization', 'scripts/generate-localization.ts', 'package.json']) {
		mkdirSync(dirname(join(root, path)), { recursive: true });
		cpSync(join(repository, path), join(root, path), { recursive: true });
	}
	symlinkSync(join(repository, 'node_modules'), join(root, 'node_modules'), 'dir');
	if (templateEdit) {
		writeFileSync(join(root, 'workers/agent-runtime/src/localization/result-template-views.ts'), 'export type EmptyView = Record<never, never>;\n');
		writeFileSync(join(root, 'workers/agent-runtime/src/localization/templates/sample.md'), '{{! view: EmptyView }}\n---');
	}
	writeFileSync(join(root, 'server.mjs'), `
import { readFileSync, writeSync } from 'node:fs';
import { factoryText } from './packages/shared/src/localization/index.ts';
const text = factoryText('en').format('factory.translationPrompt');
const templateModule = 'workers/agent-runtime/src/.generated/localization/result-templates.ts';
const hasDivider = ${!!templateEdit} && readFileSync(templateModule, 'utf8').includes('=======');
process.on('SIGTERM', () => {
	writeSync(1, 'STOP:' + process.pid + '\\n');
	process.exit(0);
});
setInterval(() => {}, 1000);
// Publish all readiness data after the handler is installed. Write both
// markers synchronously so process.exit cannot truncate shutdown output.
writeSync(1, 'READY:' + process.pid + ':' + hasDivider + ':' + text + '\\n');
`);
	const wrapper = spawn(process.execPath, ['scripts/localization/watch-command.ts', '--', 'node', 'server.mjs'], {
		cwd: root, stdio: ['ignore', 'pipe', 'pipe'], detached: process.platform !== 'win32',
	});
	let stdout = '';
	let stderr = '';
	wrapper.stdout.setEncoding('utf8').on('data', (chunk) => { stdout += chunk; });
	wrapper.stderr.setEncoding('utf8').on('data', (chunk) => { stderr += chunk; });
	const closed = new Promise((resolve) => wrapper.once('close', (code) => resolve(code)));
	const ready = (text, hasDivider = false) => [...stdout.matchAll(/^READY:\d+:([^\n]*)\n/gm)]
		.some(([, state]) => state === `${hasDivider}:${text}`);
	const originalText = 'Translate to English.';
	const editedText = originalText + ' Watch restart test.';
	try {
		await expect.poll(() => ready(originalText), { timeout: templateEdit ? 45000 : 15000 }).toBe(true);
		const source = join(root, 'packages/shared/src/localization/en/factory.yaml');
		const original = readFileSync(source, 'utf8');
		replaceSource(root, source, original.replace(originalText, editedText));
		await expect.poll(() => ready(editedText), { timeout: templateEdit ? 45000 : 15000 }).toBe(true);
		if (templateEdit) {
			replaceSource(root, join(root, 'workers/agent-runtime/src/localization/templates/sample.md'), '{{! view: EmptyView }}\n=======');
			await expect.poll(() => ready(editedText, true), { timeout: 30000 }).toBe(true);
		}
		if (signal) wrapper.kill(signal);
		else {
			// Node 24.21's recursive Linux watcher can miss a second replacement of the same file.
			const invalidSource = join(root, 'packages/shared/src/localization/fr/factory.yaml');
			replaceSource(root, invalidSource, readFileSync(invalidSource, 'utf8').replace('{{username}}', '{{invalidUsername}}'));
		}
		const exit = await Promise.race([closed, delay(15000, 'timeout', { ref: false })]);
		expect(exit, stderr).toBe(code);
		if (!signal) expect(stderr).toContain('Unknown instruction template parameter');
		// A second file notification can stop a server before it announces readiness.
		// Every server that did announce readiness must stop before the next one.
		const readyPids = [...stdout.matchAll(/^READY:(\d+):/gm)].map(([, pid]) => pid);
		expect(stdout.match(/^(?:READY:\d+(?=:)|STOP:\d+$)/gm))
			.toEqual(readyPids.flatMap((pid) => [`READY:${pid}`, `STOP:${pid}`]));
	} finally {
		if (wrapper.exitCode === null && wrapper.signalCode === null) wrapper.kill('SIGTERM');
		const closeResult = await Promise.race([closed, delay(5000, 'timeout', { ref: false })]);
		// Only these process groups were spawned by this fixture.
		if (process.platform !== 'win32' && closeResult === 'timeout') {
			const latestServer = [...stdout.matchAll(/^READY:(\d+):/gm)].at(-1);
			const pids = latestServer ? [Number(latestServer[1])] : [];
			if (wrapper.pid) pids.push(wrapper.pid);
			for (const pid of pids) killProcessGroup(pid);
		}
		rmSync(root, { recursive: true, force: true });
	}
}, 90000);
