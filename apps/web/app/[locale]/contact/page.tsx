import type { Metadata } from "next";
import { setRequestLocale } from "next-intl/server";
import { ContactFaq } from "../../../components/ContactFaq";
import { ContactForm } from "../../../components/ContactForm";
import { assertLocale } from "../../../lib/route-locale";
import { metadataFor } from "../../../lib/seo";

export async function generateMetadata({
  params,
}: {
  params: Promise<{ locale: string }>;
}): Promise<Metadata> {
  const { locale } = await params;
  return metadataFor(assertLocale(locale), "contact");
}

export default async function ContactPage({
  params,
}: {
  params: Promise<{ locale: string }>;
}) {
  const { locale: rawLocale } = await params;
  const locale = assertLocale(rawLocale);
  setRequestLocale(locale);
  return (
    <>
      <ContactForm locale={locale} />
      <ContactFaq locale={locale} />
    </>
  );
}
