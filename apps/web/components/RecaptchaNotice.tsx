"use client";

import { useTranslations } from "next-intl";
import { RECAPTCHA_SITE_KEY } from "../lib/recaptcha";

export function RecaptchaNotice({ className }: { className?: string }) {
  const t = useTranslations("Site");
  if (!RECAPTCHA_SITE_KEY) return null;

  return (
    <p className={className}>
      {t.rich("recaptchaNotice", {
        privacy: (chunks) => (
          <a
            href="https://policies.google.com/privacy"
            target="_blank"
            rel="noopener noreferrer"
          >
            {chunks}
          </a>
        ),
        terms: (chunks) => (
          <a
            href="https://policies.google.com/terms"
            target="_blank"
            rel="noopener noreferrer"
          >
            {chunks}
          </a>
        ),
      })}
    </p>
  );
}
