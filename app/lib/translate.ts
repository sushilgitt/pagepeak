/** What can be translated; shared by the server and the Translations page. */
export const TRANSLATE_TYPES = ["product", "collection", "page", "article", "alt"] as const;
export type TranslateType = (typeof TRANSLATE_TYPES)[number];
