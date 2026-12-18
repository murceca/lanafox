import type { Metadata } from "next";
import { NextIntlClientProvider } from "next-intl";
import { setRequestLocale } from "next-intl/server";
import { NotFoundView } from "../components/NotFoundView";
import { SiteFooter, SiteHeader } from "../components/SiteChrome";
import { getClientMessages, messages } from "../content/messages";

export const metadata: Metadata = {
  title: "404 — Page not found | Lana Fox",
  robots: { index: false, follow: false },
};

export default function NotFound() {
  setRequestLocale("en");
  return (
    <NextIntlClientProvider locale="en" messages={getClientMessages("en")}>
      <a className="skipLink" href="#main-content">
        {messages.en.Site.skip}
      </a>
      <SiteHeader locale="en" />
      <main id="main-content" tabIndex={-1}>
        <NotFoundView />
      </main>
      <SiteFooter locale="en" />
    </NextIntlClientProvider>
  );
}
