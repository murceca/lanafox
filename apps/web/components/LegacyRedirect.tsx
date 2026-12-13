"use client";

import { useEffect } from "react";
import { href, type Slug } from "../content/site";

export function LegacyRedirect({ slug }: { slug: Slug }) {
  const defaultTarget = href("en", slug);
  const ukTarget = href("uk", slug);
  const csTarget = href("cs", slug);

  useEffect(() => {
    const params = new URLSearchParams(window.location.search);
    const lang = params.get("lang");
    const target =
      lang === "uk" ? ukTarget : lang === "cs" ? csTarget : defaultTarget;
    window.location.replace(target);
  }, [defaultTarget, ukTarget, csTarget]);

  return (
    <div style={{ maxWidth: 640, margin: "4rem auto", padding: "0 1.5rem", textAlign: "center" }}>
      <meta httpEquiv="refresh" content={`0;url=${defaultTarget}`} />
      <p>
        Redirecting to <a href={defaultTarget}>{defaultTarget}</a> ·{" "}
        <a href={ukTarget} lang="uk">
          Українська версія ({ukTarget})
        </a>{" "}
        ·{" "}
        <a href={csTarget} lang="cs">
          Česká verze ({csTarget})
        </a>
      </p>
    </div>
  );
}

