#!/usr/bin/env node
import { globSync } from 'node:fs';
import { sep } from 'node:path';
import { experimental_readRawConfig as readRawConfig } from 'wrangler';

const deployConfig = 'apps/web/wrangler.jsonc';
const testConfig = 'apps/web/wrangler.test.jsonc';
const expectedDate = readRawConfig({ config: deployConfig }).rawConfig.compatibility_date;
if (!/^\d{4}-\d{2}-\d{2}$/.test(expectedDate)) {
	throw new Error(`${deployConfig} must set compatibility_date to a date in YYYY-MM-DD format.`);
}

const configs = globSync(['**/wrangler.{json,jsonc,toml}', '**/wrangler.*.{json,jsonc,toml}'], {
	exclude: ['**/{node_modules,dist,coverage}'],
}).map((path) => path.split(sep).join('/')).sort();
if (!configs.includes(testConfig)) {
	throw new Error(`${testConfig} is required to check the Vitest compatibility date.`);
}

for (const path of configs) {
	const { rawConfig } = readRawConfig({ config: path });
	const needsAls = path.startsWith('workers/agent-runtime/') || path === testConfig;

	checkRuntime(path, rawConfig.compatibility_date, rawConfig.compatibility_flags, needsAls);
	for (const [name, env] of Object.entries(rawConfig.env ?? {})) {
		checkRuntime(
			`${path} (env.${name})`,
			Object.hasOwn(env, 'compatibility_date') ? env.compatibility_date : rawConfig.compatibility_date,
			env.compatibility_flags ?? rawConfig.compatibility_flags,
			needsAls,
		);
	}
}
console.log(`Runtime compatibility date ${expectedDate} verified in ${configs.length} Wrangler configurations.`);

function checkRuntime(label, date, flags, needsAls) {
	if (date !== expectedDate) {
		throw new Error(`${label} must use compatibility_date ${expectedDate} from ${deployConfig}, found ${date ?? 'none'}.`);
	}
	// Transfer and rollback configurations also load runtime execution scopes.
	if (needsAls && !flags?.includes('nodejs_als')) {
		throw new Error(`${label} must explicitly enable nodejs_als for runtime execution scopes.`);
	}
}
