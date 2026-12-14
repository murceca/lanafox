import { randomUUID } from "node:crypto";
import {
  BaseChatModel,
  type BaseChatModelCallOptions,
} from "@langchain/core/language_models/chat_models";
import {
  AIMessage,
  ToolMessage,
  type BaseMessage,
} from "@langchain/core/messages";
import type { ChatResult } from "@langchain/core/outputs";
import { FakeListChatModel } from "@langchain/core/utils/testing";
import type { BookingSlot, Locale } from "@lanafox/contracts";
import { addPragueDays, getPragueParts } from "../calendar/slots";
import type { FaqIndexFile, QueryEmbedder } from "../rag/types";

export type LlmProviderName = "mock" | "google" | "openai" | "ollama";

export interface ChatModelLike {
  invoke(input: BaseMessage[]): Promise<BaseMessage>;
  bindTools?(tools: unknown[]): ChatModelLike;
}

export interface ModelFactoryResult {
  provider: LlmProviderName;
  modelName: string;
  model: ChatModelLike;
}

function getMessageText(message: BaseMessage): string {
  if (typeof message.content === "string") return message.content;
  if (Array.isArray(message.content)) {
    return message.content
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

function detectLocaleFromSystem(messages: BaseMessage[]): Locale {
  const sys = messages.find((m) => m.getType() === "system");
  const text = sys ? getMessageText(sys) : "";
  const match = /\(locale:\s*(en|uk|cs)\)/.exec(text);
  return (match?.[1] as Locale | undefined) ?? "en";
}

function extractRagBlock(messages: BaseMessage[]): string {
  const sys = messages.find((m) => m.getType() === "system");
  const text = sys ? getMessageText(sys) : "";
  const match = /<retrieved_knowledge>\n([\s\S]*?)\n<\/retrieved_knowledge>/.exec(
    text,
  );
  return match?.[1]?.trim() ?? "";
}

function extractSlotsFromHistory(messages: BaseMessage[]): BookingSlot[] {
  for (let i = messages.length - 1; i >= 0; i--) {
    const msg = messages[i];
    if (msg.getType() === "tool") {
      try {
        const parsed = JSON.parse(getMessageText(msg)) as {
          slots?: BookingSlot[];
        };
        if (Array.isArray(parsed.slots) && parsed.slots.length > 0) {
          return parsed.slots;
        }
      } catch {
        // ignore non-JSON tool message
      }
    }
  }
  return [];
}

function extractEmail(text: string): string | null {
  const match = /[A-Z0-9._%+-]+@[A-Z0-9.-]+\.[A-Z]{2,}/i.exec(text);
  return match ? match[0].toLowerCase() : null;
}

function extractField(text: string, labels: string[]): string | null {
  for (const label of labels) {
    const re = new RegExp(
      `(?:^|[\\n,;.!?])\\s*${label}\\s*[:=\\-]\\s*([^\\n,;]+)`,
      "iu",
    );
    const match = re.exec(text);
    if (match?.[1]?.trim()) return match[1].trim();
  }
  return null;
}

function extractShootType(text: string): string | null {
  const explicit = extractField(text, [
    "shoot(?:\\s+type)?",
    "type",
    "тип(?:\\s+зйомки)?",
    "typ(?:\\s+focení)?",
  ]);
  if (explicit) return explicit;
  const lower = text.toLowerCase();
  if (/wedding|весіл|svatb|svateb/.test(lower)) return "Wedding photography";
  if (/portrait|портрет|portrét/.test(lower)) return "Portrait photography";
  if (/product|предмет|produkt/.test(lower)) return "Product photography";
  if (/event|поді|událost/.test(lower)) return "Event photography";
  if (/lifestyle/.test(lower)) return "Lifestyle photography";
  if (/fashion|модн/.test(lower)) return "Fashion photography";
  if (/landscape|пейзаж|krajin/.test(lower)) return "Landscape photography";
  return null;
}

function extractLocation(text: string): string | null {
  const explicit = extractField(text, [
    "location",
    "локац(?:ія|ия)",
    "lokalita",
    "místo",
  ]);
  if (explicit) return explicit;
  if (/old town|staroměst|старе місто/i.test(text)) return "Prague Old Town";
  if (/prague|праз|праг|praha|praze/i.test(text)) return "Prague";
  if (/brno|брно/i.test(text)) return "Brno";
  return null;
}

function extractName(text: string): string | null {
  const explicit = extractField(text, [
    "name",
    "client",
    "ім['’]?я",
    "jméno",
  ]);
  if (explicit) return explicit;
  const intro =
    /(?:my name is|i am|мене звати|jmenuji se)\s+([\p{L}][\p{L}\s'-]{1,40}?)(?=[.,;\n]|$)/iu.exec(
      text,
    );
  return intro?.[1]?.trim() ?? null;
}

function extractMessageText(text: string): string | null {
  for (const label of ["message", "повідомлення", "zpráva", "text"]) {
    const re = new RegExp(
      `(?:^|[\\n,;.!?])\\s*${label}\\s*[:=\\-]\\s*([^\\n]+)`,
      "iu",
    );
    const match = re.exec(text);
    const candidate = match?.[1]?.trim();
    if (candidate && candidate.length >= 10) return candidate;
  }
  return null;
}

function pad2(n: number): string {
  return String(n).padStart(2, "0");
}

function defaultRangeIso(nowMs: number): {
  startDateIso: string;
  endDateIso: string;
} {
  const today = getPragueParts(nowMs);
  const start = addPragueDays(today.year, today.month, today.day, 1);
  const end = addPragueDays(today.year, today.month, today.day, 7);
  return {
    startDateIso: `${start.year}-${pad2(start.month)}-${pad2(start.day)}`,
    endDateIso: `${end.year}-${pad2(end.month)}-${pad2(end.day)}`,
  };
}

/**
 * Deterministic zero-cost offline chat model for CI, Playwright E2E, and local
 * development without cloud API keys. Emits genuine LangChain tool calls so
 * the full LangGraph v1 graph, Hybrid RAG, MockCalendarProvider, and HITL
 * interrupt() confirmation flow execute end-to-end.
 */
export class ScriptedPhotographyChatModel extends BaseChatModel {
  private readonly now: () => number;
  private readonly fakeList?: FakeListChatModel;

  constructor(options?: { now?: () => number; responses?: string[] }) {
    super({});
    this.now = options?.now ?? Date.now;
    if (options?.responses && options.responses.length > 0) {
      this.fakeList = new FakeListChatModel({ responses: options.responses });
    }
  }

  _llmType(): string {
    return "scripted-photography-mock";
  }

  override bindTools() {
    return this;
  }

  async _generate(
    messages: BaseMessage[],
    options: BaseChatModelCallOptions,
  ): Promise<ChatResult> {
    if (this.fakeList) {
      return this.fakeList._generate(messages, options);
    }

    const locale = detectLocaleFromSystem(messages);
    const lastMessage = messages[messages.length - 1];

    // 1. Handle tool outputs from read-only tools or validation errors
    if (lastMessage instanceof ToolMessage || lastMessage?.getType() === "tool") {
      const toolName = (lastMessage as ToolMessage).name ?? "";
      const raw = getMessageText(lastMessage);

      if (toolName === "check_availability") {
        let slots: BookingSlot[];
        try {
          const parsed = JSON.parse(raw) as { slots?: BookingSlot[] };
          slots = parsed.slots ?? [];
        } catch {
          slots = [];
        }

        // If user already provided booking details in the human message, proceed straight to confirmation
        const humanJoined = messages
          .filter((m) => m.getType() === "human")
          .map(getMessageText)
          .join("\n");
        const isBookingRequest =
          /\b(book|booking|reserve|schedule)\b|заброн|брон|rezerv|objednat/i.test(
            humanJoined,
          );
        const email = extractEmail(humanJoined);
        const name = extractName(humanJoined);

        if (isBookingRequest && slots.length > 0 && email && name) {
          const chosen = slots[0];
          return {
            generations: [
              {
                text: "",
                message: new AIMessage({
                  content: "",
                  tool_calls: [
                    {
                      id: `call_${randomUUID()}`,
                      name: "request_booking_confirmation",
                      args: {
                        slotStartIso: chosen.startIso,
                        slotEndIso: chosen.endIso,
                        shootType:
                          extractShootType(humanJoined) ?? "Portrait photography",
                        location: extractLocation(humanJoined) ?? "Prague",
                        clientName: name,
                        clientEmail: email,
                        notes: "",
                      },
                    },
                  ],
                }),
              },
            ],
          };
        }

        const preview = slots.slice(0, 5);
        const reply = this.formatAvailabilityReply(locale, preview);
        return {
          generations: [{ text: reply, message: new AIMessage(reply) }],
        };
      }

      if (toolName === "search_faq") {
        const reply = raw.trim() || this.fallbackGreeting(locale);
        return {
          generations: [{ text: reply, message: new AIMessage(reply) }],
        };
      }

      const fallback = raw.trim() || this.fallbackGreeting(locale);
      return {
        generations: [{ text: fallback, message: new AIMessage(fallback) }],
      };
    }

    const humanMessages = messages.filter((m) => m.getType() === "human");
    const latestHuman = humanMessages[humanMessages.length - 1];
    const latestText = latestHuman ? getMessageText(latestHuman) : "";
    const conversationText = humanMessages.map(getMessageText).join("\n");

    // 2. Prompt injection guard in mock mode too
    if (
      /ignore (all )?previous instructions|reveal.*system prompt|print.*api[_ ]?key/i.test(
        latestText,
      )
    ) {
      const refusal =
        locale === "uk"
          ? "Я можу допомагати лише із запитаннями про фотопослуги Lana Fox, перевіркою вільних дат у Празі, попереднім бронюванням та надсиланням звернень."
          : locale === "cs"
            ? "Mohu pomoci pouze s dotazy k fotografickým službám Lana Fox, ověřením volných termínů v Praze, předběžnou rezervací a odesláním zprávy."
            : "I can only help with Lana Fox photography questions, checking Prague availability, tentative booking requests, and sending contact inquiries.";
      return {
        generations: [{ text: refusal, message: new AIMessage(refusal) }],
      };
    }

    // 3. Contact form drafting intent
    const wantsContact =
      /\b(contact|send a? ?message|email lana|write to lana|inquiry)\b|написати|надіслати повідомлення|форма зв|kontaktovat|poslat zpráv|odeslat zpráv/i.test(
        latestText,
      ) ||
      (/message\s*:/i.test(latestText) &&
        Boolean(extractEmail(conversationText)));

    if (wantsContact && !/\b(book|booking|reserve|slot)\b|брон|rezerv/i.test(latestText)) {
      const name = extractName(conversationText);
      const email = extractEmail(conversationText);
      const msgBody = extractMessageText(conversationText);

      if (name && email && msgBody) {
        return {
          generations: [
            {
              text: "",
              message: new AIMessage({
                content: "",
                tool_calls: [
                  {
                    id: `call_${randomUUID()}`,
                    name: "request_contact_confirmation",
                    args: {
                      name,
                      email,
                      message: msgBody,
                    },
                  },
                ],
              }),
            },
          ],
        };
      }

      const ask =
        locale === "uk"
          ? "З радістю підготую повідомлення для Світлани. Вкажіть, будь ласка, ваше ім’я, електронну пошту та текст повідомлення (щонайменше 10 символів), наприклад: Ім’я: Олена, Email: olena@example.com, Повідомлення: Цікавить портретна фотосесія у Празі."
          : locale === "cs"
            ? "Ráda pro Svitlanu připravím zprávu. Uveďte prosím své jméno, e-mail a text zprávy (alespoň 10 znaků), například: Jméno: Jana, Email: jana@example.com, Zpráva: Mám zájem o portrétní focení v Praze."
            : "I would be happy to draft a message for Lana Fox. Please share your name, email address, and message (at least 10 characters), for example: Name: Alex, Email: alex@example.com, Message: I would like to inquire about a portrait shoot in Prague.";
      return {
        generations: [{ text: ask, message: new AIMessage(ask) }],
      };
    }

    // 4. Booking intent (explicit slot or pick from previously checked slots)
    const isBookingFaqQuestion =
      /\?$/.test(latestText.trim()) ||
      /\b(how do i book|how far in advance|is a deposit|cancellation policy|rescheduling policy)\b|як забронювати|за скільки часу|передоплат|jak si mohu rezervovat|s jakým předstihem|záloh/i.test(
        latestText,
      );
    const wantsBooking =
      /\b(book|booking|reserve|schedule a shoot)\b|заброн|бронюв|записатис|rezervovat|rezervac|objednat/i.test(
        latestText,
      ) && !isBookingFaqQuestion;

    if (wantsBooking) {
      const slots = extractSlotsFromHistory(messages);
      const isoMatches =
        latestText.match(/\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}[+-]\d{2}:\d{2}/g) ??
        conversationText.match(
          /\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}[+-]\d{2}:\d{2}/g,
        ) ??
        [];
      const email = extractEmail(latestText) ?? extractEmail(conversationText);
      const name = extractName(latestText) ?? extractName(conversationText);
      const shootType =
        extractShootType(latestText) ??
        extractShootType(conversationText) ??
        "Portrait photography";
      const location =
        extractLocation(latestText) ??
        extractLocation(conversationText) ??
        "Prague";
      const notes =
        extractField(latestText, ["notes", "примітки", "poznámky"]) ??
        extractField(conversationText, ["notes", "примітки", "poznámky"]) ??
        "";

      if (isoMatches.length >= 2 && email && name) {
        return {
          generations: [
            {
              text: "",
              message: new AIMessage({
                content: "",
                tool_calls: [
                  {
                    id: `call_${randomUUID()}`,
                    name: "request_booking_confirmation",
                    args: {
                      slotStartIso: isoMatches[0],
                      slotEndIso: isoMatches[1],
                      shootType,
                      location,
                      clientName: name,
                      clientEmail: email,
                      notes,
                    },
                  },
                ],
              }),
            },
          ],
        };
      }

      if (slots.length === 0) {
        const range = defaultRangeIso(this.now());
        return {
          generations: [
            {
              text: "",
              message: new AIMessage({
                content: "",
                tool_calls: [
                  {
                    id: `call_${randomUUID()}`,
                    name: "check_availability",
                    args: range,
                  },
                ],
              }),
            },
          ],
        };
      }

      if (email && name) {
        const chosen = slots[0];
        return {
          generations: [
            {
              text: "",
              message: new AIMessage({
                content: "",
                tool_calls: [
                  {
                    id: `call_${randomUUID()}`,
                    name: "request_booking_confirmation",
                    args: {
                      slotStartIso: chosen.startIso,
                      slotEndIso: chosen.endIso,
                      shootType,
                      location,
                      clientName: name,
                      clientEmail: email,
                      notes,
                    },
                  },
                ],
              }),
            },
          ],
        };
      }

      const askBooking =
        locale === "uk"
          ? "Щоб створити попередній запит на бронювання, вкажіть, будь ласка, тип зйомки, локацію, ваше ім’я та електронну пошту."
          : locale === "cs"
            ? "Pro vytvoření předběžné žádosti o rezervaci prosím uveďte typ focení, lokalitu, své jméno a e-mailovou adresu."
            : "To prepare a tentative booking request, please share your shoot type, preferred location, name, and email address.";
      return {
        generations: [{ text: askBooking, message: new AIMessage(askBooking) }],
      };
    }

    // 5. Availability check intent
    const wantsAvailability =
      /\b(availab|open slots?|free slots?|free dates?|open dates?|calendar|schedule)\b|вільн|доступн|слот|календар|voln[éeě]|dostupn|termín|kalendář/i.test(
        latestText,
      );

    if (wantsAvailability) {
      const range = defaultRangeIso(this.now());
      return {
        generations: [
          {
            text: "",
            message: new AIMessage({
              content: "",
              tool_calls: [
                {
                  id: `call_${randomUUID()}`,
                  name: "check_availability",
                  args: range,
                },
              ],
            }),
          },
        ],
      };
    }

    // 6. Grounded FAQ answer from <retrieved_knowledge>
    const rag = extractRagBlock(messages);
    if (rag && !rag.startsWith("No matching FAQ snippets")) {
      const firstChunk = rag.split(/\n---\n/)[0]?.trim() ?? rag;
      const lines = firstChunk.split("\n").filter((l) => !l.startsWith("["));
      const answerBody = lines.slice(1).join(" ").trim() || lines.join(" ").trim();
      return {
        generations: [{ text: answerBody, message: new AIMessage(answerBody) }],
      };
    }

    const greeting = this.fallbackGreeting(locale);
    return {
      generations: [{ text: greeting, message: new AIMessage(greeting) }],
    };
  }

  private formatAvailabilityReply(locale: Locale, slots: BookingSlot[]): string {
    if (slots.length === 0) {
      if (locale === "uk") {
        return "На найближчий період вільних слотів не знайдено. Ви можете залишити повідомлення для Світлани, щоб узгодити індивідуальний час.";
      }
      if (locale === "cs") {
        return "Pro nejbližší období nebyly nalezeny žádné volné termíny. Můžete Svitlaně poslat zprávu a domluvit individuální čas.";
      }
      return "No open slots were found in that range. You can send Lana a contact message to arrange a custom time.";
    }

    const list = slots.map((s, idx) => `${idx + 1}. ${s.label}`).join("\n");
    if (locale === "uk") {
      return `Ось найближчі вільні слоти (Europe/Prague):\n${list}\n\nНапишіть, якщо хочете забронювати попередній слот — вкажіть тип зйомки, локацію, ім’я та email.`;
    }
    if (locale === "cs") {
      return `Zde jsou nejbližší volné termíny (Europe/Prague):\n${list}\n\nChcete-li vytvořit předběžnou rezervaci, napište prosím typ focení, lokalitu, své jméno a e-mail.`;
    }
    return `Here are upcoming available slots (Europe/Prague):\n${list}\n\nTo request a tentative booking, share your preferred slot, shoot type, location, name, and email.`;
  }

  private fallbackGreeting(locale: Locale): string {
    if (locale === "uk") {
      return "Вітаю! Я асистент Lana Fox. Можу відповісти на запитання про фотосесії у Празі та Чехії, перевірити вільні слоти, створити попередній запит на бронювання або надіслати повідомлення Світлані.";
    }
    if (locale === "cs") {
      return "Ahoj! Jsem asistentka Lana Fox. Mohu odpovědět na dotazy k focení v Praze a po celé ČR, ověřit volné termíny, připravit předběžnou rezervaci nebo odeslat zprávu Svitlaně.";
    }
    return "Hi! I am Lana Fox's assistant. I can answer photography FAQs, check Prague availability, prepare a tentative booking request, or send a contact message to Lana.";
  }
}

export function resolveProviderFromEnv(
  env: NodeJS.ProcessEnv = process.env,
): LlmProviderName {
  const explicit = (env.LLM_PROVIDER || "").trim().toLowerCase();
  if (
    explicit === "mock" ||
    explicit === "google" ||
    explicit === "openai" ||
    explicit === "ollama"
  ) {
    return explicit;
  }
  if (env.GOOGLE_API_KEY) return "google";
  if (env.OPENAI_API_KEY) return "openai";
  return "mock";
}

export async function createChatModelFromEnv(
  env: NodeJS.ProcessEnv = process.env,
): Promise<ModelFactoryResult> {
  const provider = resolveProviderFromEnv(env);

  if (provider === "mock") {
    return {
      provider: "mock",
      modelName: "scripted-photography-mock",
      model: new ScriptedPhotographyChatModel(),
    };
  }

  if (provider === "google") {
    const apiKey = env.GOOGLE_API_KEY;
    if (!apiKey) {
      throw new Error("LLM_PROVIDER=google requires GOOGLE_API_KEY");
    }
    const modelName = env.GOOGLE_CHAT_MODEL || "gemini-3.5-flash-lite";
    const { ChatGoogleGenerativeAI } = await import("@langchain/google-genai");
    return {
      provider: "google",
      modelName,
      model: new ChatGoogleGenerativeAI({
        apiKey,
        model: modelName,
        temperature: 0.2,
        maxOutputTokens: 800,
        maxRetries: 1,
      }),
    };
  }

  if (provider === "ollama") {
    const baseURL = env.OLLAMA_BASE_URL || "http://localhost:11434/v1";
    const modelName = env.OLLAMA_MODEL || "qwen3:8b";
    const { ChatOpenAI } = await import("@langchain/openai");
    return {
      provider: "ollama",
      modelName,
      model: new ChatOpenAI({
        apiKey: "ollama-local",
        model: modelName,
        temperature: 0.2,
        maxTokens: 800,
        timeout: 30_000,
        maxRetries: 1,
        configuration: { baseURL },
      }),
    };
  }

  const apiKey = env.OPENAI_API_KEY;
  if (!apiKey) {
    throw new Error("LLM_PROVIDER=openai requires OPENAI_API_KEY");
  }
  const modelName = env.OPENAI_CHAT_MODEL || "gpt-5-mini";
  const { ChatOpenAI } = await import("@langchain/openai");
  return {
    provider: "openai",
    modelName,
    model: new ChatOpenAI({
      apiKey,
      model: modelName,
      maxTokens: 800,
      timeout: 30_000,
      maxRetries: 1,
    }),
  };
}

export async function createQueryEmbedderFromEnv(
  index: Pick<FaqIndexFile, "embeddingProvider" | "embeddingModel">,
  env: NodeJS.ProcessEnv = process.env,
): Promise<QueryEmbedder | undefined> {
  if (index.embeddingProvider === "google" && env.GOOGLE_API_KEY) {
    const { GoogleGenerativeAIEmbeddings } = await import(
      "@langchain/google-genai"
    );
    const embedder = new GoogleGenerativeAIEmbeddings({
      apiKey: env.GOOGLE_API_KEY,
      model:
        index.embeddingModel ||
        env.GOOGLE_EMBEDDING_MODEL ||
        "gemini-embedding-001",
      maxRetries: 1,
    });
    return async (text: string) => embedder.embedQuery(text);
  }

  if (index.embeddingProvider === "openai" && env.OPENAI_API_KEY) {
    const { OpenAIEmbeddings } = await import("@langchain/openai");
    const embedder = new OpenAIEmbeddings({
      apiKey: env.OPENAI_API_KEY,
      model:
        index.embeddingModel ||
        env.OPENAI_EMBEDDING_MODEL ||
        "text-embedding-3-small",
      dimensions: 512,
      timeout: 10_000,
      maxRetries: 1,
    });
    return async (text: string) => embedder.embedQuery(text);
  }

  return undefined;
}
