import { TableClient } from "@azure/data-tables";
import {
  app,
  type HttpRequest,
  type HttpResponseInit,
  type InvocationContext,
  type Timer,
} from "@azure/functions";
import { DefaultAzureCredential } from "@azure/identity";
import { AcsMailer, TableStore } from "./azure";
import type { CalendarProvider } from "./chat/calendar/types";
import type { ChatRuntimeConfig } from "./chat/runtime";
import { createService, type Mailer, type Store } from "./contact";
import { createHttpHandler } from "./http";
import {
  createRecaptchaVerifierFromEnv,
  type CaptchaVerifier,
} from "./recaptcha";

app.setup({ enableHttpStream: true });

export type { ChatRuntimeConfig } from "./chat/runtime";

export interface RuntimeConfig {
  store: Store;
  mailer: Mailer;
  secret: string;
  origins: string[];
  verifyCaptcha?: CaptchaVerifier;
}

let sharedTableClient: TableClient | null = null;
function getSharedTableClient(
  env: NodeJS.ProcessEnv = process.env,
): TableClient {
  if (!sharedTableClient) {
    const tableEndpoint = env.TABLE_ENDPOINT;
    const tableName = env.API_STATE_TABLE || "ApiState";
    if (!tableEndpoint) {
      throw new Error("Missing TABLE_ENDPOINT environment setting");
    }
    sharedTableClient = new TableClient(
      tableEndpoint,
      tableName,
      new DefaultAzureCredential(),
    );
  }
  return sharedTableClient;
}

export function createRuntimeFromEnv(
  env: NodeJS.ProcessEnv = process.env,
): RuntimeConfig {
  const tableEndpoint = env.TABLE_ENDPOINT;
  const tableName = env.API_STATE_TABLE || "ApiState";
  const emailEndpoint = env.EMAIL_ENDPOINT;
  const emailSender = env.EMAIL_SENDER;
  const emailRecipient = env.EMAIL_RECIPIENT;
  const secret = env.API_HASH_SECRET || env.CONTACT_HASH_SECRET || "";
  const origins = (env.ALLOWED_ORIGINS || "https://lanafox.eu")
    .split(",")
    .map((origin) => origin.trim())
    .filter(Boolean);

  if (
    !tableEndpoint ||
    !emailEndpoint ||
    !emailSender ||
    !emailRecipient ||
    secret.length < 32
  ) {
    throw new Error("Missing required Azure Function environment settings");
  }

  return {
    store: new TableStore(tableEndpoint, tableName),
    mailer: new AcsMailer(emailEndpoint, emailSender, emailRecipient),
    secret,
    origins,
    verifyCaptcha: createRecaptchaVerifierFromEnv(env),
  };
}

export async function createChatRuntimeFromEnv(
  env: NodeJS.ProcessEnv = process.env,
): Promise<ChatRuntimeConfig> {
  const { createChatRuntimeFromEnv: buildChatRuntime } = await import(
    "./chat/runtime.js"
  );
  return buildChatRuntime(
    env,
    env === process.env && env.TABLE_ENDPOINT
      ? getSharedTableClient(env)
      : undefined,
  );
}

export function createAzureContactHandler(getRuntime: () => RuntimeConfig) {
  let cachedHandler: ((request: Request) => Promise<Response>) | null = null;
  return async (
    request: HttpRequest,
    context: InvocationContext,
  ): Promise<HttpResponseInit> => {
    try {
      if (!cachedHandler) {
        const runtime = getRuntime();
        const submit = createService(
          runtime.store,
          runtime.mailer,
          runtime.secret,
          Date.now,
          runtime.verifyCaptcha,
        );
        cachedHandler = createHttpHandler(submit, runtime.origins);
      }

      const headers = new Headers();
      request.headers.forEach((value, key) => {
        headers.set(key, value);
      });

      const hasBody = !["GET", "HEAD", "OPTIONS"].includes(
        request.method.toUpperCase(),
      );
      const webRequest = new Request(request.url, {
        method: request.method,
        headers,
        body: hasBody
          ? (request.body as ReadableStream<Uint8Array> | null)
          : undefined,
        duplex: hasBody ? "half" : undefined,
      } as RequestInit);

      const response = await cachedHandler(webRequest);
      const responseHeaders: Record<string, string> = {};
      response.headers.forEach((value, key) => {
        responseHeaders[key] = value;
      });

      const textBody = await response.text();
      return {
        status: response.status,
        headers: responseHeaders,
        body: textBody || undefined,
      };
    } catch {
      context.error("contact_http_failed");
      return {
        status: 503,
        headers: {
          "Content-Type": "application/json",
          "Cache-Control": "no-store",
          "X-Content-Type-Options": "nosniff",
        },
        body: JSON.stringify({ status: "unavailable" }),
      };
    }
  };
}

export function createAzureChatHandler(
  getChatRuntime: () => Promise<ChatRuntimeConfig>,
) {
  let cachedHandlerPromise: Promise<
    (request: Request) => Promise<Response>
  > | null = null;

  return async (
    request: HttpRequest,
    context: InvocationContext,
  ): Promise<HttpResponseInit> => {
    try {
      if (!cachedHandlerPromise) {
        cachedHandlerPromise = Promise.all([
          getChatRuntime(),
          import("./chat/http.js"),
        ])
          .then(([runtime, { createChatHttpHandler }]) =>
            createChatHttpHandler(runtime.handleChat, runtime.origins),
          )
          .catch((error) => {
            cachedHandlerPromise = null;
            throw error;
          });
      }
      const handler = await cachedHandlerPromise;

      const headers = new Headers();
      request.headers.forEach((value, key) => {
        headers.set(key, value);
      });

      const hasBody = !["GET", "HEAD", "OPTIONS"].includes(
        request.method.toUpperCase(),
      );
      const webRequest = new Request(request.url, {
        method: request.method,
        headers,
        body: hasBody
          ? (request.body as ReadableStream<Uint8Array> | null)
          : undefined,
        duplex: hasBody ? "half" : undefined,
      } as RequestInit);

      const response = await handler(webRequest);
      const responseHeaders: Record<string, string> = {};
      response.headers.forEach((value, key) => {
        responseHeaders[key] = value;
      });

      const isEventStream = response.headers
        .get("content-type")
        ?.includes("text/event-stream");
      if (isEventStream && response.body) {
        return {
          status: response.status,
          headers: responseHeaders,
          body: response.body as unknown as HttpResponseInit["body"],
        };
      }

      const textBody = await response.text();
      return {
        status: response.status,
        headers: responseHeaders,
        body: textBody || undefined,
      };
    } catch {
      context.error("chat_http_failed");
      return {
        status: 503,
        headers: {
          "Content-Type": "application/json",
          "Cache-Control": "no-store",
          "X-Content-Type-Options": "nosniff",
        },
        body: JSON.stringify({ status: "unavailable" }),
      };
    }
  };
}

export function createAzureCleanupHandler(
  getStore: () => Pick<Store, "cleanup">,
  now = Date.now,
  onAfterCleanup?: () => Promise<void>,
) {
  let cachedStore: Pick<Store, "cleanup"> | null = null;
  return async (_timer: Timer, context: InvocationContext): Promise<void> => {
    try {
      if (!cachedStore) {
        cachedStore = getStore();
      }
      await cachedStore.cleanup(now());
    } catch (error) {
      context.error("contact_cleanup_failed");
      throw error;
    }

    if (onAfterCleanup) {
      try {
        await onAfterCleanup();
      } catch {
        context.error("calendar_token_ping_failed");
      }
    }
  };
}

let sharedRuntime: RuntimeConfig | null = null;
function getSharedRuntime(): RuntimeConfig {
  if (!sharedRuntime) {
    sharedRuntime = createRuntimeFromEnv();
  }
  return sharedRuntime;
}

let sharedChatRuntimePromise: Promise<ChatRuntimeConfig> | null = null;
function getSharedChatRuntime(): Promise<ChatRuntimeConfig> {
  if (!sharedChatRuntimePromise) {
    sharedChatRuntimePromise = createChatRuntimeFromEnv().catch((error) => {
      sharedChatRuntimePromise = null;
      throw error;
    });
  }
  return sharedChatRuntimePromise;
}

let sharedTimerCalendar: CalendarProvider | null = null;

app.http("contact", {
  route: "contact",
  methods: ["POST", "OPTIONS"],
  authLevel: "anonymous",
  handler: createAzureContactHandler(getSharedRuntime),
});

app.http("chat", {
  route: "chat",
  methods: ["POST", "OPTIONS"],
  authLevel: "anonymous",
  handler: createAzureChatHandler(getSharedChatRuntime),
});

app.timer("cleanupApiState", {
  schedule: "0 0 * * * *",
  handler: createAzureCleanupHandler(
    () => new TableStore(getSharedTableClient()),
    Date.now,
    async () => {
      if (
        process.env.TABLE_ENDPOINT &&
        process.env.MS_CLIENT_ID &&
        process.env.MS_CLIENT_SECRET &&
        process.env.CHAT_TOKEN_ENCRYPTION_KEY
      ) {
        if (!sharedTimerCalendar) {
          const { createCalendarProviderFromEnv } = await import(
            "./chat/runtime.js"
          );
          const tableClient = getSharedTableClient();
          const store = new TableStore(tableClient);
          sharedTimerCalendar = createCalendarProviderFromEnv(
            tableClient,
            store,
          );
        }
        await sharedTimerCalendar?.pingToken?.();
      }
    },
  ),
});
