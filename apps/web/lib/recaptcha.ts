export type RecaptchaAction = "contact" | "chat";

interface GrecaptchaApi {
  ready(callback: () => void): void;
  execute(siteKey: string, options: { action: string }): Promise<string>;
}

declare global {
  interface Window {
    grecaptcha?: GrecaptchaApi;
  }
}

export const RECAPTCHA_SITE_KEY = (
  process.env.NEXT_PUBLIC_RECAPTCHA_SITE_KEY ?? ""
).trim();

const SCRIPT_ID = "lanafox-recaptcha-v3";
const LOAD_TIMEOUT_MS = 8000;

let scriptPromise: Promise<void> | null = null;

function loadRecaptchaScript(): Promise<void> {
  if (typeof window === "undefined" || !RECAPTCHA_SITE_KEY) {
    return Promise.resolve();
  }
  if (window.grecaptcha?.execute) {
    return Promise.resolve();
  }
  if (scriptPromise) {
    return scriptPromise;
  }

  scriptPromise = new Promise<void>((resolve, reject) => {
    const existing = document.getElementById(
      SCRIPT_ID,
    ) as HTMLScriptElement | null;
    const script = existing ?? document.createElement("script");

    const timer = window.setTimeout(() => {
      cleanup();
      scriptPromise = null;
      reject(new Error("reCAPTCHA load timed out"));
    }, LOAD_TIMEOUT_MS);

    function onLoad() {
      cleanup();
      resolve();
    }

    function onError() {
      cleanup();
      scriptPromise = null;
      reject(new Error("reCAPTCHA script failed to load"));
    }

    function cleanup() {
      window.clearTimeout(timer);
      script.removeEventListener("load", onLoad);
      script.removeEventListener("error", onError);
    }

    script.addEventListener("load", onLoad);
    script.addEventListener("error", onError);

    if (!existing) {
      script.id = SCRIPT_ID;
      script.src = `https://www.google.com/recaptcha/api.js?render=${encodeURIComponent(RECAPTCHA_SITE_KEY)}`;
      script.async = true;
      script.defer = true;
      document.head.appendChild(script);
    }
  });

  return scriptPromise;
}

export function preloadRecaptcha(): void {
  if (!RECAPTCHA_SITE_KEY || typeof window === "undefined") return;
  void loadRecaptchaScript().catch(() => undefined);
}

export async function executeRecaptcha(
  action: RecaptchaAction,
): Promise<string | undefined> {
  if (!RECAPTCHA_SITE_KEY) {
    return undefined;
  }

  await loadRecaptchaScript();
  const grecaptcha = window.grecaptcha;
  if (!grecaptcha) {
    throw new Error("reCAPTCHA API unavailable");
  }

  const token = await new Promise<string>((resolve, reject) => {
    grecaptcha.ready(() => {
      grecaptcha
        .execute(RECAPTCHA_SITE_KEY, { action })
        .then(resolve, reject);
    });
  });

  if (!token || !token.trim()) {
    throw new Error("Empty reCAPTCHA token");
  }
  return token.trim();
}
