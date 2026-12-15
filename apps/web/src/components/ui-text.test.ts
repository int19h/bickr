import { describe, expect, it } from "vitest";
import enUiText from "./locales/en";
import esUiText from "./locales/es";
import { loadUiTextLocale, uiTextForLocale } from "./ui-text";

describe("lazy UI text", () => {
	it("renders English until the active locale has loaded", () => {
		expect(uiTextForLocale("es", { locale: "en", text: enUiText })).toBe(enUiText);
		expect(uiTextForLocale("es", { locale: "es", text: esUiText })).toBe(esUiText);
	});

	it("returns to English instead of showing a stale locale during a swap", () => {
		expect(uiTextForLocale("ja", { locale: "es", text: esUiText })).toBe(enUiText);
	});

	it.each([
		["en", "All worlds", "Loading participant"],
		["es", "Todos los mundos", "Cargando participante"],
		["zh-Hans", "全部世界", "正在加载参与者"],
		["ja", "すべてのワールド", "参加者を読み込み中"],
		["ru", "Все миры", "Загрузка участника"],
		["uk", "Усі світи", "Завантаження учасника"],
		["eo", "Ĉiuj mondoj", "Ŝargante partoprenanton"],
	] as const)("loads the %s locale from its module", async (locale, allWorlds, participantLoadingTitle) => {
		const text = await loadUiTextLocale(locale);
		expect(text.nav.allWorlds).toBe(allWorlds);
		expect(text.ownerState.participantLoadingTitle).toBe(participantLoadingTitle);
		for (const value of Object.values(text.ownerState)) {
			expect(value.trim().length).toBeGreaterThan(0);
		}
	});
});
