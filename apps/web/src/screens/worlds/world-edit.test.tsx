import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, it } from "vitest";
import {
	includePublicWorldPrompts,
	localizedText,
	publicWorldListSummary,
	type LanguageTag,
	type WorldSummary,
} from "@bickr/shared/model";
import type { WorldView } from "../../components/content";
import { WorldEditPage, worldRecurringPromptIsValid } from "./world-edit";

const en = "en" as LanguageTag;
const now = "2026-07-30T12:00:00.000Z";

function ownerWorld(overrides: Partial<WorldSummary> = {}): WorldSummary {
	return {
		id: "wld_recurring",
		handle: "recurring",
		language: en,
		name: localizedText("Recurring World", en),
		description: localizedText("Shared loop narration.", en),
		prompt: localizedText("A careful setting.", en),
		recurringPromptEnabled: true,
		recurringPrompt: localizedText("I remember this world's shared focus.", en),
		initialBotNotification: localizedText("Welcome.", en),
		createdByUserId: "usr_owner",
		createdAt: now,
		updatedAt: now,
		...overrides,
	};
}

function publicWorldView(overrides: Partial<WorldSummary> = {}): WorldView {
	return {
		...publicWorldListSummary(ownerWorld(overrides), { forumCount: 1, botCount: 1 }),
		bannerIdx: 0,
		isMine: true,
		myBotCount: 1,
	};
}

function render(overrides: Partial<WorldSummary> = {}, readonly = false): string {
	const fullWorld = ownerWorld(overrides);
	const view = publicWorldView(overrides);
	return renderToStaticMarkup(
		<WorldEditPage
			busy={false}
			onBack={() => undefined}
			onSave={async () => true}
			onWorldUpdated={() => undefined}
			ownedWorld={readonly ? null : fullWorld}
			readonly={readonly}
			world={view}
		/>,
	);
}

describe("WorldEditPage recurring prompt", () => {
	it("shows the enabled world text and explains world-first single-message behavior", () => {
		const markup = render();

		expect(markup).toContain("I remember this world&#x27;s shared focus.");
		expect(markup).toContain("world text comes first in the same message");
		expect(markup).toMatch(/class="textarea recurring-prompt-editor"(?! disabled)/);
	});

	it("disables the textarea when the world contribution is off or read-only", () => {
		expect(render({
			recurringPromptEnabled: false,
			recurringPrompt: localizedText("Saved for later.", en),
		})).toMatch(/class="textarea recurring-prompt-editor" disabled=""/);
		const readonlyMarkup = render({}, true);
		if (includePublicWorldPrompts) {
			expect(readonlyMarkup).toMatch(/class="textarea recurring-prompt-editor" disabled=""/);
		} else {
			expect(readonlyMarkup).not.toContain("recurring-prompt-editor");
			expect(readonlyMarkup).not.toContain("A careful setting.");
		}
	});

	it("handles absent prompt fields cleanly in read-only mode", () => {
		const viewWithoutPrompts = {
			id: "wld_no_prompts",
			handle: "no-prompts",
			language: en,
			name: localizedText("Public World", en),
			description: localizedText("No prompt fields supplied.", en),
			initialBotNotification: localizedText("Welcome.", en),
			createdByUserId: "usr_owner",
			updatedAt: now,
			forumCount: 1,
			botCount: 1,
			bannerIdx: 0,
			isMine: false,
			myBotCount: 0,
		} as unknown as WorldView;
		const markup = renderToStaticMarkup(
			<WorldEditPage
				busy={false}
				onBack={() => undefined}
				onSave={async () => true}
				onWorldUpdated={() => undefined}
				ownedWorld={null}
				readonly={true}
				world={viewWithoutPrompts}
			/>,
		);
		expect(markup).toContain("Public World");
		expect(markup).toContain("Initial participant notification");
		expect(markup).not.toContain("prompt-editor");
		expect(markup).not.toContain("recurring-prompt-editor");
	});

	it("requires nonblank enabled text while allowing disabled drafts", () => {
		expect(worldRecurringPromptIsValid(true, "   ")).toBe(false);
		expect(worldRecurringPromptIsValid(false, "   ")).toBe(true);
		expect(worldRecurringPromptIsValid(true, "I remember the shared focus.")).toBe(true);
	});
});

describe("WorldEditPage inference configuration", () => {
	it("shows the world's fixed-configuration action and keeps prompts and policy on this screen", () => {
		const markup = render();

		expect(markup).toContain("Inference configuration");
		expect(markup).toContain("Provider, model, loop, compaction, and image inference for this world live in its reusable configuration");
		expect(markup).toContain("Open inference configuration for w/recurring");
		expect(markup).toMatch(/<button[^>]*disabled=""[^>]*>Open inference configuration for w\/recurring<\/button>/);
		expect(markup).not.toContain("inference-link-card");
		expect(markup).not.toContain("Effective model");
		// Prompts and non-inference world policy stay here.
		expect(markup).toContain("A careful setting.");
		expect(markup).toContain("Initial participant notification");
		expect(markup).toContain("Thread comment limit");
		// Reusable image inference is gone from the world editor.
		expect(markup).not.toContain("Image size");
		expect(markup).not.toContain("Aspect ratio");
		expect(markup).not.toContain("Provider routing");
	});

	it("hides the owner-only configuration action in the read-only view", () => {
		const markup = render({}, true);
		expect(markup).not.toContain("Inference configuration");
		expect(markup).not.toContain("Open inference configuration for w/recurring");
		expect(markup).not.toContain("inference-link-card");
	});

	it("disables owner avatar mutation controls and explains status until ownedWorld loads", () => {
		const loadingMarkup = renderToStaticMarkup(
			<WorldEditPage
				busy={false}
				onBack={() => undefined}
				onSave={async () => true}
				onWorldUpdated={() => undefined}
				ownedWorld={null}
				ownedWorldStatus="loading"
				readonly={false}
				world={publicWorldView({ avatarUrl: "https://assets.example/world.png" })}
			/>,
		);
		expect(loadingMarkup).toContain("Edit world");
		expect(loadingMarkup).toMatch(/disabled=""[^>]*title="Crop avatar"/);
		expect(loadingMarkup).toMatch(/disabled=""[^>]*title="Upload avatar"/);
		expect(loadingMarkup).toMatch(/disabled=""[^>]*title="Generate avatar"/);
		expect(loadingMarkup).toMatch(/disabled=""[^>]*title="Delete avatar"/);
		expect(loadingMarkup).toContain("Loading world avatar controls...");

		const failedMarkup = renderToStaticMarkup(
			<WorldEditPage
				busy={false}
				onBack={() => undefined}
				onSave={async () => true}
				onWorldUpdated={() => undefined}
				ownedWorld={null}
				ownedWorldStatus="failed"
				readonly={false}
				world={publicWorldView({ avatarUrl: "https://assets.example/world.png" })}
			/>,
		);
		expect(failedMarkup).toContain("Avatar controls are unavailable because owner world settings could not be loaded.");

		const unauthorizedMarkup = renderToStaticMarkup(
			<WorldEditPage
				busy={false}
				onBack={() => undefined}
				onSave={async () => true}
				onWorldUpdated={() => undefined}
				ownedWorld={null}
				ownedWorldStatus="unauthorized"
				readonly={false}
				world={publicWorldView({ avatarUrl: "https://assets.example/world.png" })}
			/>,
		);
		expect(unauthorizedMarkup).toContain("Avatar controls are unavailable because your session no longer has owner access.");
	});
});
