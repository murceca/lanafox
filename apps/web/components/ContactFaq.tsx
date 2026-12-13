import { Fragment } from "react";
import faqContent from "../content/faq.json";
import { site, type Locale } from "../content/site";
import styles from "./ContactFaq.module.css";

interface FaqItem {
  id: string;
  question: string;
  answer: string;
}

interface FaqLocaleContent {
  heading: string;
  items: FaqItem[];
}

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

export function ContactFaq({ locale }: { locale: Locale }) {
  const content = faqContent[locale] as FaqLocaleContent;

  return (
    <section
      id="faq"
      className={styles.section}
      aria-labelledby="contact-faq-heading"
    >
      <div className={styles.container}>
        <h2 id="contact-faq-heading" className={styles.heading}>
          {content.heading}
        </h2>

        <div className={styles.list}>
          {content.items.map((item) => (
            <details key={item.id} className={styles.item}>
              <summary className={styles.question}>{item.question}</summary>
              <div className={styles.answer}>
                <p className={styles.answerText}>
                  {renderAnswerWithEmail(item.answer)}
                </p>
              </div>
            </details>
          ))}
        </div>
      </div>
    </section>
  );
}
