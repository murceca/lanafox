import {
  locales,
  slugs,
  type Locale,
  type Slug,
} from "@lanafox/contracts/constants";

export { locales, slugs, type Locale, type Slug };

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
