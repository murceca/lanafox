export type RecaptchaAction = "contact" | "chat";

interface TurnstileRenderOptions {
  sitekey: string;
  action?: string;
  execution?: "render" | "execute";
  appearance?: "always" | "execute" | "interaction-only";
  callback?: (token: string) => void;
  "error-callback"?: (errorCode?: string) => void;
  "expired-callback"?: () => void;
  "timeout-callback"?: () => void;
}

interface TurnstileApi {
  ready?(callback: () => void): void;
  render(
    container: string | HTMLElement,
    options: TurnstileRenderOptions,
  ): string;
  execute(containerOrWidgetId: string | HTMLElement): void;
  remove(widgetId: string): void;
}

declare global {
  interface Window {
    turnstile?: TurnstileApi;
  }
}

export const TURNSTILE_SITE_KEY = (
  process.env.NEXT_PUBLIC_TURNSTILE_SITE_KEY ?? ""
).trim();

const SCRIPT_ID = "lanafox-turnstile";
const SCRIPT_URL =
  "https://challenges.cloudflare.com/turnstile/v0/api.js?render=explicit";
const LOAD_TIMEOUT_MS = 8000;
const EXECUTE_TIMEOUT_MS = 30000;

let scriptPromise: Promise<void> | null = null;

function loadTurnstileScript(): Promise<void> {
  if (typeof window === "undefined" || !TURNSTILE_SITE_KEY) {
    return Promise.resolve();
  }
  if (window.turnstile?.render) {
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
      reject(new Error("Turnstile load timed out"));
    }, LOAD_TIMEOUT_MS);

    function onLoad() {
      cleanup();
      resolve();
    }

    function onError() {
      cleanup();
      scriptPromise = null;
      reject(new Error("Turnstile script failed to load"));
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
      script.src = SCRIPT_URL;
      script.async = true;
      script.defer = true;
      document.head.appendChild(script);
    }
  });

  return scriptPromise;
}

export function preloadRecaptcha(): void {
  if (!TURNSTILE_SITE_KEY || typeof window === "undefined") return;
  void loadTurnstileScript().catch(() => undefined);
}

export async function executeRecaptcha(
  action: RecaptchaAction,
): Promise<string | undefined> {
  if (!TURNSTILE_SITE_KEY) {
    return undefined;
  }

  await loadTurnstileScript();
  const turnstile = window.turnstile;
  if (!turnstile) {
    throw new Error("Turnstile API unavailable");
  }

  const container = document.createElement("div");
  container.style.position = "fixed";
  container.style.bottom = "16px";
  container.style.right = "16px";
  container.style.zIndex = "2147483647";
  document.body.appendChild(container);

  const token = await new Promise<string>((resolve, reject) => {
    let settled = false;
    let widgetId: string | undefined;

    const timer = window.setTimeout(() => {
      finishError(new Error("Turnstile verification timed out"));
    }, EXECUTE_TIMEOUT_MS);

    function cleanup() {
      window.clearTimeout(timer);
      if (widgetId) {
        try {
          turnstile?.remove(widgetId);
        } catch {
          // Ignore cleanup errors if widget was already removed
        }
      }
      container.remove();
    }

    function finishSuccess(value: string) {
      if (settled) return;
      settled = true;
      cleanup();
      resolve(value);
    }

    function finishError(err: Error) {
      if (settled) return;
      settled = true;
      cleanup();
      reject(err);
    }

    const startWidget = () => {
      try {
        widgetId = turnstile.render(container, {
          sitekey: TURNSTILE_SITE_KEY,
          action,
          execution: "execute",
          appearance: "interaction-only",
          callback: (tok) => finishSuccess(tok),
          "error-callback": (code) =>
            finishError(
              new Error(`Turnstile verification failed${code ? `: ${code}` : ""}`),
            ),
          "expired-callback": () =>
            finishError(new Error("Turnstile token expired")),
          "timeout-callback": () =>
            finishError(new Error("Turnstile challenge timed out")),
        });
        turnstile.execute(widgetId);
      } catch (err) {
        finishError(
          err instanceof Error ? err : new Error("Turnstile execution failed"),
        );
      }
    };

    if (typeof turnstile.ready === "function") {
      turnstile.ready(startWidget);
    } else {
      startWidget();
    }
  });

  if (!token || !token.trim()) {
    throw new Error("Empty Turnstile token");
  }
  return token.trim();
}
