import type { Metadata } from "next";
import { setRequestLocale } from "next-intl/server";
import { PolicyDocument } from "../../../components/PolicyDocument";
import { assertLocale } from "../../../lib/route-locale";
import { metadataFor } from "../../../lib/seo";

export async function generateMetadata({
  params,
}: {
  params: Promise<{ locale: string }>;
}): Promise<Metadata> {
  const { locale } = await params;
  return metadataFor(assertLocale(locale), "privacy-policy");
}

export default async function PrivacyPolicyPage({
  params,
}: {
  params: Promise<{ locale: string }>;
}) {
  const { locale: rawLocale } = await params;
  const locale = assertLocale(rawLocale);
  setRequestLocale(locale);
  return <PolicyDocument locale={locale} kind="privacy-policy" />;
}
