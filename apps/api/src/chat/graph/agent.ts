import { randomUUID } from "node:crypto";
import {
  AIMessage,
  SystemMessage,
  ToolMessage,
  type BaseMessage,
} from "@langchain/core/messages";
import type { RunnableConfig } from "@langchain/core/runnables";
import { tool } from "@langchain/core/tools";
import {
  END,
  interrupt,
  MemorySaver,
  START,
  StateGraph,
  type BaseCheckpointSaver,
} from "@langchain/langgraph";
import {
  bookingRequestSchema,
  contactSchema,
  locales,
  type BookingSlot,
  type ChatResume,
  type Locale,
  type PendingAction,
} from "@lanafox/contracts";
import { z } from "zod";
import type { Result as ContactResult } from "../../contact";
import {
  formatPragueIsoWithOffset,
  formatSlotLabel,
  PRAGUE_TIMEZONE,
} from "../calendar/slots";
import type { CalendarProvider } from "../calendar/types";
import type { ChatModelLike } from "../llm/model-factory";
import type { HybridFaqRetriever } from "../rag/retriever";
import { buildSystemPrompt, CHAT_COPY } from "./prompts";
import { ChatAgentState, type ActionResultState } from "./state";

const MAX_TOOL_ROUNDS = 3;
const MAX_HISTORY_MESSAGES = 16;
const MAX_RAG_CONTEXT_CHARS = 4000;

export interface ChatAgentDeps {
  model: ChatModelLike;
  retriever: HybridFaqRetriever;
  calendar: CalendarProvider;
  submitContact: (raw: string, clientIp?: string) => Promise<ContactResult>;
  consumeBookingQuota?: (clientIp?: string) => Promise<boolean>;
  checkpointer?: BaseCheckpointSaver;
  now?: () => number;
}

function getMessageText(message: BaseMessage): string {
  if (typeof message.content === "string") return message.content;
  if (Array.isArray(message.content)) {
    return message.content
      .map((p) => {
        if (typeof p === "string") return p;
        if (
          typeof p === "object" &&
          p !== null &&
          "text" in p &&
          typeof (p as { text?: unknown }).text === "string"
        ) {
          return (p as { text: string }).text;
        }
        return "";
      })
      .join("");
  }
  return "";
}

const searchFaqInputSchema = z.object({
  query: z.string().trim().min(2).max(300),
  locale: z.enum(locales).optional(),
});

const checkAvailabilityInputSchema = z.object({
  startDateIso: z.string().trim().min(8).max(40),
  endDateIso: z.string().trim().min(8).max(40),
  durationMinutes: z.number().int().min(30).max(360).optional(),
});

const bookingToolInputSchema = z.object({
  slotStartIso: z.iso.datetime({ offset: true }),
  slotEndIso: z.iso.datetime({ offset: true }),
  shootType: z.string().trim().min(2).max(80),
  location: z.string().trim().min(2).max(160),
  clientName: z.string().trim().min(2).max(100),
  clientEmail: z.string().trim().email().max(254),
  notes: z.string().trim().max(1000).optional().default(""),
});

const contactToolInputSchema = z.object({
  name: z.string().trim().min(2).max(100),
  email: z.string().trim().email().max(254),
  message: z.string().trim().min(10).max(5000),
});

function formatBookingSummary(
  locale: Locale,
  slotLabel: string,
  booking: z.infer<typeof bookingRequestSchema>,
): string {
  const c = CHAT_COPY[locale];
  const lines = [
    c.bookingSummaryHeader,
    `• ${c.slotLabel}: ${slotLabel}`,
    `• ${c.shootTypeLabel}: ${booking.shootType}`,
    `• ${c.locationLabel}: ${booking.location}`,
    `• ${c.nameLabel}: ${booking.clientName}`,
    `• ${c.emailLabel}: ${booking.clientEmail}`,
  ];
  if (booking.notes) {
    lines.push(`• ${c.notesLabel}: ${booking.notes}`);
  }
  lines.push(c.bookingTentativeNote);
  return lines.join("\n");
}

function formatContactSummary(
  locale: Locale,
  contact: z.infer<typeof contactSchema>,
): string {
  const c = CHAT_COPY[locale];
  return [
    c.contactSummaryHeader,
    `• ${c.nameLabel}: ${contact.name}`,
    `• ${c.emailLabel}: ${contact.email}`,
    `• ${c.messageLabel}: ${contact.message}`,
  ].join("\n");
}

export function createChatAgent(deps: ChatAgentDeps) {
  const now = deps.now ?? Date.now;
  const checkpointer = deps.checkpointer ?? new MemorySaver();

  const searchFaqTool = tool(
    async ({ query, locale }) => {
      const targetLocale = locale ?? "en";
      const chunks = await deps.retriever.search(query, targetLocale, 4);
      if (chunks.length === 0) return "No matching FAQ entries found.";
      return chunks
        .map((c) => `[${c.document.source}] ${c.document.text}`)
        .join("\n---\n");
    },
    {
      name: "search_faq",
      description:
        "Search Lana Fox's official trilingual FAQ, home page, and policies.",
      schema: searchFaqInputSchema,
    },
  );

  const checkAvailabilityTool = tool(
    async ({ startDateIso, endDateIso, durationMinutes }) => {
      const slots = await deps.calendar.getAvailableSlots({
        startDateIso,
        endDateIso,
        durationMinutes,
      });
      return JSON.stringify({ timezone: PRAGUE_TIMEZONE, slots });
    },
    {
      name: "check_availability",
      description:
        "Check live open photosession slots in Europe/Prague between startDateIso and endDateIso (YYYY-MM-DD).",
      schema: checkAvailabilityInputSchema,
    },
  );

  const requestBookingConfirmationTool = tool(
    async () => "Pending user confirmation.",
    {
      name: "request_booking_confirmation",
      description:
        "Prepare a tentative photoshoot booking request for explicit user confirmation. Never confirms without user approval.",
      schema: bookingToolInputSchema,
    },
  );

  const requestContactConfirmationTool = tool(
    async () => "Pending user confirmation.",
    {
      name: "request_contact_confirmation",
      description:
        "Prepare a contact inquiry message to Lana Fox for explicit user confirmation before sending.",
      schema: contactToolInputSchema,
    },
  );

  const allTools = [
    searchFaqTool,
    checkAvailabilityTool,
    requestBookingConfirmationTool,
    requestContactConfirmationTool,
  ];

  const modelWithTools =
    typeof deps.model.bindTools === "function"
      ? deps.model.bindTools(allTools)
      : deps.model;

  const graph = new StateGraph(ChatAgentState)
    .addNode("retrieve_context", async (state) => {
      const humanMessages = state.messages.filter((m) => m.getType() === "human");
      const latestHuman = humanMessages[humanMessages.length - 1];
      const query = latestHuman ? getMessageText(latestHuman) : "";

      let ragContext = "";
      if (query.trim().length > 0) {
        const chunks = await deps.retriever.search(query, state.locale, 4);
        ragContext = chunks
          .map((c) => `[${c.document.source}:${c.document.locale}]\n${c.document.text}`)
          .join("\n---\n")
          .slice(0, MAX_RAG_CONTEXT_CHARS);
      }

      return {
        ragContext,
        turnCount: state.turnCount + 1,
        toolRounds: 0,
        lastSlots: [],
        pendingAction: null,
        lastActionResult: null,
      };
    })
    .addNode("assistant", async (state) => {
      const systemPrompt = buildSystemPrompt({
        locale: state.locale,
        currentPragueDateIso: formatPragueIsoWithOffset(now()),
        ragContext: state.ragContext,
      });

      const recentMessages = state.messages.slice(-MAX_HISTORY_MESSAGES);
      const response = await modelWithTools.invoke([
        new SystemMessage(systemPrompt),
        ...recentMessages,
      ]);

      return {
        messages: [response],
      };
    })
    .addNode("run_read_tools", async (state) => {
      const last = state.messages[state.messages.length - 1];
      const toolCalls =
        last instanceof AIMessage && Array.isArray(last.tool_calls)
          ? last.tool_calls
          : [];

      const toolMessages: ToolMessage[] = [];
      let latestSlots: BookingSlot[] = state.lastSlots;

      for (const call of toolCalls) {
        const callId = call.id || `call_${randomUUID()}`;
        if (call.name === "search_faq") {
          const parsed = searchFaqInputSchema.safeParse(call.args);
          if (!parsed.success) {
            toolMessages.push(
              new ToolMessage({
                tool_call_id: callId,
                name: "search_faq",
                content: "Invalid search query.",
              }),
            );
            continue;
          }
          const chunks = await deps.retriever.search(
            parsed.data.query,
            parsed.data.locale ?? state.locale,
            4,
          );
          const content =
            chunks.length > 0
              ? chunks
                  .map((c) => `[${c.document.source}] ${c.document.text}`)
                  .join("\n---\n")
              : "No matching FAQ entries found.";
          toolMessages.push(
            new ToolMessage({
              tool_call_id: callId,
              name: "search_faq",
              content,
            }),
          );
        } else if (call.name === "check_availability") {
          const parsed = checkAvailabilityInputSchema.safeParse(call.args);
          if (!parsed.success) {
            toolMessages.push(
              new ToolMessage({
                tool_call_id: callId,
                name: "check_availability",
                content: JSON.stringify({
                  error: "Invalid date range. Use YYYY-MM-DD.",
                }),
              }),
            );
            continue;
          }
          try {
            const slots = await deps.calendar.getAvailableSlots({
              startDateIso: parsed.data.startDateIso,
              endDateIso: parsed.data.endDateIso,
              durationMinutes: parsed.data.durationMinutes,
              locale: state.locale,
            });
            latestSlots = slots;
            toolMessages.push(
              new ToolMessage({
                tool_call_id: callId,
                name: "check_availability",
                content: JSON.stringify({
                  timezone: PRAGUE_TIMEZONE,
                  slots,
                }),
              }),
            );
          } catch {
            toolMessages.push(
              new ToolMessage({
                tool_call_id: callId,
                name: "check_availability",
                content: JSON.stringify({
                  error: "Calendar service temporarily unavailable.",
                }),
              }),
            );
          }
        } else {
          toolMessages.push(
            new ToolMessage({
              tool_call_id: callId,
              name: call.name || "unknown_tool",
              content: "Unsupported tool call.",
            }),
          );
        }
      }

      return {
        messages: toolMessages,
        toolRounds: state.toolRounds + 1,
        lastSlots: latestSlots,
      };
    })
    .addNode("prepare_action", async (state) => {
      const last = state.messages[state.messages.length - 1];
      const toolCalls =
        last instanceof AIMessage && Array.isArray(last.tool_calls)
          ? last.tool_calls
          : [];
      const actionCall = toolCalls.find(
        (c) =>
          c.name === "request_booking_confirmation" ||
          c.name === "request_contact_confirmation",
      );

      if (!actionCall) {
        return { pendingAction: null };
      }

      const callId = actionCall.id || `call_${randomUUID()}`;
      const secondaryToolMessages: ToolMessage[] = toolCalls
        .filter((c) => c !== actionCall)
        .map(
          (c) =>
            new ToolMessage({
              tool_call_id: c.id || `call_${randomUUID()}`,
              name: c.name || "unknown_tool",
              content:
                "Deferred: only one confirmation action can be prepared per turn.",
            }),
        );

      if (actionCall.name === "request_booking_confirmation") {
        const parsedInput = bookingToolInputSchema.safeParse(actionCall.args);
        if (!parsedInput.success) {
          return {
            messages: [
              ...secondaryToolMessages,
              new ToolMessage({
                tool_call_id: callId,
                name: actionCall.name,
                content:
                  "Validation failed: please provide valid slotStartIso, slotEndIso, shootType, location, clientName, and clientEmail.",
              }),
            ],
            toolRounds: state.toolRounds + 1,
            pendingAction: null,
          };
        }

        const bookingCandidate = bookingRequestSchema.safeParse({
          bookingId: randomUUID(),
          slotStartIso: parsedInput.data.slotStartIso,
          slotEndIso: parsedInput.data.slotEndIso,
          timezone: PRAGUE_TIMEZONE,
          shootType: parsedInput.data.shootType,
          location: parsedInput.data.location,
          clientName: parsedInput.data.clientName,
          clientEmail: parsedInput.data.clientEmail,
          locale: state.locale,
          notes: parsedInput.data.notes ?? "",
        });

        if (!bookingCandidate.success) {
          return {
            messages: [
              ...secondaryToolMessages,
              new ToolMessage({
                tool_call_id: callId,
                name: actionCall.name,
                content: "Booking request failed schema validation.",
              }),
            ],
            toolRounds: state.toolRounds + 1,
            pendingAction: null,
          };
        }

        const slotLabel = formatSlotLabel(
          Date.parse(bookingCandidate.data.slotStartIso),
          Date.parse(bookingCandidate.data.slotEndIso),
          state.locale,
        );

        const pendingAction: PendingAction = {
          kind: "booking",
          actionId: randomUUID(),
          summary: formatBookingSummary(
            state.locale,
            slotLabel,
            bookingCandidate.data,
          ),
          booking: bookingCandidate.data,
        };

        return {
          ...(secondaryToolMessages.length > 0
            ? { messages: secondaryToolMessages }
            : {}),
          pendingAction,
        };
      }

      const parsedInput = contactToolInputSchema.safeParse(actionCall.args);
      if (!parsedInput.success) {
        return {
          messages: [
            ...secondaryToolMessages,
            new ToolMessage({
              tool_call_id: callId,
              name: actionCall.name,
              content:
                "Validation failed: name (min 2 chars), valid email, and message (min 10 chars) are required.",
            }),
          ],
          toolRounds: state.toolRounds + 1,
          pendingAction: null,
        };
      }

      const contactCandidate = contactSchema.safeParse({
        name: parsedInput.data.name,
        email: parsedInput.data.email,
        message: parsedInput.data.message,
        locale: state.locale,
        website: "",
        submissionId: randomUUID(),
      });

      if (!contactCandidate.success) {
        return {
          messages: [
            ...secondaryToolMessages,
            new ToolMessage({
              tool_call_id: callId,
              name: actionCall.name,
              content: "Contact message failed schema validation.",
            }),
          ],
          toolRounds: state.toolRounds + 1,
          pendingAction: null,
        };
      }

      const pendingAction: PendingAction = {
        kind: "contact",
        actionId: randomUUID(),
        summary: formatContactSummary(state.locale, contactCandidate.data),
        contact: contactCandidate.data,
      };

      return {
        ...(secondaryToolMessages.length > 0
          ? { messages: secondaryToolMessages }
          : {}),
        pendingAction,
      };
    })
    .addNode("confirm_action", async (state, config?: RunnableConfig) => {
      const pendingAction = state.pendingAction;
      if (!pendingAction) {
        return {};
      }

      const runtimeClientIp =
        typeof config?.configurable?.client_ip === "string"
          ? config.configurable.client_ip
          : undefined;

      const last = state.messages[state.messages.length - 1];
      const toolCalls =
        last instanceof AIMessage && Array.isArray(last.tool_calls)
          ? last.tool_calls
          : [];
      const actionCall = toolCalls.find(
        (c) =>
          c.name === "request_booking_confirmation" ||
          c.name === "request_contact_confirmation",
      );
      const callId = actionCall?.id || `call_${pendingAction.actionId}`;
      const toolName =
        actionCall?.name ||
        (pendingAction.kind === "booking"
          ? "request_booking_confirmation"
          : "request_contact_confirmation");
      const copy = CHAT_COPY[state.locale];

      // Pause execution via LangGraph v1 interrupt() until user explicitly confirms or cancels
      const resumeValue = interrupt<PendingAction, ChatResume>(pendingAction);

      const approved =
        resumeValue?.decision === "approve" &&
        resumeValue?.actionId === pendingAction.actionId;

      if (!approved) {
        const cancelledMsg =
          pendingAction.kind === "booking"
            ? copy.bookingCancelled
            : copy.contactCancelled;
        const result: ActionResultState = {
          kind: pendingAction.kind,
          status: "cancelled",
          message: cancelledMsg,
        };
        return {
          messages: [
            new ToolMessage({
              tool_call_id: callId,
              name: toolName,
              content: JSON.stringify(result),
            }),
            new AIMessage(cancelledMsg),
          ],
          pendingAction: null,
          lastActionResult: result,
        };
      }

      if (pendingAction.kind === "booking") {
        if (deps.consumeBookingQuota) {
          let allowed: boolean;
          try {
            allowed = await deps.consumeBookingQuota(runtimeClientIp);
          } catch {
            const result: ActionResultState = {
              kind: "booking",
              status: "unavailable",
              message: copy.bookingUnavailable,
            };
            return {
              messages: [
                new ToolMessage({
                  tool_call_id: callId,
                  name: toolName,
                  content: JSON.stringify(result),
                }),
                new AIMessage(result.message),
              ],
              pendingAction: null,
              lastActionResult: result,
            };
          }
          if (!allowed) {
            const result: ActionResultState = {
              kind: "booking",
              status: "limited",
              message: copy.bookingLimited,
            };
            return {
              messages: [
                new ToolMessage({
                  tool_call_id: callId,
                  name: toolName,
                  content: JSON.stringify(result),
                }),
                new AIMessage(result.message),
              ],
              pendingAction: null,
              lastActionResult: result,
            };
          }
        }

        const bookingRes = await deps.calendar.createBooking(
          pendingAction.booking,
        );
        const slotLabel =
          bookingRes.slot?.label ??
          formatSlotLabel(
            Date.parse(pendingAction.booking.slotStartIso),
            Date.parse(pendingAction.booking.slotEndIso),
            state.locale,
          );

        let result: ActionResultState;
        if (bookingRes.status === "created_tentative") {
          const refId = bookingRes.eventId || pendingAction.booking.bookingId;
          result = {
            kind: "booking",
            status: "created_tentative",
            message: copy.bookingCreated(slotLabel, refId),
            referenceId: refId,
          };
        } else if (bookingRes.status === "conflict") {
          result = {
            kind: "booking",
            status: "conflict",
            message: copy.bookingConflict,
          };
        } else {
          result = {
            kind: "booking",
            status: "unavailable",
            message: copy.bookingUnavailable,
          };
        }

        return {
          messages: [
            new ToolMessage({
              tool_call_id: callId,
              name: toolName,
              content: JSON.stringify(result),
            }),
            new AIMessage(result.message),
          ],
          pendingAction: null,
          lastActionResult: result,
        };
      }

      // Approved contact form submission via existing @lanafox/api contact service
      const contactRes = await deps.submitContact(
        JSON.stringify(pendingAction.contact),
        runtimeClientIp,
      );

      let result: ActionResultState;
      if (contactRes.status === 202 && contactRes.body.status === "accepted") {
        result = {
          kind: "contact",
          status: "submitted",
          message: copy.contactSubmitted,
          referenceId: pendingAction.contact.submissionId,
        };
      } else if (contactRes.status === 429) {
        result = {
          kind: "contact",
          status: "limited",
          message: copy.contactLimited,
        };
      } else if (contactRes.status === 409) {
        result = {
          kind: "contact",
          status: "conflict",
          message: copy.contactConflict,
        };
      } else {
        result = {
          kind: "contact",
          status: "unavailable",
          message: copy.contactUnavailable,
        };
      }

      return {
        messages: [
          new ToolMessage({
            tool_call_id: callId,
            name: toolName,
            content: JSON.stringify(result),
          }),
          new AIMessage(result.message),
        ],
        pendingAction: null,
        lastActionResult: result,
      };
    })
    .addEdge(START, "retrieve_context")
    .addEdge("retrieve_context", "assistant")
    .addConditionalEdges("assistant", (state) => {
      const last = state.messages[state.messages.length - 1];
      const toolCalls =
        last instanceof AIMessage && Array.isArray(last.tool_calls)
          ? last.tool_calls
          : [];
      if (toolCalls.length === 0 || state.toolRounds >= MAX_TOOL_ROUNDS) {
        return END;
      }
      const needsConfirmation = toolCalls.some(
        (c) =>
          c.name === "request_booking_confirmation" ||
          c.name === "request_contact_confirmation",
      );
      return needsConfirmation ? "prepare_action" : "run_read_tools";
    })
    .addEdge("run_read_tools", "assistant")
    .addConditionalEdges("prepare_action", (state) => {
      if (state.pendingAction) {
        return "confirm_action";
      }
      return state.toolRounds < MAX_TOOL_ROUNDS ? "assistant" : END;
    })
    .addEdge("confirm_action", END);

  return graph.compile({ checkpointer });
}

export type CompiledChatAgent = ReturnType<typeof createChatAgent>;
