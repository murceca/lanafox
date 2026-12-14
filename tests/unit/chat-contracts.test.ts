import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import test from "node:test";
import {
  bookingConfirmationSchema,
  bookingRequestSchema,
  bookingSlotSchema,
  CHAT_MAX_MESSAGE_LENGTH,
  chatRequestSchema,
  chatStreamEventSchema,
  contactConfirmationSchema,
} from "@lanafox/contracts";

test("chatRequestSchema accepts message or resume across en, uk, cs and rejects both/neither", () => {
  const threadId = randomUUID();
  const actionId = randomUUID();

  for (const locale of ["en", "uk", "cs"] as const) {
    const msg = chatRequestSchema.parse({
      threadId,
      locale,
      message: "  Do you provide RAW files?  ",
    });
    assert.equal(msg.locale, locale);
    assert.equal(msg.message, "Do you provide RAW files?");

    const res = chatRequestSchema.parse({
      threadId,
      locale,
      resume: { actionId, decision: "approve" },
    });
    assert.equal(res.resume?.decision, "approve");
  }

  assert.equal(
    chatRequestSchema.safeParse({ threadId, locale: "en" }).success,
    false,
  );
  assert.equal(
    chatRequestSchema.safeParse({
      threadId,
      locale: "en",
      message: "Hi",
      resume: { actionId, decision: "approve" },
    }).success,
    false,
  );
  assert.equal(
    chatRequestSchema.safeParse({
      threadId,
      locale: "en",
      message: "a".repeat(CHAT_MAX_MESSAGE_LENGTH + 1),
    }).success,
    false,
  );
  assert.equal(
    chatRequestSchema.safeParse({
      threadId: "not-a-uuid",
      locale: "en",
      message: "Hello",
    }).success,
    false,
  );
});

test("booking and confirmation schemas validate Europe/Prague slots and normalize clientEmail", () => {
  const slot = bookingSlotSchema.parse({
    startIso: "2026-12-20T10:00:00+01:00",
    endIso: "2026-12-20T11:30:00+01:00",
    timezone: "Europe/Prague",
    label: "Sun, 20 Dec, 10:00–11:30 (Europe/Prague)",
  });
  assert.equal(slot.timezone, "Europe/Prague");

  const booking = bookingRequestSchema.parse({
    bookingId: randomUUID(),
    slotStartIso: slot.startIso,
    slotEndIso: slot.endIso,
    timezone: "Europe/Prague",
    shootType: "Portrait photography",
    location: "Prague Old Town",
    clientName: "  Jana Novakova  ",
    clientEmail: "  Jana@Example.CZ  ",
    locale: "cs",
    notes: "Golden hour preferred",
  });
  assert.equal(booking.clientEmail, "jana@example.cz");
  assert.equal(booking.clientName, "Jana Novakova");

  const confirmation = bookingConfirmationSchema.parse({
    kind: "booking",
    actionId: randomUUID(),
    summary: "Please confirm your tentative booking.",
    booking,
  });
  assert.equal(confirmation.kind, "booking");

  const contactConfirmation = contactConfirmationSchema.parse({
    kind: "contact",
    actionId: randomUUID(),
    summary: "Please confirm sending this message.",
    contact: {
      name: "Olena Koval",
      email: "olena@example.com",
      message: "Hello! Interested in a portrait session in Prague.",
      locale: "uk",
      website: "",
      submissionId: randomUUID(),
    },
  });
  assert.equal(contactConfirmation.kind, "contact");

  const sseEvent = chatStreamEventSchema.parse({
    type: "confirmation_required",
    action: confirmation,
  });
  assert.equal(sseEvent.type, "confirmation_required");

  assert.equal(
    bookingSlotSchema.safeParse({
      ...slot,
      timezone: "America/New_York",
    }).success,
    false,
  );
});
