export const supportedUiLocales = ["en", "es", "zh-Hans", "ja", "ru", "uk", "eo"] as const;
export type SupportedUiLocale = (typeof supportedUiLocales)[number];
