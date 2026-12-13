import type { Locale } from "@lanafox/contracts/constants";
import csMessages from "../messages/cs.json";
import enMessages from "../messages/en.json";
import ukMessages from "../messages/uk.json";

export type Messages = typeof enMessages;

export const messages = {
  en: enMessages,
  uk: ukMessages,
  cs: csMessages,
} as const satisfies Record<Locale, Messages>;

export function getClientMessages(locale: Locale) {
  const full = messages[locale];
  return {
    Site: full.Site,
    Carousel: full.Carousel,
    Portfolio: full.Portfolio,
    Contact: full.Contact,
    Chat: full.Chat,
  };
}
