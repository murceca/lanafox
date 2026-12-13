"use client";

import { useEffect } from "react";
import { href, locales, type Locale, type Slug } from "../content/site";

export function LegacyRedirect({ slug }: { slug: Slug }) {
  const targets: Record<Locale, string> = {
    en: href("en", slug),
    uk: href("uk", slug),
    cs: href("cs", slug),
  };
  const defaultTarget = targets.en;

  useEffect(() => {
    const params = new URLSearchParams(window.location.search);
    const lang = params.get("lang");
    const target =
      lang && (locales as readonly string[]).includes(lang)
        ? targets[lang as Locale]
        : defaultTarget;
    window.location.replace(target);
  }, [defaultTarget, targets.cs, targets.uk]);

  return (
    <div style={{ maxWidth: 640, margin: "4rem auto", padding: "0 1.5rem", textAlign: "center" }}>
      <noscript>
        <meta httpEquiv="refresh" content={`0;url=${defaultTarget}`} />
      </noscript>
      <p>
        Redirecting to <a href={defaultTarget}>{defaultTarget}</a> ·{" "}
        <a href={targets.uk} lang="uk">
          Українська версія ({targets.uk})
        </a>{" "}
        ·{" "}
        <a href={targets.cs} lang="cs">
          Česká verze ({targets.cs})
        </a>
      </p>
    </div>
  );
}
