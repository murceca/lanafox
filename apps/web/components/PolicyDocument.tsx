import { getTranslations } from "next-intl/server";
import policies from "../content/policies.json";
import type { Locale } from "../content/site";
import styles from "./PolicyDocument.module.css";

type PolicyKind = "privacy-policy" | "terms-and-conditions";
type PolicySection = [string, string[]];

export async function PolicyDocument({
  locale,
  kind,
}: {
  locale: Locale;
  kind: PolicyKind;
}) {
  const t = await getTranslations({ locale, namespace: "Site" });
  const title = kind === "privacy-policy" ? t("privacy") : t("terms");
  const sections = policies[locale][kind] as unknown as PolicySection[];

  return (
    <article className={styles.wrapper}>
      <h1 className={styles.heading}>{title}</h1>

      {sections.map(([sectionTitle, paragraphs]) => (
        <section key={sectionTitle} className={styles.section}>
          <h2 className={styles.sectionTitle}>{sectionTitle}</h2>
          {paragraphs.map((p, idx) => (
            <p key={idx} className={styles.paragraph}>
              {p}
            </p>
          ))}
        </section>
      ))}
    </article>
  );
}
