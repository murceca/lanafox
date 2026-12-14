import { MessagesValue, StateSchema } from "@langchain/langgraph";
import {
  bookingSlotSchema,
  locales,
  pendingActionSchema,
} from "@lanafox/contracts";
import { z } from "zod";

export const actionResultStateSchema = z
  .object({
    kind: z.enum(["booking", "contact"]),
    status: z.enum([
      "created_tentative",
      "submitted",
      "cancelled",
      "conflict",
      "limited",
      "unavailable",
    ]),
    message: z.string(),
    referenceId: z.string().optional(),
  })
  .strict();

export type ActionResultState = z.infer<typeof actionResultStateSchema>;

export const ChatAgentState = new StateSchema({
  messages: MessagesValue,
  locale: z.enum(locales),
  ragContext: z.string().default(""),
  turnCount: z.number().int().min(0).default(0),
  toolRounds: z.number().int().min(0).default(0),
  lastSlots: z.array(bookingSlotSchema).default([]),
  pendingAction: pendingActionSchema.nullable().default(null),
  lastActionResult: actionResultStateSchema.nullable().default(null),
});
