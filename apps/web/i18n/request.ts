import { getRequestConfig } from "next-intl/server";
import { locales, messages, type Locale } from "../content/site";

export default getRequestConfig(async ({ requestLocale }) => {
  const requested = await requestLocale;
  const locale: Locale =
    requested && (locales as readonly string[]).includes(requested)
      ? (requested as Locale)
      : "en";

  return {
    locale,
    messages: messages[locale],
  };
});
