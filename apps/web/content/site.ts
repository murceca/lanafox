import { locales, slugs, type Locale, type Slug } from "@lanafox/contracts";
import csMessages from "../messages/cs.json";
import enMessages from "../messages/en.json";
import ukMessages from "../messages/uk.json";

export { locales, slugs, type Locale, type Slug };

export type Messages = typeof enMessages;

export const messages = {
  en: enMessages,
  uk: ukMessages,
  cs: csMessages,
} as const satisfies Record<Locale, Messages>;

export const localeSwitcherOrder: readonly {
  locale: Locale;
  shortLabel: string;
  fullLabel: string;
}[] = [
  { locale: "uk", shortLabel: "UK", fullLabel: "Українська (UK)" },
  { locale: "cs", shortLabel: "CS", fullLabel: "Čeština (CS)" },
  { locale: "en", shortLabel: "EN", fullLabel: "English (EN)" },
];

export const site = {
  name: "Lana Fox",
  email: "contact@lanafox.eu",
  social: [
    { label: "Facebook", url: "https://www.facebook.com/lanafox.ph" },
    { label: "Instagram", url: "https://www.instagram.com/lanafox.ph" },
    { label: "Threads", url: "https://www.threads.net/@lanafox.ph" },
  ],
} as const;

export function href(locale: Locale, slug: string = "") {
  return `/${locale}/${slug ? slug + "/" : ""}`;
}
