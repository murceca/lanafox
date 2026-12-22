"use client";

import { useEffect, useRef, useState, type FormEvent } from "react";
import { useTranslations } from "next-intl";
import { contactSchema } from "@lanafox/contracts";
import { href, site, type Locale } from "../content/site";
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
  const [fieldErrors, setFieldErrors] = useState<{
    name?: string;
    email?: string;
    message?: string;
  }>({});

  const nameRef = useRef<HTMLInputElement | null>(null);
  const emailRef = useRef<HTMLInputElement | null>(null);
  const messageRef = useRef<HTMLTextAreaElement | null>(null);
  const successHeadingRef = useRef<HTMLParagraphElement | null>(null);

  useEffect(() => {
    preloadRecaptcha();
  }, []);

  useEffect(() => {
    if (status === "success") {
      successHeadingRef.current?.focus();
    }
  }, [status]);

  function updateDraftField(
    field: "name" | "email" | "message",
    setter: (value: string) => void,
    value: string,
  ) {
    setter(value);
    if (fieldErrors[field]) {
      setFieldErrors((prev) => ({ ...prev, [field]: undefined }));
    }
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
      const nextErrors: { name?: string; email?: string; message?: string } =
        {};
      for (const issue of parsed.error.issues) {
        const key = issue.path[0];
        if (key === "name" && !nextErrors.name) {
          nextErrors.name = t("nameRequired");
        } else if (key === "email" && !nextErrors.email) {
          nextErrors.email = t("emailInvalid");
        } else if (key === "message" && !nextErrors.message) {
          nextErrors.message = t("messageRequired");
        }
      }
      setFieldErrors(nextErrors);
      if (Object.keys(nextErrors).length === 0) {
        setStatus("error");
      }
      if (nextErrors.name) {
        nameRef.current?.focus();
      } else if (nextErrors.email) {
        emailRef.current?.focus();
      } else if (nextErrors.message) {
        messageRef.current?.focus();
      }
      return;
    }

    setFieldErrors({});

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
            <p
              ref={successHeadingRef}
              tabIndex={-1}
              className={styles.alertTitle}
            >
              {t("successTitle")}
            </p>
            <p>{t("successBody")}</p>
            <button
              type="button"
              className={styles.resetBtn}
              onClick={() => {
                setName("");
                setEmail("");
                setMessage("");
                setWebsite("");
                setFieldErrors({});
                setSubmissionId(createUuid());
                setStatus("idle");
                window.requestAnimationFrame(() => {
                  nameRef.current?.focus();
                });
              }}
            >
              {t("sendAnother")}
            </button>
          </div>
        ) : (
          <form onSubmit={handleSubmit} noValidate aria-busy={status === "pending"}>
            <div className={styles.fieldGroup}>
              <label className={styles.label} htmlFor="contact-name">
                {t("name")}
              </label>
              <input
                ref={nameRef}
                id="contact-name"
                name="name"
                type="text"
                className={`${styles.input} ${fieldErrors.name ? styles.inputInvalid : ""}`}
                required
                minLength={2}
                maxLength={100}
                autoComplete="name"
                aria-invalid={fieldErrors.name ? "true" : undefined}
                aria-describedby={
                  fieldErrors.name ? "contact-name-error" : undefined
                }
                value={name}
                onChange={(e) =>
                  updateDraftField("name", setName, e.target.value)
                }
              />
              {fieldErrors.name && (
                <p id="contact-name-error" className={styles.fieldError}>
                  {fieldErrors.name}
                </p>
              )}
            </div>

            <div className={styles.fieldGroup}>
              <label className={styles.label} htmlFor="contact-email">
                {t("email")}
              </label>
              <input
                ref={emailRef}
                id="contact-email"
                name="email"
                type="email"
                className={`${styles.input} ${fieldErrors.email ? styles.inputInvalid : ""}`}
                required
                maxLength={254}
                autoComplete="email"
                aria-invalid={fieldErrors.email ? "true" : undefined}
                aria-describedby={
                  fieldErrors.email ? "contact-email-error" : undefined
                }
                value={email}
                onChange={(e) =>
                  updateDraftField("email", setEmail, e.target.value)
                }
              />
              {fieldErrors.email && (
                <p id="contact-email-error" className={styles.fieldError}>
                  {fieldErrors.email}
                </p>
              )}
            </div>

            <div className={styles.fieldGroup}>
              <label className={styles.label} htmlFor="contact-message">
                {t("message")}
              </label>
              <textarea
                ref={messageRef}
                id="contact-message"
                name="message"
                className={`${styles.textarea} ${fieldErrors.message ? styles.inputInvalid : ""}`}
                rows={6}
                required
                minLength={10}
                maxLength={5000}
                aria-invalid={fieldErrors.message ? "true" : undefined}
                aria-describedby={
                  fieldErrors.message ? "contact-message-error" : undefined
                }
                value={message}
                onChange={(e) =>
                  updateDraftField("message", setMessage, e.target.value)
                }
              />
              {fieldErrors.message && (
                <p id="contact-message-error" className={styles.fieldError}>
                  {fieldErrors.message}
                </p>
              )}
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

            <p className={styles.recaptchaNotice}>
              {t.rich("privacyNotice", {
                privacy: (chunks) => (
                  <a href={href(locale, "privacy-policy")}>{chunks}</a>
                ),
              })}
            </p>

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
