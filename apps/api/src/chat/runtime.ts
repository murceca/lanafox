import { TableClient } from "@azure/data-tables";
import { DefaultAzureCredential } from "@azure/identity";
import { AcsMailer, TableStore } from "../azure";
import { createService, type Store } from "../contact";
import { createRecaptchaVerifierFromEnv } from "../recaptcha";
import {
  EncryptedTableTokenStore,
  MicrosoftGraphCalendarProvider,
  MsalGraphTokenProvider,
} from "./calendar/graph-provider";
import { MockCalendarProvider } from "./calendar/mock-provider";
import { parseScheduleConfigFromEnv } from "./calendar/slots";
import type { CalendarProvider } from "./calendar/types";
import { AzureTableCheckpointer } from "./checkpointer/azure-table-checkpointer";
import { createChatAgent } from "./graph/agent";
import {
  createChatModelFromEnv,
  createQueryEmbedderFromEnv,
} from "./llm/model-factory";
import { HybridFaqRetriever, loadDefaultFaqIndex } from "./rag/retriever";
import {
  BOOKING_GLOBAL_HOURLY_LIMIT,
  BOOKING_IP_HOURLY_LIMIT,
  CHAT_GLOBAL_HOURLY_LIMIT,
  CHAT_IP_HOURLY_LIMIT,
  createBookingQuotaConsumer,
  createChatService,
  type ChatServiceResult,
} from "./service";

export interface ChatRuntimeConfig {
  handleChat: (
    raw: string,
    clientIp?: string,
    signal?: AbortSignal,
  ) => Promise<ChatServiceResult>;
  origins: string[];
  calendar?: CalendarProvider;
}

function parsePositiveLimit(
  value: string | undefined,
  fallback: number,
): number {
  if (!value) return fallback;
  const parsed = Number.parseInt(value, 10);
  return Number.isFinite(parsed) && parsed > 0 ? parsed : fallback;
}

export function createCalendarProviderFromEnv(
  tableClient: TableClient,
  store: Store,
  env: NodeJS.ProcessEnv = process.env,
): CalendarProvider {
  const scheduleConfig = parseScheduleConfigFromEnv(env);
  const mode = (env.CALENDAR_PROVIDER || "").trim().toLowerCase();

  if (mode === "mock") {
    return new MockCalendarProvider({ config: scheduleConfig });
  }

  const clientId = env.MS_CLIENT_ID;
  const clientSecret = env.MS_CLIENT_SECRET;
  const encryptionKey = env.CHAT_TOKEN_ENCRYPTION_KEY;

  if (clientId && clientSecret && encryptionKey) {
    const tokenStore = new EncryptedTableTokenStore(tableClient, encryptionKey);
    const tokenProvider = new MsalGraphTokenProvider({
      clientId,
      clientSecret,
      authority: env.MS_AUTHORITY,
      tokenStore,
      fallbackRefreshToken: env.MS_REFRESH_TOKEN,
    });
    return new MicrosoftGraphCalendarProvider({
      tokenProvider,
      store,
      config: scheduleConfig,
    });
  }

  throw new Error("Missing required Microsoft Calendar environment settings");
}

export async function createChatRuntimeFromEnv(
  env: NodeJS.ProcessEnv = process.env,
  sharedTableClient?: TableClient,
): Promise<ChatRuntimeConfig> {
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

  const tableClient =
    sharedTableClient ??
    new TableClient(tableEndpoint, tableName, new DefaultAzureCredential());
  const store = new TableStore(tableClient);
  const mailer = new AcsMailer(emailEndpoint, emailSender, emailRecipient);
  const submitContact = createService(store, mailer, secret);
  const checkpointEncryptionKey = env.CHAT_TOKEN_ENCRYPTION_KEY || secret;
  const checkpointer = new AzureTableCheckpointer(tableClient, {
    encryptionKey: checkpointEncryptionKey,
  });
  const calendar = createCalendarProviderFromEnv(tableClient, store, env);

  const faqIndex = loadDefaultFaqIndex();
  const embedQuery = await createQueryEmbedderFromEnv(faqIndex, env);
  const retriever = new HybridFaqRetriever(faqIndex, embedQuery);
  const { model } = await createChatModelFromEnv(env);

  const consumeBookingQuota = createBookingQuotaConsumer(store, secret, {
    ipHourlyLimit: parsePositiveLimit(
      env.BOOKING_IP_HOURLY_LIMIT,
      BOOKING_IP_HOURLY_LIMIT,
    ),
    globalHourlyLimit: parsePositiveLimit(
      env.BOOKING_GLOBAL_HOURLY_LIMIT,
      BOOKING_GLOBAL_HOURLY_LIMIT,
    ),
  });

  const agent = createChatAgent({
    model,
    retriever,
    calendar,
    submitContact,
    consumeBookingQuota,
    checkpointer,
  });

  const handleChat = createChatService({
    agent,
    store,
    pepper: secret,
    ipHourlyLimit: parsePositiveLimit(
      env.CHAT_IP_HOURLY_LIMIT,
      CHAT_IP_HOURLY_LIMIT,
    ),
    globalHourlyLimit: parsePositiveLimit(
      env.CHAT_GLOBAL_HOURLY_LIMIT,
      CHAT_GLOBAL_HOURLY_LIMIT,
    ),
    verifyCaptcha: createRecaptchaVerifierFromEnv(env),
  });

  return {
    handleChat,
    origins,
    calendar,
  };
}
