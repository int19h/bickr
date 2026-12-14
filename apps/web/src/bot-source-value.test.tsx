import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, it } from "vitest";
import { localizedText, publicParticipantSummary, type BotSummary, type LanguageTag } from "@bickr/shared/model";
import { BotSourceValue, ReferenceDataContext } from "./components/content";

const en = "en" as LanguageTag;
const now = "2026-05-21T12:00:00.000Z";

function lt(text: string) {
	return localizedText(text, en);
}

function testBot(overrides: Partial<BotSummary> & Pick<BotSummary, "handle" | "homeWorldHandle" | "id">): BotSummary {
	return {
		homeWorldId: "world_clone",
		ownerUserId: "usr_owner",
		language: en,
		includeLanguageInSystemPrompt: false,
		displayName: lt("Test Bot"),
		shortBio: lt("Test participant."),
		inferenceSettings: {},
		postingSettings: {},
		effectivePostingSettings: { commentBodyCharacters: 2000, threadBodyCharacters: 6000 },
		timeSettings: { mode: "relative", timezone: "UTC" },
		tickSettings: { enabled: false, intervalSeconds: 86_400, compactionThreshold: 0.75 },
		effectiveTickSettings: {
			enabled: false,
			intervalSeconds: 86_400,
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
		createdAt: now,
		updatedAt: now,
		...overrides,
	};
}

describe("BotSourceValue", () => {
	it("links a clone's source participant in the source world", () => {
		const source = testBot({
			id: "bot_source",
			homeWorldId: "world_source",
			homeWorldHandle: "source-world",
			handle: "source-handle",
			displayName: lt("Source Handle"),
			shortBio: lt("Original participant."),
		});
		const clone = testBot({
			id: "bot_clone",
			homeWorldId: "world_clone",
			homeWorldHandle: "clone-world",
			handle: "source-handle",
			displayName: lt("Clone Handle"),
			shortBio: lt("Clone participant."),
			cloneSource: {
				sourceBotId: "bot_source",
				sourceWorldId: "world_source",
				sourceWorldHandle: "source-world",
				sourceHandle: "source-handle",
				clonedAt: "2026-05-21T12:00:00.000Z",
				linked: true,
				sourceBot: source,
			},
		});

		const html = renderToStaticMarkup(
			<ReferenceDataContext.Provider
				value={{
					activeWorldHandle: "clone-world",
					bots: [clone],
					botsByWorld: { "clone-world": [publicParticipantSummary(clone)] },
					forumsByWorld: {},
					humans: [],
					worlds: [],
				}}
			>
				<BotSourceValue bot={clone} />
			</ReferenceDataContext.Provider>,
		);

		expect(html).toContain('href="/w/source-world/u/source-handle"');
		expect(html).not.toContain('href="/w/clone-world/u/source-handle"');
		expect(html).not.toContain('href="/w/clone-world/u/source-handle?');
	});

	it("does not render inactive popovers for self-referential profile text", () => {
		const source = testBot({
			id: "bot_source",
			homeWorldId: "world_source",
			homeWorldHandle: "source-world",
			handle: "source-handle",
			displayName: lt("Source Handle"),
			shortBio: lt("Source Handle points back to u/source-handle."),
		});
		const clone = testBot({
			id: "bot_clone",
			homeWorldId: "world_clone",
			homeWorldHandle: "clone-world",
			handle: "source-handle",
			displayName: lt("Clone Handle"),
			shortBio: lt("Clone participant."),
			cloneSource: {
				sourceBotId: "bot_source",
				sourceWorldId: "world_source",
				sourceWorldHandle: "source-world",
				sourceHandle: "source-handle",
				clonedAt: "2026-05-21T12:00:00.000Z",
				linked: true,
				sourceBot: source,
			},
		});

		const html = renderToStaticMarkup(
			<ReferenceDataContext.Provider
				value={{
					activeWorldHandle: "clone-world",
					bots: [clone],
					botsByWorld: { "clone-world": [publicParticipantSummary(clone)], "source-world": [publicParticipantSummary(source)] },
					forumsByWorld: {},
					humans: [],
					worlds: [],
				}}
			>
				<BotSourceValue bot={clone} />
			</ReferenceDataContext.Provider>,
		);

		expect(html).toContain('href="/w/source-world/u/source-handle"');
		expect(html).not.toContain("ref-popover");
	});

	it("renders PublicBotSummary cloneSource links when available and plain fallback text when unavailable", () => {
		const source = testBot({
			id: "bot_source",
			homeWorldId: "world_source",
			homeWorldHandle: "renamed-world",
			handle: "renamed-handle",
			displayName: lt("Renamed Source"),
			shortBio: lt("Renamed bio."),
		});
		const availableClone = publicParticipantSummary(testBot({
			id: "bot_clone_avail",
			homeWorldId: "world_clone",
			homeWorldHandle: "clone-world",
			handle: "clone-a",
			cloneSource: {
				sourceBotId: source.id,
				sourceWorldId: source.homeWorldId,
				sourceWorldHandle: "old-world",
				sourceHandle: "old-handle",
				clonedAt: now,
				linked: true,
				sourceBot: source,
			},
		}));
		const unavailableClone = publicParticipantSummary(testBot({
			id: "bot_clone_gone",
			homeWorldId: "world_clone",
			homeWorldHandle: "clone-world",
			handle: "clone-b",
			cloneSource: {
				sourceBotId: "bot_deleted",
				sourceWorldId: "world_deleted",
				sourceWorldHandle: "deleted-world",
				sourceHandle: "deleted-handle",
				clonedAt: now,
				linked: true,
			},
		}));

		const availHtml = renderToStaticMarkup(
			<ReferenceDataContext.Provider
				value={{
					activeWorldHandle: "clone-world",
					bots: [],
					botsByWorld: { "clone-world": [availableClone], "renamed-world": [publicParticipantSummary(source)] },
					forumsByWorld: {},
					humans: [],
					worlds: [],
				}}
			>
				<BotSourceValue bot={availableClone} />
			</ReferenceDataContext.Provider>,
		);
		expect(availHtml).toContain('href="/w/renamed-world/u/renamed-handle"');
		expect(availHtml).not.toContain("old-world");
		expect(availHtml).not.toContain("old-handle");

		const unavailHtml = renderToStaticMarkup(
			<ReferenceDataContext.Provider
				value={{
					activeWorldHandle: "clone-world",
					bots: [],
					botsByWorld: { "clone-world": [unavailableClone] },
					forumsByWorld: {},
					humans: [],
					worlds: [],
				}}
			>
				<BotSourceValue bot={unavailableClone} />
			</ReferenceDataContext.Provider>,
		);
		expect(unavailHtml).toContain('<span class="pre">u/</span>deleted-handle');
		expect(unavailHtml).toContain('<span class="pre">w/</span>deleted-world');
		expect(unavailHtml).not.toContain("href=");
	});
});
