export type CaptchaAction = "contact" | "chat";
export type CaptchaVerificationResult = "ok" | "invalid" | "unavailable";

export type CaptchaVerifier = (
  token: string | undefined,
  action: CaptchaAction,
  remoteIp?: string,
) => Promise<CaptchaVerificationResult>;

export interface RecaptchaVerifierOptions {
  secretKey: string;
  minScore?: number;
  allowedHostnames?: string[];
  timeoutMs?: number;
  fetchImpl?: typeof fetch;
}

interface SiteVerifyResponse {
  success?: boolean;
  score?: number;
  action?: string;
  hostname?: string;
}

const SITEVERIFY_URL = "https://www.google.com/recaptcha/api/siteverify";
export const DEFAULT_RECAPTCHA_MIN_SCORE = 0.5;
const DEFAULT_TIMEOUT_MS = 5000;

function parseHostnamesFromOrigins(originsRaw: string | undefined): string[] {
  if (!originsRaw) return [];
  const hostnames: string[] = [];
  for (const entry of originsRaw.split(",")) {
    const trimmed = entry.trim();
    if (!trimmed) continue;
    try {
      const host = new URL(trimmed).hostname.toLowerCase();
      if (host && !hostnames.includes(host)) {
        hostnames.push(host);
      }
    } catch {
      // Ignore malformed origin entries
    }
  }
  return hostnames;
}

export function createRecaptchaVerifier(
  options: RecaptchaVerifierOptions,
): CaptchaVerifier {
  const secretKey = options.secretKey.trim();
  if (!secretKey) {
    throw new Error("reCAPTCHA secret key is not configured");
  }
  const minScore = options.minScore ?? DEFAULT_RECAPTCHA_MIN_SCORE;
  const allowedHostnames = (options.allowedHostnames ?? [])
    .map((h) => h.trim().toLowerCase())
    .filter(Boolean);
  const timeoutMs = options.timeoutMs ?? DEFAULT_TIMEOUT_MS;
  const fetchImpl = options.fetchImpl ?? globalThis.fetch;

  return async function verifyCaptcha(
    token: string | undefined,
    expectedAction: CaptchaAction,
    remoteIp?: string,
  ): Promise<CaptchaVerificationResult> {
    const trimmedToken = token?.trim();
    if (!trimmedToken) {
      return "invalid";
    }

    const params = new URLSearchParams({
      secret: secretKey,
      response: trimmedToken,
    });
    const normalizedIp = remoteIp?.trim();
    if (normalizedIp && normalizedIp !== "unknown-ip") {
      params.set("remoteip", normalizedIp);
    }

    try {
      const res = await fetchImpl(SITEVERIFY_URL, {
        method: "POST",
        headers: { "Content-Type": "application/x-www-form-urlencoded" },
        body: params.toString(),
        signal: AbortSignal.timeout(timeoutMs),
      });

      if (!res.ok) {
        return "unavailable";
      }

      const data = (await res.json()) as SiteVerifyResponse;
      if (data.success !== true) {
        return "invalid";
      }
      if (data.action !== expectedAction) {
        return "invalid";
      }
      if (typeof data.score !== "number" || data.score < minScore) {
        return "invalid";
      }
      if (allowedHostnames.length > 0) {
        const hostname =
          typeof data.hostname === "string" ? data.hostname.toLowerCase() : "";
        if (!allowedHostnames.includes(hostname)) {
          return "invalid";
        }
      }
      return "ok";
    } catch {
      return "unavailable";
    }
  };
}

export function createRecaptchaVerifierFromEnv(
  env: NodeJS.ProcessEnv = process.env,
  fetchImpl?: typeof fetch,
): CaptchaVerifier | undefined {
  const secretKey = env.RECAPTCHA_SECRET_KEY?.trim();
  if (!secretKey) {
    return undefined;
  }

  let minScore = DEFAULT_RECAPTCHA_MIN_SCORE;
  if (env.RECAPTCHA_MIN_SCORE !== undefined && env.RECAPTCHA_MIN_SCORE !== "") {
    const parsed = Number.parseFloat(env.RECAPTCHA_MIN_SCORE);
    if (Number.isFinite(parsed) && parsed >= 0 && parsed <= 1) {
      minScore = parsed;
    }
  }

  const explicitHostnames = env.RECAPTCHA_ALLOWED_HOSTNAMES
    ?.split(",")
    .map((h) => h.trim().toLowerCase())
    .filter(Boolean);
  const allowedHostnames =
    explicitHostnames && explicitHostnames.length > 0
      ? explicitHostnames
      : parseHostnamesFromOrigins(env.ALLOWED_ORIGINS || "https://lanafox.eu");

  return createRecaptchaVerifier({
    secretKey,
    minScore,
    allowedHostnames,
    fetchImpl,
  });
}
