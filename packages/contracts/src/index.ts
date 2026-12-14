import { z } from "zod";
import {
  CHAT_MAX_BODY_BYTES,
  CHAT_MAX_MESSAGE_LENGTH,
  CHAT_MAX_TURNS,
  locales,
  MAX_BODY_BYTES,
  slugs,
  type Locale,
  type Slug,
} from "./constants";

export {
  CHAT_MAX_BODY_BYTES,
  CHAT_MAX_MESSAGE_LENGTH,
  CHAT_MAX_TURNS,
  locales,
  MAX_BODY_BYTES,
  slugs,
  type Locale,
  type Slug,
};

export const contactSchema = z
  .object({
    name: z.string().trim().min(2).max(100),
    email: z
      .string()
      .trim()
      .email()
      .max(254)
      .transform((v) => v.toLowerCase()),
    message: z.string().trim().min(10).max(5000),
    locale: z.enum(locales),
    website: z.string().max(200),
    submissionId: z.string().uuid(),
    recaptchaToken: z.string().trim().min(1).max(4096).optional(),
  })
  .strict();

export type ContactRequest = z.infer<typeof contactSchema>;

export interface ContactResponse {
  status:
    | "accepted"
    | "invalid"
    | "unavailable"
    | "limited"
    | "pending"
    | "conflict";
}

export const bookingSlotSchema = z
  .object({
    startIso: z.iso.datetime({ offset: true }),
    endIso: z.iso.datetime({ offset: true }),
    timezone: z.literal("Europe/Prague"),
    label: z.string().trim().min(1).max(120),
  })
  .strict();

export type BookingSlot = z.infer<typeof bookingSlotSchema>;

export const bookingRequestSchema = z
  .object({
    bookingId: z.string().uuid(),
    slotStartIso: z.iso.datetime({ offset: true }),
    slotEndIso: z.iso.datetime({ offset: true }),
    timezone: z.literal("Europe/Prague").default("Europe/Prague"),
    shootType: z.string().trim().min(2).max(80),
    location: z.string().trim().min(2).max(160),
    clientName: z.string().trim().min(2).max(100),
    clientEmail: z
      .string()
      .trim()
      .email()
      .max(254)
      .transform((v) => v.toLowerCase()),
    locale: z.enum(locales),
    notes: z.string().trim().max(1000).default(""),
  })
  .strict();

export type BookingRequest = z.infer<typeof bookingRequestSchema>;

export const bookingConfirmationSchema = z
  .object({
    kind: z.literal("booking"),
    actionId: z.string().uuid(),
    summary: z.string().trim().min(1).max(1000),
    booking: bookingRequestSchema,
  })
  .strict();

export type BookingConfirmation = z.infer<typeof bookingConfirmationSchema>;

export const contactConfirmationSchema = z
  .object({
    kind: z.literal("contact"),
    actionId: z.string().uuid(),
    summary: z.string().trim().min(1).max(1000),
    contact: contactSchema,
  })
  .strict();

export type ContactConfirmation = z.infer<typeof contactConfirmationSchema>;

export const pendingActionSchema = z.discriminatedUnion("kind", [
  bookingConfirmationSchema,
  contactConfirmationSchema,
]);

export type PendingAction = z.infer<typeof pendingActionSchema>;

export const chatResumeSchema = z
  .object({
    actionId: z.string().uuid(),
    decision: z.enum(["approve", "reject"]),
  })
  .strict();

export type ChatResume = z.infer<typeof chatResumeSchema>;

export const chatRequestSchema = z
  .object({
    threadId: z.string().uuid(),
    locale: z.enum(locales),
    message: z
      .string()
      .trim()
      .min(1)
      .max(CHAT_MAX_MESSAGE_LENGTH)
      .optional(),
    resume: chatResumeSchema.optional(),
    recaptchaToken: z.string().trim().min(1).max(4096).optional(),
  })
  .strict()
  .refine((v) => Boolean(v.message) !== Boolean(v.resume), {
    message: "Provide either message or resume, not both",
  });

export type ChatRequest = z.infer<typeof chatRequestSchema>;

export const chatStreamEventSchema = z.discriminatedUnion("type", [
  z
    .object({
      type: z.literal("status"),
      message: z.string().max(200),
    })
    .strict(),
  z
    .object({
      type: z.literal("token"),
      delta: z.string(),
    })
    .strict(),
  z
    .object({
      type: z.literal("slots"),
      timezone: z.literal("Europe/Prague"),
      slots: z.array(bookingSlotSchema).max(40),
    })
    .strict(),
  z
    .object({
      type: z.literal("confirmation_required"),
      action: pendingActionSchema,
    })
    .strict(),
  z
    .object({
      type: z.literal("action_result"),
      kind: z.enum(["booking", "contact"]),
      status: z.enum([
        "created_tentative",
        "submitted",
        "cancelled",
        "conflict",
        "limited",
        "unavailable",
      ]),
      message: z.string().max(1000),
      referenceId: z.string().max(120).optional(),
    })
    .strict(),
  z
    .object({
      type: z.literal("done"),
      threadId: z.string().uuid(),
      turnCount: z.number().int().min(0),
    })
    .strict(),
  z
    .object({
      type: z.literal("error"),
      code: z.enum(["invalid", "limited", "turn_limit", "unavailable"]),
      message: z.string().max(400),
    })
    .strict(),
]);

export type ChatStreamEvent = z.infer<typeof chatStreamEventSchema>;

