import { Fragment } from "react";
import { getTranslations } from "next-intl/server";
import { site, type Locale } from "../content/site";
import styles from "./ContactFaq.module.css";

const FAQ_IDS = [
  "services",
  "location",
  "booking",
  "responseTime",
  "leadTime",
  "pricingDeposit",
  "reschedulingCancellation",
  "deliveryRaw",
  "posingPrep",
  "languages",
  "licensing",
] as const;

function renderAnswerWithEmail(answer: string) {
  const parts = answer.split(site.email);
  if (parts.length === 1) {
    return answer;
  }

  return parts.map((part, index) => (
    <Fragment key={index}>
      {part}
      {index < parts.length - 1 && (
        <a href={`mailto:${site.email}`}>{site.email}</a>
      )}
    </Fragment>
  ));
}

export async function ContactFaq({ locale }: { locale: Locale }) {
  const t = await getTranslations({ locale, namespace: "Faq" });

  return (
    <section
      id="faq"
      className={styles.section}
      aria-labelledby="contact-faq-heading"
    >
      <div className={styles.container}>
        <h2 id="contact-faq-heading" className={styles.heading}>
          {t("heading")}
        </h2>

        <div className={styles.list}>
          {FAQ_IDS.map((id) => (
            <details key={id} className={styles.item}>
              <summary className={styles.question}>
                {t(`items.${id}.question`)}
              </summary>
              <div className={styles.answer}>
                <p className={styles.answerText}>
                  {renderAnswerWithEmail(t(`items.${id}.answer`))}
                </p>
              </div>
            </details>
          ))}
        </div>
      </div>
    </section>
  );
}
