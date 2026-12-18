"use client";

import { useEffect, useState, type FormEvent } from "react";
import { useTranslations } from "next-intl";
import { contactSchema } from "@lanafox/contracts";
import { site, type Locale } from "../content/site";
import { apiUrl } from "../lib/api";
import { executeRecaptcha, preloadRecaptcha } from "../lib/recaptcha";
import { createUuid } from "../lib/uuid";
import styles from "./ContactForm.module.css";

export function ContactForm({ locale }: { locale: Locale }) {
  const t = useTranslations("Contact");
  const endpoint = apiUrl("/api/contact");

  const [name, setName] = useState("");
  const [email, setEmail] = useState("");
  const [message, setMessage] = useState("");
  const [website, setWebsite] = useState("");
  const [submissionId, setSubmissionId] = useState<string>(() => createUuid());
  const [status, setStatus] = useState<"idle" | "pending" | "success" | "error">(
    "idle",
  );

  useEffect(() => {
    preloadRecaptcha();
  }, []);

  function updateDraftField(setter: (value: string) => void, value: string) {
    setter(value);
    if (status === "error") {
      setSubmissionId(createUuid());
    }
  }

  async function handleSubmit(e: FormEvent<HTMLFormElement>) {
    e.preventDefault();
    if (status === "pending") return;

    const parsed = contactSchema.safeParse({
      name,
      email,
      message,
      locale,
      website,
      submissionId,
    });

    if (!parsed.success) {
      setStatus("error");
      return;
    }

    setStatus("pending");
    try {
      const recaptchaToken = await executeRecaptcha("contact");
      const payload = recaptchaToken
        ? { ...parsed.data, recaptchaToken }
        : parsed.data;
      const res = await fetch(endpoint, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify(payload),
      });

      if (!res.ok) {
        if (res.status === 409 || res.status === 429) {
          setSubmissionId(createUuid());
        }
        setStatus("error");
        return;
      }

      setStatus("success");
    } catch (err) {
      console.error(
        "Contact submission failed:",
        err instanceof Error ? err.message : "unknown error",
      );
      setStatus("error");
    }
  }

  return (
    <div className={styles.heroBackdrop}>
      <div className={styles.card}>
        <h1 className={styles.heading}>{t("heading")}</h1>

        {status === "success" ? (
          <div className={styles.alertSuccess} role="status">
            <p className={styles.alertTitle}>{t("successTitle")}</p>
            <p>{t("successBody")}</p>
            <button
              type="button"
              className={styles.resetBtn}
              onClick={() => {
                setName("");
                setEmail("");
                setMessage("");
                setWebsite("");
                setSubmissionId(createUuid());
                setStatus("idle");
              }}
            >
              {t("sendAnother")}
            </button>
          </div>
        ) : (
          <form onSubmit={handleSubmit} aria-busy={status === "pending"}>
            <div className={styles.fieldGroup}>
              <label className={styles.label} htmlFor="contact-name">
                {t("name")}
              </label>
              <input
                id="contact-name"
                name="name"
                type="text"
                className={styles.input}
                required
                minLength={2}
                maxLength={100}
                autoComplete="name"
                value={name}
                onChange={(e) => updateDraftField(setName, e.target.value)}
              />
            </div>

            <div className={styles.fieldGroup}>
              <label className={styles.label} htmlFor="contact-email">
                {t("email")}
              </label>
              <input
                id="contact-email"
                name="email"
                type="email"
                className={styles.input}
                required
                maxLength={254}
                autoComplete="email"
                value={email}
                onChange={(e) => updateDraftField(setEmail, e.target.value)}
              />
            </div>

            <div className={styles.fieldGroup}>
              <label className={styles.label} htmlFor="contact-message">
                {t("message")}
              </label>
              <textarea
                id="contact-message"
                name="message"
                className={styles.textarea}
                rows={6}
                required
                minLength={10}
                maxLength={5000}
                value={message}
                onChange={(e) => updateDraftField(setMessage, e.target.value)}
              />
            </div>

            <div className={styles.honeypot} aria-hidden="true">
              <label htmlFor="contact-website">Website</label>
              <input
                id="contact-website"
                name="website"
                type="text"
                tabIndex={-1}
                autoComplete="off"
                value={website}
                onChange={(e) => setWebsite(e.target.value)}
              />
            </div>

            <button
              type="submit"
              className={styles.submitBtn}
              disabled={status === "pending"}
            >
              {status === "pending" ? t("pending") : t("send")}
            </button>

            {status === "error" && (
              <div className={styles.alertError} role="alert">
                {t("error")}{" "}
                <a href={`mailto:${site.email}`}>{site.email}</a>
              </div>
            )}
          </form>
        )}
      </div>
    </div>
  );
}
