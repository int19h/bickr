import { localizationPlugin } from './scripts/localization/vite-plugin.ts';
import { cloudflareTest } from "@cloudflare/vitest-plugin";
import { kCurrentWorker } from "miniflare";
import { configDefaults, defineConfig } from "vitest/config";

// One glob, so a file can never be claimed by both the DOM and workerd projects.
const domTests = "apps/web/src/**/*.dom.test.tsx";

export default defineConfig({
	plugins: [localizationPlugin()],
	test: {
		watchTriggerPatterns: [{
			pattern: /(?:packages\/shared|workers\/agent-runtime)\/src\/localization\/.*\.(yaml|md)$/,
			testsToRun: () => ['workers/agent-runtime/src/localization/instruction-catalogs.node.test.ts'],
		}],
		projects: [
			{
				test: {
					name: "node",
					environment: "node",
					include: [
						"packages/shared/src/**/*.node.test.ts",
						"packages/cli/src/**/*.test.ts",
						"scripts/**/*.test.mjs",
						"workers/agent-runtime/src/runtime/**/*.test.ts",
						"workers/agent-runtime/src/localization/**/*.node.test.ts",
						"workers/agent-runtime/src/avatar/janitor.test.ts",
						// Reads the Wrangler configurations from disk, which needs a real
						// filesystem rather than the workerd pool.
						"workers/forum-coordinator/src/**/*.test.ts",
					],
					exclude: [...configDefaults.exclude],
				},
			},
			{
				// Browser components whose behavior is a sequence of renders rather
				// than one output: hook state across a prop change, effect ordering,
				// cleanup. They need a real React render loop, which needs a
				// document, so they run here instead of in workerd. Static markup
				// assertions stay in the cloudflare project with the rest.
				//
				// The `dom` glob is `.dom.test.tsx` rather than a directory so that a
				// subsystem's render-sequence tests stay next to the subsystem.
				test: {
					name: "dom",
					environment: "happy-dom",
					include: [domTests],
					exclude: [...configDefaults.exclude],
				},
			},
			{
				plugins: [
					cloudflareTest({
						wrangler: { configPath: "./apps/web/wrangler.test.jsonc" },
						main: "./test/fixtures/workerd-entry.ts",
						miniflare: {
							durableObjects: {
								BOT_RUNTIME: { className: "BotRuntime", useSQLite: true },
								BURST_FORUM_COORDINATOR: { className: "ForumCoordinator", useSQLite: true },
							},
							serviceBindings: { BURST_FORUM_SERVICE: { name: kCurrentWorker, entrypoint: "TestForumService" } },
						},
					}),
				],
				test: {
					name: "cloudflare",
					exclude: [
						...configDefaults.exclude,
						"packages/shared/src/**/*.node.test.ts",
						"packages/cli/src/**/*.test.ts",
						"scripts/**/*.test.mjs",
						"workers/agent-runtime/src/runtime/**/*.test.ts",
						"workers/agent-runtime/src/localization/**/*.node.test.ts",
						"workers/agent-runtime/src/avatar/janitor.test.ts",
						"workers/forum-coordinator/src/**/*.test.ts",
						domTests,
					],
				},
			},
		],
	},
});
