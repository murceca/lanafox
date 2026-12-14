import { createHmac } from "node:crypto";
import { AIMessage, HumanMessage, type BaseMessage } from "@langchain/core/messages";
import { Command } from "@langchain/langgraph";
import {
  CHAT_MAX_BODY_BYTES,
  CHAT_MAX_TURNS,
  chatRequestSchema,
  pendingActionSchema,
  type BookingSlot,
  type ChatStreamEvent,
  type Locale,
} from "@lanafox/contracts";
import type { Store } from "../contact";
import type { CaptchaVerifier } from "../recaptcha";
import type { CompiledChatAgent } from "./graph/agent";
import type { ActionResultState } from "./graph/state";

export const CHAT_IP_HOURLY_LIMIT = 20;
export const CHAT_GLOBAL_HOURLY_LIMIT = 200;
export const BOOKING_IP_HOURLY_LIMIT = 3;
export const BOOKING_GLOBAL_HOURLY_LIMIT = 6;
const COUNTER_TTL_MS = 7_200_000;

export function createBookingQuotaConsumer(
  store: Store,
  pepper: string,
  options?: {
    ipHourlyLimit?: number;
    globalHourlyLimit?: number;
    now?: () => number;
  },
): (clientIp?: string) => Promise<boolean> {
  if (pepper.length < 32) {
    throw new Error("Booking hashing secret is not configured");
  }
  const ipLimit = options?.ipHourlyLimit ?? BOOKING_IP_HOURLY_LIMIT;
  const globalLimit = options?.globalHourlyLimit ?? BOOKING_GLOBAL_HOURLY_LIMIT;
  const now = options?.now ?? Date.now;
  const hash = (v: string) =>
    createHmac("sha256", pepper).update(v).digest("hex");

  return async function consumeBookingQuota(clientIp?: string): Promise<boolean> {
    const time = now();
    const hour = Math.floor(time / 3_600_000);
    const expires = time + COUNTER_TTL_MS;
    const normalizedIp = clientIp?.trim();
    const ipKey = `booking-ip-${hash(normalizedIp || "unknown-ip")}-${hour}`;
    const globalKey = `booking-global-${hour}`;

    const ipAllowed = await store.consume(ipKey, ipLimit, expires, time);
    if (!ipAllowed) return false;
    const globalAllowed = await store.consume(
      globalKey,
      globalLimit,
      expires,
      time,
    );
    return globalAllowed;
  };
}

export interface ChatServiceOptions {
  agent: CompiledChatAgent;
  store: Store;
  pepper: string;
  ipHourlyLimit?: number;
  globalHourlyLimit?: number;
  maxTurns?: number;
  now?: () => number;
  verifyCaptcha?: CaptchaVerifier;
}

export type ChatServiceResult =
  | {
      ok: false;
      status: 400 | 413 | 429 | 503;
      body: { status: "invalid" | "limited" | "turn_limit" | "unavailable" };
    }
  | {
      ok: true;
      stream: AsyncGenerator<ChatStreamEvent>;
    };

const ERROR_MESSAGES: Record<
  Locale,
  { turnLimit: string; unavailable: string }
> = {
  en: {
    turnLimit:
      "You have reached the message limit for this conversation. Please start a new chat or email contact@lanafox.eu.",
    unavailable:
      "The assistant is temporarily unavailable. Please try again shortly or email contact@lanafox.eu.",
  },
  uk: {
    turnLimit:
      "Досягнуто ліміту повідомлень у цій розмові. Почніть новий чат або напишіть на contact@lanafox.eu.",
    unavailable:
      "Асистент тимчасово недоступний. Спробуйте пізніше або напишіть на contact@lanafox.eu.",
  },
  cs: {
    turnLimit:
      "Dosáhli jste limitu zpráv v této konverzaci. Začněte prosím nový chat nebo napište na contact@lanafox.eu.",
    unavailable:
      "Asistent je dočasně nedostupný. Zkuste to prosím za chvíli nebo napište na contact@lanafox.eu.",
  },
};

function extractTextFromMessage(msg: unknown): string {
  if (!msg || typeof msg !== "object") return "";
  const content = (msg as { content?: unknown }).content;
  if (typeof content === "string") return content;
  if (Array.isArray(content)) {
    return content
      .map((part) => {
        if (typeof part === "string") return part;
        if (
          typeof part === "object" &&
          part !== null &&
          "text" in part &&
          typeof (part as { text?: unknown }).text === "string"
        ) {
          return (part as { text: string }).text;
        }
        return "";
      })
      .join("");
  }
  return "";
}

function splitForStreaming(text: string): string[] {
  if (text.length <= 48) return text ? [text] : [];
  const chunks: string[] = [];
  const words = text.split(/(\s+)/);
  let buf = "";
  for (const word of words) {
    buf += word;
    if (buf.length >= 24) {
      chunks.push(buf);
      buf = "";
    }
  }
  if (buf) chunks.push(buf);
  return chunks;
}

export function createChatService(options: ChatServiceOptions) {
  if (options.pepper.length < 32) {
    throw new Error("Chat hashing secret is not configured");
  }
  const ipLimit = options.ipHourlyLimit ?? CHAT_IP_HOURLY_LIMIT;
  const globalLimit = options.globalHourlyLimit ?? CHAT_GLOBAL_HOURLY_LIMIT;
  const maxTurns = options.maxTurns ?? CHAT_MAX_TURNS;
  const now = options.now ?? Date.now;

  const hash = (v: string) =>
    createHmac("sha256", options.pepper).update(v).digest("hex");
  const limitedKeys = new Map<string, number>();

  function markLimited(key: string, expires: number, nowMs: number) {
    if (limitedKeys.size >= 500) {
      for (const [k, exp] of limitedKeys) {
        if (exp <= nowMs) limitedKeys.delete(k);
      }
      if (limitedKeys.size >= 500) {
        const oldest = limitedKeys.keys().next().value;
        if (oldest) limitedKeys.delete(oldest);
      }
    }
    limitedKeys.set(key, expires);
  }

  return async function handleChat(
    raw: string,
    clientIp?: string,
    signal?: AbortSignal,
  ): Promise<ChatServiceResult> {
    if (Buffer.byteLength(raw, "utf8") > CHAT_MAX_BODY_BYTES) {
      return { ok: false, status: 413, body: { status: "invalid" } };
    }

    let inputJson: unknown;
    try {
      inputJson = JSON.parse(raw);
    } catch {
      return { ok: false, status: 400, body: { status: "invalid" } };
    }

    const parsed = chatRequestSchema.safeParse(inputJson);
    if (!parsed.success) {
      return { ok: false, status: 400, body: { status: "invalid" } };
    }

    const req = parsed.data;
    if (options.verifyCaptcha) {
      const captchaResult = await options.verifyCaptcha(
        req.recaptchaToken,
        "chat",
        clientIp,
      );
      if (captchaResult === "invalid") {
        return { ok: false, status: 400, body: { status: "invalid" } };
      }
      if (captchaResult === "unavailable") {
        return { ok: false, status: 503, body: { status: "unavailable" } };
      }
    }
    const time = now();
    const hour = Math.floor(time / 3_600_000);
    const globalKey = `chat-global-${hour}`;
    const normalizedIp = clientIp?.trim();
    const ipKey = normalizedIp ? `chat-ip-${hash(normalizedIp)}-${hour}` : null;

    const globalBlockedUntil = limitedKeys.get(globalKey) ?? 0;
    const ipBlockedUntil = ipKey ? (limitedKeys.get(ipKey) ?? 0) : 0;
    if (globalBlockedUntil > time || ipBlockedUntil > time) {
      return { ok: false, status: 429, body: { status: "limited" } };
    }

    const expires = time + COUNTER_TTL_MS;
    try {
      if (ipKey) {
        const ipAllowed = await options.store.consume(
          ipKey,
          ipLimit,
          expires,
          time,
        );
        if (!ipAllowed) {
          markLimited(ipKey, expires, time);
          return { ok: false, status: 429, body: { status: "limited" } };
        }
      }
      const globalAllowed = await options.store.consume(
        globalKey,
        globalLimit,
        expires,
        time,
      );
      if (!globalAllowed) {
        markLimited(globalKey, expires, time);
        return { ok: false, status: 429, body: { status: "limited" } };
      }
    } catch {
      return { ok: false, status: 503, body: { status: "unavailable" } };
    }

    const config = {
      configurable: {
        thread_id: req.threadId,
        ...(normalizedIp ? { client_ip: normalizedIp } : {}),
      },
    };

    // Enforce per-session max turns before invoking LLM
    let currentTurnCount = 0;
    try {
      const snapshot = await options.agent.getState(config);
      const stateValues = snapshot?.values as
        | { turnCount?: number }
        | undefined;
      currentTurnCount =
        typeof stateValues?.turnCount === "number" ? stateValues.turnCount : 0;
      if (req.message && currentTurnCount >= maxTurns) {
        return { ok: false, status: 429, body: { status: "turn_limit" } };
      }
    } catch {
      // Fresh thread or checkpointer error will be caught during streaming
    }

    async function* runStream(): AsyncGenerator<ChatStreamEvent> {
      try {
        const graphInput: Parameters<CompiledChatAgent["stream"]>[0] = req.resume
          ? (new Command({
              resume: req.resume,
            }) as Parameters<CompiledChatAgent["stream"]>[0])
          : {
              messages: [new HumanMessage(req.message!)],
              locale: req.locale,
            };

        let streamedTokens = false;
        let finalAssistantText = "";
        let latestTurnCount = currentTurnCount + (req.message ? 1 : 0);

        const stream = await options.agent.stream(graphInput, {
          ...config,
          streamMode: ["messages", "updates"],
          signal,
        });

        for await (const [mode, chunk] of stream) {
          if (signal?.aborted) break;
          if (mode === "messages") {
            const [msg, meta] = chunk as [unknown, { langgraph_node?: string }];
            if (meta?.langgraph_node === "assistant") {
              const hasToolCalls =
                typeof msg === "object" &&
                msg !== null &&
                (("tool_calls" in msg &&
                  Array.isArray((msg as { tool_calls?: unknown[] }).tool_calls) &&
                  ((msg as { tool_calls?: unknown[] }).tool_calls?.length ?? 0) >
                    0) ||
                  ("tool_call_chunks" in msg &&
                    Array.isArray(
                      (msg as { tool_call_chunks?: unknown[] }).tool_call_chunks,
                    ) &&
                    ((msg as { tool_call_chunks?: unknown[] }).tool_call_chunks
                      ?.length ?? 0) > 0));
              const delta = extractTextFromMessage(msg);
              if (delta && !hasToolCalls) {
                streamedTokens = true;
                yield { type: "token", delta };
              }
            }
          } else if (mode === "updates" && chunk && typeof chunk === "object") {
            const updateObj = chunk as Record<string, unknown>;

            if (Array.isArray(updateObj.__interrupt__)) {
              for (const item of updateObj.__interrupt__) {
                const value =
                  typeof item === "object" && item !== null && "value" in item
                    ? (item as { value: unknown }).value
                    : item;
                const parsedAction = pendingActionSchema.safeParse(value);
                if (parsedAction.success) {
                  yield {
                    type: "confirmation_required",
                    action: parsedAction.data,
                  };
                }
              }
            }

            const readToolsUpdate = updateObj.run_read_tools as
              | { lastSlots?: BookingSlot[] }
              | undefined;
            if (
              readToolsUpdate?.lastSlots &&
              readToolsUpdate.lastSlots.length > 0
            ) {
              yield {
                type: "slots",
                timezone: "Europe/Prague",
                slots: readToolsUpdate.lastSlots.slice(0, 12),
              };
            }

            const confirmUpdate = updateObj.confirm_action as
              | {
                  lastActionResult?: ActionResultState | null;
                  messages?: BaseMessage[];
                }
              | undefined;
            if (confirmUpdate?.lastActionResult) {
              const r = confirmUpdate.lastActionResult;
              yield {
                type: "action_result",
                kind: r.kind,
                status: r.status,
                message: r.message,
                ...(r.referenceId ? { referenceId: r.referenceId } : {}),
              };
              finalAssistantText = r.message;
            }

            const retrieveUpdate = updateObj.retrieve_context as
              | { turnCount?: number }
              | undefined;
            if (typeof retrieveUpdate?.turnCount === "number") {
              latestTurnCount = retrieveUpdate.turnCount;
            }

            const assistantUpdate = updateObj.assistant as
              | { messages?: BaseMessage[] }
              | undefined;
            if (assistantUpdate?.messages?.length) {
              const lastMsg =
                assistantUpdate.messages[assistantUpdate.messages.length - 1];
              const isToolCall =
                lastMsg instanceof AIMessage &&
                Array.isArray(lastMsg.tool_calls) &&
                lastMsg.tool_calls.length > 0;
              if (!isToolCall) {
                const text = extractTextFromMessage(lastMsg);
                if (text) finalAssistantText = text;
              }
            }
          }
        }

        if (!streamedTokens && finalAssistantText) {
          for (const piece of splitForStreaming(finalAssistantText)) {
            yield { type: "token", delta: piece };
          }
        }

        yield {
          type: "done",
          threadId: req.threadId,
          turnCount: latestTurnCount,
        };
      } catch {
        yield {
          type: "error",
          code: "unavailable",
          message: ERROR_MESSAGES[req.locale].unavailable,
        };
      }
    }

    return { ok: true, stream: runStream() };
  };
}
