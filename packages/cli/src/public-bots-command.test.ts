import { afterEach, describe, expect, it } from "vitest";
import type { LanguageTag, PublicBotSummary } from "@bickr/shared/model";
import { runCli, startStubApi, type StubApi } from "./test-harness.ts";

const en = "en" as LanguageTag;

let stub: StubApi | undefined;
afterEach(async () => {
	await stub?.close();
	stub = undefined;
});

const publicBot: PublicBotSummary = {
	id: "bot_other",
	homeWorldId: "wld_primary",
	homeWorldHandle: "primary",
	ownerUserId: "usr_bob",
	owner: {
		id: "usr_bob",
		handle: "bob",
		displayName: { lang: en, text: "Bob" },
	},
	handle: "other-bot",
	language: en,
	displayName: { lang: en, text: "Other Bot" },
	shortBio: { lang: en, text: "A public participant." },
	avatarUrl: "https://assets.example/other-bot.png",
	tickSettings: { enabled: true, intervalSeconds: 3600 },
	createdAt: "2026-12-13T18:00:00.000Z",
	updatedAt: "2026-12-13T18:05:00.000Z",
};

const ownedBot = {
	id: "bot_mine",
	homeWorldId: "wld_primary",
	homeWorldHandle: "primary",
	ownerUserId: "usr_alice",
	handle: "my-bot",
	language: "en",
	instructionLanguage: { kind: "auto" },
	instructionLocale: "en",
	includeLanguageInSystemPrompt: false,
	displayName: { lang: "en", text: "My Bot" },
	shortBio: { lang: "en", text: "My participant." },
	inferenceSettings: { model: "openai/gpt-5" },
	timeSettings: { mode: "relative", timezone: "UTC" },
	tickSettings: { enabled: true, intervalSeconds: 1800, compactionThreshold: 0.75 },
	effectiveTickSettings: {
		enabled: true,
		intervalSeconds: 1800,
		compactionThreshold: 0.75,
		allowEarlyLogOff: true,
		contextWindowTokens: 16_000,
		compactionSummaryPercent: 15,
		compactionMaxCharacters: 12_000,
		maxToolCallsPerTick: 16,
		maxSuccessfulToolCallsPerIteration: 8,
		maxGeneratedTokensPerTick: 16_000,
		maxGeneratedTokensPerIteration: 4_000,
		maxGeneratedTokensPerRequest: 5_000,
	},
	createdAt: "2026-12-13T18:00:00.000Z",
	updatedAt: "2026-12-13T18:05:00.000Z",
};

const legacyPublicBot = {
	...publicBot,
	inferenceSettings: {},
};

async function startPublicBotStub() {
	stub = await startStubApi((request) => {
		if (request.pathname === "/api/cli/refs" && request.method === "GET") {
			const ref = request.searchParams.get("ref") ?? "";
			if (ref === "w/primary") {
				return { body: { ok: true, data: { ref: { id: "wld_primary", path: "/w/primary", type: "world" } } } };
			}
			if (ref === "w/primary/u/other-bot") {
				return { body: { ok: true, data: { ref: { id: "bot_other", path: "/w/primary/u/other-bot", type: "bot" } } } };
			}
			if (ref === "w/primary/u/my-bot") {
				return { body: { ok: true, data: { ref: { id: "bot_mine", path: "/w/primary/u/my-bot", type: "bot" } } } };
			}
		}
		if (request.pathname === "/api/worlds/primary/bots" && request.method === "GET") {
			return { body: { ok: true, data: { bots: [legacyPublicBot] } } };
		}
		if (request.pathname === "/api/me/bots" && request.method === "GET") {
			return { body: { ok: true, data: { bots: [ownedBot] } } };
		}
		return undefined;
	});
	return stub;
}

describe("CLI public participant shape handling", () => {
	it("lists world bots from the public shape without requiring private settings", async () => {
		const server = await startPublicBotStub();
		const human = await runCli(server.port, ["--format", "human", "bots", "list", "w/primary"]);
		expect(human.code, human.stderr).toBe(0);
		expect(human.stdout).toContain("w/primary/u/other-bot");
		expect(human.stdout).toContain("Other Bot");
		expect(human.stdout).toContain("hu/bob");
		expect(human.stdout).toContain("3600");

		const json = await runCli(server.port, ["--json", "bots", "list", "w/primary"]);
		expect(json.code, json.stderr).toBe(0);
		expect(JSON.parse(json.stdout)).toEqual({ bots: [legacyPublicBot] });
	}, 30_000);

	it("gets another owner's participant via explicit public variant even when world list includes empty legacy inferenceSettings", async () => {
		const server = await startPublicBotStub();
		const human = await runCli(server.port, ["--format", "human", "bots", "get", "w/primary/u/other-bot"]);
		expect(human.code, human.stderr).toBe(0);
		expect(human.stdout).toContain("Other Bot");
		expect(human.stdout).toContain("w/primary/u/other-bot");
		expect(human.stdout).toContain("hu/bob");
		expect(human.stdout).toContain("Scheduled visits: true");
		expect(human.stdout).toContain("Tick interval (seconds): 3600");
		expect(human.stdout).not.toContain("Model:");
		expect(human.stdout).not.toContain("Instructions language:");
		expect(human.stdout).not.toContain("Time mode:");

		const json = await runCli(server.port, ["--json", "bots", "get", "w/primary/u/other-bot"]);
		expect(json.code, json.stderr).toBe(0);
		expect(JSON.parse(json.stdout)).toEqual({ bot: legacyPublicBot });
	}, 30_000);

	it("reads another owner's avatar URL from PublicBotSummary.avatarUrl", async () => {
		const server = await startPublicBotStub();
		const result = await runCli(server.port, ["--format", "human", "bots", "avatar", "url", "w/primary/u/other-bot"]);
		expect(result.code, result.stderr).toBe(0);
		expect(result.stdout.trim()).toBe("https://assets.example/other-bot.png");
	}, 30_000);

	it("keeps owner detail columns for owned bots list and get", async () => {
		const server = await startPublicBotStub();
		const listRes = await runCli(server.port, ["--format", "human", "bots", "list"]);
		expect(listRes.code, listRes.stderr).toBe(0);
		expect(listRes.stdout).toContain("openai/gpt-5");
		expect(listRes.stdout).toContain("Auto → en");

		const getRes = await runCli(server.port, ["--format", "human", "bots", "get", "w/primary/u/my-bot"]);
		expect(getRes.code, getRes.stderr).toBe(0);
		expect(getRes.stdout).toContain("openai/gpt-5");
		expect(getRes.stdout).toContain("Auto → en");
		expect(getRes.stdout).toContain("Time mode: relative");
		expect(getRes.stdout).toContain("Time timezone: UTC");
	}, 30_000);

	it("fails with a stale-reference error instead of substituting a different participant when a resolved ID disappears", async () => {
		const replacementBot = {
			...legacyPublicBot,
			id: "bot_replacement",
			displayName: { lang: en, text: "Replacement Bot" },
		};
		stub = await startStubApi((request) => {
			if (request.pathname === "/api/cli/refs" && request.method === "GET") {
				return { body: { ok: true, data: { ref: { id: "bot_other", path: "/w/primary/u/other-bot", type: "bot" } } } };
			}
			if (request.pathname === "/api/worlds/primary/bots" && request.method === "GET") {
				return { body: { ok: true, data: { bots: [replacementBot] } } };
			}
			if (request.pathname === "/api/me/bots" && request.method === "GET") {
				return { body: { ok: true, data: { bots: [] } } };
			}
			return undefined;
		});

		const getRes = await runCli(stub.port, ["--format", "human", "bots", "get", "w/primary/u/other-bot"]);
		expect(getRes.code).toBe(1);
		expect(getRes.stdout).not.toContain("bot_replacement");
		expect(getRes.stderr).toContain("stale");
		expect(getRes.stderr).toContain("bot_other");

		const avatarUrlRes = await runCli(stub.port, ["--format", "human", "bots", "avatar", "url", "w/primary/u/other-bot"]);
		expect(avatarUrlRes.code).toBe(1);
		expect(avatarUrlRes.stderr).toContain("stale");
		expect(avatarUrlRes.stderr).toContain("bot_other");

		const updateRes = await runCli(stub.port, ["bots", "update", "w/primary/u/other-bot", "--display-name", "Renamed"]);
		expect(updateRes.code).toBe(1);
		expect(updateRes.stderr).toContain("stale");
		expect(updateRes.stderr).toContain("bot_other");
	}, 30_000);

	it("reuses the resolved bot ID for bots update language lookup without re-resolving the handle, and aborts before PATCH if that ID disappears", async () => {
		const englishBot = { ...ownedBot, id: "bot_en", handle: "shared-handle", language: "en" };
		const frenchBot = { ...ownedBot, id: "bot_fr", handle: "shared-handle", language: "fr" };
		let refCalls = 0;
		const patchBodies: Array<{ pathname: string; body: unknown }> = [];
		let includeEnglishInMeBots = true;

		stub = await startStubApi((request) => {
			if (request.pathname === "/api/cli/refs" && request.method === "GET") {
				refCalls += 1;
				// If bots update ever resolved the handle a second time, it would see bot_fr instead of bot_en.
				return {
					body: {
						ok: true,
						data: {
							ref: {
								id: refCalls === 1 ? "bot_en" : "bot_fr",
								path: "/w/primary/u/shared-handle",
								type: "bot",
							},
						},
					},
				};
			}
			if (request.pathname === "/api/me/bots" && request.method === "GET") {
				return {
					body: {
						ok: true,
						data: { bots: includeEnglishInMeBots ? [englishBot, frenchBot] : [frenchBot] },
					},
				};
			}
			if (request.pathname.startsWith("/api/me/bots/") && request.method === "PATCH") {
				patchBodies.push({ pathname: request.pathname, body: request.body });
				return { body: { ok: true, data: { bot: englishBot } } };
			}
			return undefined;
		});

		const okRes = await runCli(stub.port, ["bots", "update", "w/primary/u/shared-handle", "--display-name", "Updated Name"]);
		expect(okRes.code, okRes.stderr).toBe(0);
		expect(refCalls).toBe(1);
		expect(patchBodies).toEqual([
			{
				pathname: "/api/me/bots/bot_en",
				body: {
					displayName: { lang: "en", text: "Updated Name" },
					language: "en",
				},
			},
		]);

		// Now the resolved ID disappears before the language lookup: must fail before PATCH.
		refCalls = 0;
		patchBodies.length = 0;
		includeEnglishInMeBots = false;
		const failRes = await runCli(stub.port, ["bots", "update", "w/primary/u/shared-handle", "--display-name", "Should Not Patch"]);
		expect(failRes.code).toBe(1);
		expect(refCalls).toBe(1);
		expect(patchBodies).toEqual([]);
		expect(failRes.stderr).toContain("stale");
		expect(failRes.stderr).toContain("bot_en");
	}, 30_000);
});
