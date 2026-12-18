import type { ReactNode } from "react";
import { NextIntlClientProvider } from "next-intl";
import { getTranslations, setRequestLocale } from "next-intl/server";
import { ChatWidget } from "../../components/ChatWidget";
import { HtmlLangSync } from "../../components/HtmlLangSync";
import { SiteFooter, SiteHeader } from "../../components/SiteChrome";
import { getClientMessages } from "../../content/messages";
import { locales } from "../../content/site";
import { assertLocale } from "../../lib/route-locale";

export const dynamicParams = false;

export function generateStaticParams() {
  return locales.map((locale) => ({ locale }));
}

export default async function LocalizedLayout({
  children,
  params,
}: {
  children: ReactNode;
  params: Promise<{ locale: string }>;
}) {
  const { locale: rawLocale } = await params;
  const locale = assertLocale(rawLocale);
  setRequestLocale(locale);
  const t = await getTranslations({ locale, namespace: "Site" });

  return (
    <NextIntlClientProvider locale={locale} messages={getClientMessages(locale)}>
      <HtmlLangSync locale={locale} />
      <a className="skipLink" href="#main-content">
        {t("skip")}
      </a>
      <SiteHeader locale={locale} />
      <main id="main-content" tabIndex={-1}>
        {children}
      </main>
      <SiteFooter locale={locale} />
      <ChatWidget />
    </NextIntlClientProvider>
  );
}
