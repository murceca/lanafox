export const locales = ["en", "uk", "cs"] as const;
export type Locale = (typeof locales)[number];

export const slugs = [
  "",
  "portfolio",
  "contact",
  "privacy-policy",
  "terms-and-conditions",
] as const;
export type Slug = (typeof slugs)[number];

export const MAX_BODY_BYTES = 24576;

export const CHAT_MAX_BODY_BYTES = 16384;
export const CHAT_MAX_MESSAGE_LENGTH = 1000;
export const CHAT_MAX_TURNS = 20;
