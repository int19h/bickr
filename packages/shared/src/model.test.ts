import { describe, expect, it } from "vitest";

import {
	avatarImageGenerationSettingsWithDefaults,
	defaultAvatarImageGenerationSettings,
	defaultWorldAvatarImageGenerationSettings,
	isOpenRouterGrokImageAspectRatio,
	isOpenRouterImageAspectRatio,
	openRouterGrokImageAspectRatios,
	openRouterImageAspectRatios,
	openRouterImageSizes,
	openRouterSuggestedImageAspectRatios,
	openRouterSuggestedImageSizes,
	supportsOpenRouterExtendedImageConfig,
	supportsOpenRouterGrokImageAspectRatios,
	worldAvatarImageGenerationSettingsWithDefaults,
} from "./model";

describe("OpenRouter image aspect ratios", () => {
	it("recognizes Grok-specific aspect ratios as supported choices", () => {
		expect(openRouterGrokImageAspectRatios).toEqual(["2:1", "1:2", "19.5:9", "9:19.5", "20:9", "9:20", "auto"]);
		for (const ratio of openRouterGrokImageAspectRatios) {
			expect(isOpenRouterImageAspectRatio(ratio)).toBe(true);
			expect(isOpenRouterGrokImageAspectRatio(ratio)).toBe(true);
		}
	});

	it("limits Grok-specific aspect ratios to Grok Imagine image model IDs", () => {
		expect(supportsOpenRouterGrokImageAspectRatios("x-ai/grok-imagine-image-2.0")).toBe(true);
		expect(supportsOpenRouterGrokImageAspectRatios("x-ai/grok-imagine-image-2.0:free")).toBe(true);
		expect(supportsOpenRouterGrokImageAspectRatios("google/gemini-3.1-flash-image-preview")).toBe(false);
		expect(supportsOpenRouterGrokImageAspectRatios("x-ai/grok-4.3")).toBe(false);
	});

	it("defaults image generation to the released Nano Banana 2 model", () => {
		expect(defaultAvatarImageGenerationSettings.model).toBe("google/gemini-3.1-flash-image");
		expect(avatarImageGenerationSettingsWithDefaults(undefined).model).toBe("google/gemini-3.1-flash-image");
		expect(supportsOpenRouterExtendedImageConfig("google/gemini-3.1-flash-image")).toBe(true);
		expect(supportsOpenRouterExtendedImageConfig("google/gemini-3.1-flash-image-preview")).toBe(true);
	});

	it("provides model-specific image config suggestions without making them hard validation choices", () => {
		expect(openRouterSuggestedImageAspectRatios("google/gemini-3.1-flash-image")).toEqual(["1:1","1:4","1:8","2:3","3:2","3:4","4:1","4:3","4:5","5:4","8:1","9:16","16:9","21:9"]);
		expect(openRouterSuggestedImageSizes("google/gemini-3.1-flash-image")).toEqual(["512","1K","2K","4K"]);
		expect(openRouterSuggestedImageAspectRatios("google/gemini-3.1-flash-image-preview")).toEqual(["1:1","1:4","1:8","2:3","3:2","3:4","4:1","4:3","4:5","5:4","8:1","9:16","16:9","21:9"]);
		expect(openRouterSuggestedImageSizes("google/gemini-3.1-flash-image-preview")).toEqual(["512","1K","2K","4K","0.5K"]);
		expect(openRouterSuggestedImageAspectRatios("microsoft/mai-image-2.6")).toEqual(["1:1","4:3","3:4","16:9","9:16","3:2","2:3","auto"]);
		expect(openRouterSuggestedImageSizes("microsoft/mai-image-2.6")).toEqual(["1K","2K","4K","1024x1024"]);
		expect(openRouterSuggestedImageAspectRatios("meta/muse-image-2")).toEqual(["1:1","1:2","1:3","1:4","2:1","2:3","3:1","2.35:1","3:2","3:4","4:1","4:3","4:5","5:2","5:4","5:7","7:5","9:16","16:9","9:19.5","19.5:9","9:20","20:9","9:21","21:9"]);
		expect(openRouterSuggestedImageSizes("meta/muse-image-2")).toEqual(["512","768","1K","1.5K","2K","2.5K","3.5K","4K","1024x1024"]);
		expect(openRouterSuggestedImageAspectRatios("x-ai/grok-imagine-image-2.0")).toContain("auto");
		expect(openRouterSuggestedImageAspectRatios("x-ai/grok-imagine-image-2.0")).not.toContain("4:5");
		expect(openRouterSuggestedImageAspectRatios("x-ai/grok-imagine-image-2.0")).toContain("21:9");
		expect(openRouterSuggestedImageSizes("x-ai/grok-imagine-image-2.0")).toEqual(["1K","2K","1024x1024"]);
		expect(openRouterSuggestedImageAspectRatios("recraft/recraft-v4.1")).not.toContain("21:9");
		expect(openRouterSuggestedImageSizes("sourceful/riverflow-v2-fast")).toEqual(["1K","2K","4K","1024x1024"]);
		expect(openRouterSuggestedImageSizes("sourceful/riverflow-v2-pro")).toEqual(["1K","2K","4K"]);
		expect(openRouterSuggestedImageAspectRatios("openai/gpt-image-2")).toEqual(["1:1","3:2","2:3","4:3","3:4","16:9","9:16","21:9","auto","4:5","5:4","2:1","1:2","3:1","1:3"]);
		expect(openRouterSuggestedImageSizes("openai/gpt-image-2")).toEqual(["1024x1024","1024x1536","1536x1024","2560x1440","3840x2160"]);
		expect(openRouterSuggestedImageAspectRatios("recraft/recraft-v2")).not.toContain("21:9");
		expect(openRouterSuggestedImageSizes("recraft/recraft-v2")).toEqual([]);
		expect(openRouterSuggestedImageAspectRatios("microsoft/mai-image-2.5")).toEqual(openRouterImageAspectRatios);
		expect(openRouterSuggestedImageSizes("microsoft/mai-image-2.5")).toEqual(openRouterImageSizes);
	});

	it("uses a widescreen default aspect ratio for world avatars only", () => {
		expect(defaultWorldAvatarImageGenerationSettings.aspectRatio).toBe("21:9");
		expect(worldAvatarImageGenerationSettingsWithDefaults(undefined).aspectRatio).toBe("21:9");
		expect(worldAvatarImageGenerationSettingsWithDefaults({ aspectRatio: "4:3" }).aspectRatio).toBe("4:3");
		expect(avatarImageGenerationSettingsWithDefaults({ aspectRatio: "12:78", imageSize: "custom-size" })).toMatchObject({
			aspectRatio: "12:78",
			imageSize: "custom-size",
		});
		expect(avatarImageGenerationSettingsWithDefaults(undefined).aspectRatio).toBe("1:1");
	});

	it("does not inject default size and ratio for a different selected image model", () => {
		expect(avatarImageGenerationSettingsWithDefaults({ model: "openai/gpt-image-2" })).toEqual({
			model: "openai/gpt-image-2",
		});
		expect(avatarImageGenerationSettingsWithDefaults({
			model: "openai/gpt-image-2",
			aspectRatio: "16:9",
		})).toEqual({
			model: "openai/gpt-image-2",
			aspectRatio: "16:9",
		});
	});
});
