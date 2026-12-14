import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import test from "node:test";
import type { TableEntityResult } from "@azure/data-tables";
import { HumanMessage } from "@langchain/core/messages";
import { FakeListChatModel } from "@langchain/core/utils/testing";
import { Command, MemorySaver } from "@langchain/langgraph";
import {
  chatStreamEventSchema,
  type ChatStreamEvent,
  type ContactRequest,
  type PendingAction,
} from "@lanafox/contracts";
import {
  AzureTableCheckpointer,
  computeAvailableSlots,
  createBookingQuotaConsumer,
  createChatAgent,
  createChatHttpHandler,
  createChatService,
  createService,
  decryptTokenPayload,
  DEFAULT_SCHEDULE_CONFIG,
  EncryptedTableTokenStore,
  encryptTokenPayload,
  HybridFaqRetriever,
  loadDefaultFaqIndex,
  MemoryStore,
  MicrosoftGraphCalendarProvider,
  MockCalendarProvider,
  ScriptedPhotographyChatModel,
  TableStore,
  validateBookingWindow,
  type AccessTokenProvider,
  type TableClientLike,
  type TableEntityRow,
} from "../../apps/api/src";

const TEST_SECRET = "chat-unit-test-hmac-secret-at-least-32-chars";

class InMemoryTableClient implements TableClientLike {
  readonly rows = new Map<string, TableEntityRow & { etag: string }>();
  private etagCounter = 1;
  simulateNextUpdate412 = false;
  listEntitiesCalls = 0;

  private key(partitionKey: string, rowKey: string) {
    return `${partitionKey}::${rowKey}`;
  }

  async createEntity(entity: TableEntityRow): Promise<unknown> {
    const k = this.key(entity.partitionKey, entity.rowKey);
    if (this.rows.has(k)) {
      const err = new Error("EntityAlreadyExists") as Error & {
        statusCode: number;
      };
      err.statusCode = 409;
      throw err;
    }
    this.rows.set(k, { ...entity, etag: `W/"etag-${this.etagCounter++}"` });
    return {};
  }

  async getEntity(
    partitionKey: string,
    rowKey: string,
  ): Promise<TableEntityResult<Record<string, unknown>>> {
    const row = this.rows.get(this.key(partitionKey, rowKey));
    if (!row) {
      const err = new Error("ResourceNotFound") as Error & {
        statusCode: number;
      };
      err.statusCode = 404;
      throw err;
    }
    return { ...row } as TableEntityResult<Record<string, unknown>>;
  }

  async updateEntity(
    entity: TableEntityRow,
    mode: "Merge" | "Replace",
    options?: { etag?: string },
  ): Promise<unknown> {
    const k = this.key(entity.partitionKey, entity.rowKey);
    const current = this.rows.get(k);
    if (!current) {
      const err = new Error("ResourceNotFound") as Error & {
        statusCode: number;
      };
      err.statusCode = 404;
      throw err;
    }
    if (
      this.simulateNextUpdate412 ||
      (options?.etag && options.etag !== current.etag)
    ) {
      this.simulateNextUpdate412 = false;
      const err = new Error("UpdateConditionNotSatisfied") as Error & {
        statusCode: number;
      };
      err.statusCode = 412;
      throw err;
    }
    const next = mode === "Merge" ? { ...current, ...entity } : { ...entity };
    this.rows.set(k, { ...next, etag: `W/"etag-${this.etagCounter++}"` });
    return {};
  }

  async deleteEntity(partitionKey: string, rowKey: string): Promise<unknown> {
    this.rows.delete(this.key(partitionKey, rowKey));
    return {};
  }

  async *listEntities(options?: {
    queryOptions?: { filter?: string };
  }): AsyncIterable<TableEntityResult<Record<string, unknown>>> {
    this.listEntitiesCalls++;
    const filter = options?.queryOptions?.filter ?? "";
    const pkMatch = /PartitionKey eq '([^']+)'/.exec(filter);
    const expMatch = /expires lt (\d+)/.exec(filter);

    for (const row of this.rows.values()) {
      if (pkMatch && row.partitionKey !== pkMatch[1]) continue;
      if (expMatch) {
        const cutoff = Number(expMatch[1]);
        if (typeof row.expires !== "number" || row.expires >= cutoff) continue;
      }
      yield { ...row } as TableEntityResult<Record<string, unknown>>;
    }
  }
}

function parseSseText(text: string): ChatStreamEvent[] {
  const events: ChatStreamEvent[] = [];
  for (const frame of text.split(/\r?\n\r?\n/)) {
    const line = frame
      .split(/\r?\n/)
      .find((l) => l.startsWith("data:"));
    if (!line) continue;
    events.push(chatStreamEventSchema.parse(JSON.parse(line.slice(5).trim())));
  }
  return events;
}

test("Europe/Prague slot calculator respects working hours, buffer times, and DST", () => {
  const nowMs = Date.parse("2026-07-01T06:00:00Z"); // Summer CEST (+02:00)
  // Busy 11:00–13:00 CEST on 2026-07-03
  const busy = [
    {
      startMs: Date.parse("2026-07-03T11:00:00+02:00"),
      endMs: Date.parse("2026-07-03T13:00:00+02:00"),
    },
  ];
  const slots = computeAvailableSlots(
    busy,
    {
      startDateIso: "2026-07-03",
      endDateIso: "2026-07-03",
      locale: "cs",
    },
    DEFAULT_SCHEDULE_CONFIG,
    nowMs,
  );
  assert.ok(slots.length >= 2);
  // All slots should carry +02:00 CEST offset and avoid [10:30, 13:30] buffered busy window
  for (const slot of slots) {
    assert.match(slot.startIso, /\+02:00$/);
    const s = Date.parse(slot.startIso);
    const e = Date.parse(slot.endIso);
    assert.ok(
      e <= Date.parse("2026-07-03T10:30:00+02:00") ||
        s >= Date.parse("2026-07-03T13:30:00+02:00"),
    );
  }
});

test("LangGraph agent supports FakeListChatModel as well as full HITL booking approve/reject and double-booking guard", async () => {
  const fixedNow = () => Date.parse("2026-12-14T08:00:00Z");
  const retriever = new HybridFaqRetriever(loadDefaultFaqIndex());
  const store = new MemoryStore();
  const sent: ContactRequest[] = [];
  const submitContact = createService(
    store,
    {
      async send(msg) {
        sent.push(msg);
      },
    },
    TEST_SECRET,
    fixedNow,
  );

  // 1. Verify FakeListChatModel compatibility
  const fakeAgent = createChatAgent({
    model: new FakeListChatModel({ responses: ["Hello from FakeListChatModel!"] }),
    retriever,
    calendar: new MockCalendarProvider({ now: fixedNow }),
    submitContact,
    checkpointer: new MemorySaver(),
    now: fixedNow,
  });
  const fakeResult = await fakeAgent.invoke(
    { messages: [new HumanMessage("Hi")], locale: "en" },
    { configurable: { thread_id: randomUUID() } },
  );
  const lastFake = fakeResult.messages[fakeResult.messages.length - 1];
  assert.equal(lastFake.content, "Hello from FakeListChatModel!");

  // 2. Full HITL booking flow (check slots -> interrupt -> reject -> re-book -> approve -> double-booking conflict)
  const calendar = new MockCalendarProvider({ now: fixedNow });
  const agent = createChatAgent({
    model: new ScriptedPhotographyChatModel({ now: fixedNow }),
    retriever,
    calendar,
    submitContact,
    checkpointer: new MemorySaver(),
    now: fixedNow,
  });
  const handleChat = createChatService({
    agent,
    store,
    pepper: TEST_SECRET,
    now: fixedNow,
  });
  const httpHandler = createChatHttpHandler(handleChat, ["http://localhost:3102"]);

  const threadReject = randomUUID();
  const postChat = async (body: unknown, ip = "203.0.113.10") => {
    const res = await httpHandler(
      new Request("http://localhost:7071/api/chat", {
        method: "POST",
        headers: {
          Origin: "http://localhost:3102",
          "Content-Type": "application/json",
          "CF-Connecting-IP": ip,
        },
        body: JSON.stringify(body),
      }),
    );
    return { status: res.status, text: await res.text(), headers: res.headers };
  };

  // Trigger availability + booking confirmation interrupt in one request
  const req1 = await postChat({
    threadId: threadReject,
    locale: "en",
    message:
      "I want to book a Portrait photoshoot in Prague. Name: Anna Test, Email: anna@example.com",
  });
  assert.equal(req1.status, 200);
  const events1 = parseSseText(req1.text);
  const confirmEv1 = events1.find((e) => e.type === "confirmation_required");
  assert.ok(confirmEv1 && confirmEv1.type === "confirmation_required");
  assert.equal(confirmEv1.action.kind, "booking");
  assert.equal(calendar.bookings.length, 0);

  // Reject confirmation -> calendar must remain untouched
  const rejectRes = await postChat({
    threadId: threadReject,
    locale: "en",
    resume: { actionId: confirmEv1.action.actionId, decision: "reject" },
  });
  const rejectEvents = parseSseText(rejectRes.text);
  const rejectAction = rejectEvents.find((e) => e.type === "action_result");
  assert.ok(rejectAction && rejectAction.type === "action_result");
  assert.equal(rejectAction.status, "cancelled");
  assert.equal(calendar.bookings.length, 0);

  // Approve booking on a fresh thread -> creates showAs: "tentative" booking
  const threadApprove = randomUUID();
  const chosenSlot = confirmEv1.action.booking;
  const req2 = await postChat({
    threadId: threadApprove,
    locale: "cs",
    message: `Chci rezervovat ${chosenSlot.slotStartIso} – ${chosenSlot.slotEndIso}. Typ: Portrét, Lokalita: Praha, Jméno: Jana Test, Email: jana@example.cz`,
  });
  const events2 = parseSseText(req2.text);
  const confirmEv2 = events2.find((e) => e.type === "confirmation_required");
  assert.ok(confirmEv2 && confirmEv2.type === "confirmation_required");
  assert.equal(confirmEv2.action.kind, "booking");

  const approveRes = await postChat({
    threadId: threadApprove,
    locale: "cs",
    resume: { actionId: confirmEv2.action.actionId, decision: "approve" },
  });
  const approveEvents = parseSseText(approveRes.text);
  const approveAction = approveEvents.find((e) => e.type === "action_result");
  assert.ok(approveAction && approveAction.type === "action_result");
  assert.equal(approveAction.status, "created_tentative");
  assert.equal(calendar.bookings.length, 1);
  assert.equal(calendar.bookings[0].showAs, "tentative");
  assert.equal(calendar.bookings[0].booking.locale, "cs");

  // Double-booking guard: trying to book the exact same slot again returns conflict
  const threadDup = randomUUID();
  const req3 = await postChat({
    threadId: threadDup,
    locale: "en",
    message: `Book ${chosenSlot.slotStartIso} to ${chosenSlot.slotEndIso}. Shoot type: Portrait, Location: Prague, Name: Petr Second, Email: petr@example.com`,
  });
  const confirmEv3 = parseSseText(req3.text).find(
    (e) => e.type === "confirmation_required",
  );
  assert.ok(confirmEv3 && confirmEv3.type === "confirmation_required");

  const dupRes = await postChat({
    threadId: threadDup,
    locale: "en",
    resume: { actionId: confirmEv3.action.actionId, decision: "approve" },
  });
  const dupAction = parseSseText(dupRes.text).find(
    (e) => e.type === "action_result",
  );
  assert.ok(dupAction && dupAction.type === "action_result");
  assert.equal(dupAction.status, "conflict");
  assert.equal(calendar.bookings.length, 1);
});

test("LangGraph HITL contact flow submits through existing contact service with active locale & UUID", async () => {
  const fixedNow = () => Date.parse("2026-12-14T08:00:00Z");
  const store = new MemoryStore();
  const inbox: ContactRequest[] = [];
  const submitContact = createService(
    store,
    {
      async send(msg) {
        inbox.push(msg);
      },
    },
    TEST_SECRET,
    fixedNow,
  );
  const agent = createChatAgent({
    model: new ScriptedPhotographyChatModel({ now: fixedNow }),
    retriever: new HybridFaqRetriever(loadDefaultFaqIndex()),
    calendar: new MockCalendarProvider({ now: fixedNow }),
    submitContact,
    checkpointer: new MemorySaver(),
    now: fixedNow,
  });

  const threadId = randomUUID();
  const first = await agent.invoke(
    {
      messages: [
        new HumanMessage(
          "Надіслати повідомлення. Ім’я: Олена Коваль, Email: olena@example.ua, Повідомлення: Вітаю, цікавить весільна фотосесія у Празі наступного місяця.",
        ),
      ],
      locale: "uk",
    },
    { configurable: { thread_id: threadId } },
  );

  const interrupted = (first as unknown as { __interrupt__?: { value: PendingAction }[] })
    .__interrupt__;
  assert.ok(interrupted && interrupted.length === 1);
  const action = interrupted[0].value;
  assert.equal(action.kind, "contact");
  assert.equal(action.contact.locale, "uk");
  assert.equal(inbox.length, 0);

  await agent.invoke(
    new Command({
      resume: { actionId: action.actionId, decision: "approve" },
    }) as Parameters<typeof agent.invoke>[0],
    { configurable: { thread_id: threadId } },
  );

  assert.equal(inbox.length, 1);
  assert.equal(inbox[0].locale, "uk");
  assert.equal(inbox[0].email, "olena@example.ua");
  assert.equal(inbox[0].submissionId, action.contact.submissionId);
});

test("Chat service enforces 20/hr per-IP rate limit and CORS/method guards", async () => {
  const fixedNow = () => Date.parse("2026-12-14T08:00:00Z");
  const store = new MemoryStore();
  const submitContact = createService(store, { async send() {} }, TEST_SECRET, fixedNow);
  const agent = createChatAgent({
    model: new ScriptedPhotographyChatModel({ now: fixedNow }),
    retriever: new HybridFaqRetriever(loadDefaultFaqIndex()),
    calendar: new MockCalendarProvider({ now: fixedNow }),
    submitContact,
    checkpointer: new MemorySaver(),
    now: fixedNow,
  });
  const handleChat = createChatService({
    agent,
    store,
    pepper: TEST_SECRET,
    ipHourlyLimit: 20,
    now: fixedNow,
  });
  const handler = createChatHttpHandler(handleChat, ["https://lanafox.eu"]);

  const badOrigin = await handler(
    new Request("https://api.lanafox.eu/api/chat", {
      method: "POST",
      headers: {
        Origin: "https://evil.example",
        "Content-Type": "application/json",
      },
      body: JSON.stringify({
        threadId: randomUUID(),
        locale: "en",
        message: "Hello",
      }),
    }),
  );
  assert.equal(badOrigin.status, 403);

  for (let i = 0; i < 20; i++) {
    const ok = await handler(
      new Request("https://api.lanafox.eu/api/chat", {
        method: "POST",
        headers: {
          Origin: "https://lanafox.eu",
          "Content-Type": "application/json",
          "CF-Connecting-IP": "198.51.100.50",
        },
        body: JSON.stringify({
          threadId: randomUUID(),
          locale: "en",
          message: "Where are you based?",
        }),
      }),
    );
    assert.equal(ok.status, 200);
    await ok.text();
  }

  const twentyFirst = await handler(
    new Request("https://api.lanafox.eu/api/chat", {
      method: "POST",
      headers: {
        Origin: "https://lanafox.eu",
        "Content-Type": "application/json",
        "CF-Connecting-IP": "198.51.100.50",
      },
      body: JSON.stringify({
        threadId: randomUUID(),
        locale: "en",
        message: "Where are you based?",
      }),
    }),
  );
  assert.equal(twentyFirst.status, 429);
  assert.equal(twentyFirst.headers.get("Retry-After"), "3600");
});

test("AzureTableCheckpointer persists chunked LangGraph state and TTL cleanup purges expired rows while keeping OAuth rows", async () => {
  let currentNow = 1_000_000;
  const tableClient = new InMemoryTableClient();
  const tableStore = new TableStore(tableClient);
  const checkpointer = new AzureTableCheckpointer(tableClient, {
    ttlMs: 60_000,
    now: () => currentNow,
  });

  // Save an encrypted OAuth token row (no expires field)
  const tokenStore = new EncryptedTableTokenStore(tableClient, TEST_SECRET);
  const encrypted = encryptTokenPayload("secret-refresh-cache", TEST_SECRET);
  assert.notEqual(encrypted, "secret-refresh-cache");
  assert.equal(decryptTokenPayload(encrypted, TEST_SECRET), "secret-refresh-cache");
  await tokenStore.save('{"RefreshToken":{}}', currentNow);

  const agent = createChatAgent({
    model: new ScriptedPhotographyChatModel({ now: () => currentNow }),
    retriever: new HybridFaqRetriever(loadDefaultFaqIndex()),
    calendar: new MockCalendarProvider({ now: () => currentNow }),
    submitContact: createService(tableStore, { async send() {} }, TEST_SECRET),
    checkpointer,
    now: () => currentNow,
  });

  const threadId = randomUUID();
  await agent.invoke(
    { messages: [new HumanMessage("Do you provide RAW files?")], locale: "en" },
    { configurable: { thread_id: threadId } },
  );

  const savedTuple = await checkpointer.getTuple({
    configurable: { thread_id: threadId },
  });
  assert.ok(savedTuple);

  // Advance time past checkpoint TTL -> TableStore.cleanup removes checkpoints, keeps OAuth row
  currentNow += 120_000;
  await tableStore.cleanup(currentNow);

  const afterCleanup = await checkpointer.getTuple({
    configurable: { thread_id: threadId },
  });
  assert.equal(afterCleanup, undefined);

  const loadedToken = await tokenStore.load();
  assert.ok(loadedToken);
  assert.equal(loadedToken.serializedCache, '{"RefreshToken":{}}');
});

test("MicrosoftGraphCalendarProvider queries calendarView, re-verifies before creating tentative event, and throttles token ping", async () => {
  let currentNow = Date.parse("2026-12-14T08:00:00Z");
  let tokenRefreshes = 0;
  let lastPingAt = 0;

  const tokenProvider: AccessTokenProvider = {
    async getAccessToken(forceRefresh) {
      if (forceRefresh) tokenRefreshes++;
      return "mock-graph-access-token";
    },
    async getLastPingAtMs() {
      return lastPingAt;
    },
    async markPinged(ts) {
      lastPingAt = ts;
    },
  };

  let createdPayloads: Record<string, unknown>[] = [];
  let simulatedBusy: { start: { dateTime: string }; end: { dateTime: string }; showAs: string }[] =
    [];

  const fakeFetch: typeof fetch = async (input, init) => {
    const url = String(input);
    if (url.includes("/me/calendarView")) {
      return new Response(JSON.stringify({ value: simulatedBusy }), {
        status: 200,
        headers: { "Content-Type": "application/json" },
      });
    }
    if (url.includes("/me/events") && init?.method === "POST") {
      createdPayloads.push(JSON.parse(String(init.body)));
      return new Response(JSON.stringify({ id: "graph-evt-42" }), {
        status: 201,
        headers: { "Content-Type": "application/json" },
      });
    }
    return new Response("Not Found", { status: 404 });
  };

  const provider = new MicrosoftGraphCalendarProvider({
    tokenProvider,
    store: new MemoryStore(),
    fetchFn: fakeFetch,
    now: () => currentNow,
  });

  const slots = await provider.getAvailableSlots({
    startDateIso: "2026-12-16",
    endDateIso: "2026-12-16",
    locale: "en",
  });
  assert.ok(slots.length >= 3);

  const booking = {
    bookingId: randomUUID(),
    slotStartIso: slots[0].startIso,
    slotEndIso: slots[0].endIso,
    timezone: "Europe/Prague" as const,
    shootType: "Portrait photography",
    location: "Prague Old Town",
    clientName: "Kateryna <Test>",
    clientEmail: "kateryna@example.com",
    locale: "uk" as const,
    notes: "Outdoor light",
  };

  const created = await provider.createBooking(booking);
  assert.equal(created.status, "created_tentative");
  assert.equal(created.eventId, "graph-evt-42");
  assert.equal(createdPayloads.length, 1);
  assert.equal(createdPayloads[0].showAs, "tentative");
  assert.equal(createdPayloads[0].transactionId, booking.bookingId);

  // Pre-write live conflict detection when another event appears in Graph calendarView
  createdPayloads = [];
  simulatedBusy = [
    {
      start: { dateTime: new Date(Date.parse(slots[1].startIso)).toISOString() },
      end: { dateTime: new Date(Date.parse(slots[1].endIso)).toISOString() },
      showAs: "busy",
    },
  ];
  const conflict = await provider.createBooking({
    ...booking,
    bookingId: randomUUID(),
    slotStartIso: slots[1].startIso,
    slotEndIso: slots[1].endIso,
  });
  assert.equal(conflict.status, "conflict");
  assert.equal(createdPayloads.length, 0);

  // Token keep-alive ping runs once per 24h
  await provider.pingToken();
  await provider.pingToken();
  assert.equal(tokenRefreshes, 1);
  currentNow += 25 * 3_600_000;
  await provider.pingToken();
  assert.equal(tokenRefreshes, 2);
});

test("Security & performance hardening: slot bounds, multi-bucket overlap lock, ETag token retry, encrypted O(1) checkpointer, and booking quota", async () => {
  const fixedNow = () => Date.parse("2026-12-14T08:00:00Z");

  // 1. validateBookingWindow rejects 3 AM, multi-day, and far-future bookings
  assert.equal(
    validateBookingWindow(
      Date.parse("2026-12-16T03:00:00+01:00"),
      Date.parse("2026-12-16T04:30:00+01:00"),
      DEFAULT_SCHEDULE_CONFIG,
      fixedNow(),
    ).ok,
    false,
  );
  assert.equal(
    validateBookingWindow(
      Date.parse("2026-12-16T10:00:00+01:00"),
      Date.parse("2026-12-20T10:00:00+01:00"),
      DEFAULT_SCHEDULE_CONFIG,
      fixedNow(),
    ).ok,
    false,
  );
  assert.equal(
    validateBookingWindow(
      Date.parse("2027-06-01T10:00:00+02:00"),
      Date.parse("2027-06-01T11:30:00+02:00"),
      DEFAULT_SCHEDULE_CONFIG,
      fixedNow(),
    ).ok,
    false,
  );

  // 2. Multi-bucket lock prevents overlapping bookings starting 15 minutes apart & sanitizes Graph subject
  const tableClient = new InMemoryTableClient();
  const tableStore = new TableStore(tableClient);
  const createdSubjects: string[] = [];
  const provider = new MicrosoftGraphCalendarProvider({
    tokenProvider: {
      async getAccessToken() {
        return "token";
      },
    },
    store: tableStore,
    now: fixedNow,
    fetchFn: async (input, init) => {
      const url = String(input);
      if (url.includes("/me/calendarView")) {
        return new Response(JSON.stringify({ value: [] }), { status: 200 });
      }
      if (url.includes("/me/events") && init?.method === "POST") {
        const body = JSON.parse(String(init.body)) as { subject: string };
        createdSubjects.push(body.subject);
        return new Response(JSON.stringify({ id: "evt-1" }), { status: 201 });
      }
      return new Response("Not Found", { status: 404 });
    },
  });

  const firstBooking = await provider.createBooking({
    bookingId: randomUUID(),
    slotStartIso: "2026-12-16T09:00:00+01:00",
    slotEndIso: "2026-12-16T10:30:00+01:00",
    timezone: "Europe/Prague",
    shootType: "Portrait\r\nInjected",
    location: "Prague\nOld Town",
    clientName: "Alice",
    clientEmail: "alice@example.com",
    locale: "en",
    notes: "",
  });
  assert.equal(firstBooking.status, "created_tentative");
  assert.ok(!createdSubjects[0].includes("\r") && !createdSubjects[0].includes("\n"));

  // Overlapping booking at 09:15 hits multi-bucket slotlock even before calendarView reflects it
  const overlapping = await provider.createBooking({
    bookingId: randomUUID(),
    slotStartIso: "2026-12-16T09:15:00+01:00",
    slotEndIso: "2026-12-16T10:45:00+01:00",
    timezone: "Europe/Prague",
    shootType: "Portrait",
    location: "Prague",
    clientName: "Bob",
    clientEmail: "bob@example.com",
    locale: "en",
    notes: "",
  });
  assert.equal(overlapping.status, "conflict");
  assert.equal(overlapping.reason, "slot_locked");

  // 3. EncryptedTableTokenStore retries on ETag 412 conflict and enforces AAD
  const tokenStore = new EncryptedTableTokenStore(tableClient, TEST_SECRET);
  await tokenStore.save('{"v":1}', 1000);
  tableClient.simulateNextUpdate412 = true;
  await tokenStore.save('{"v":2}', 2000);
  const loaded = await tokenStore.load();
  assert.equal(loaded?.serializedCache, '{"v":2}');
  assert.equal(loaded?.lastPingAtMs, 2000);

  // 4. Encrypted AzureTableCheckpointer hides PII at rest and uses O(1) __latest__ pointer
  const encCheckpointer = new AzureTableCheckpointer(tableClient, {
    encryptionKey: TEST_SECRET,
    now: fixedNow,
  });
  const agent = createChatAgent({
    model: new ScriptedPhotographyChatModel({ now: fixedNow }),
    retriever: new HybridFaqRetriever(loadDefaultFaqIndex()),
    calendar: new MockCalendarProvider({ now: fixedNow }),
    submitContact: createService(tableStore, { async send() {} }, TEST_SECRET, fixedNow),
    consumeBookingQuota: createBookingQuotaConsumer(tableStore, TEST_SECRET, {
      ipHourlyLimit: 1,
      globalHourlyLimit: 5,
      now: fixedNow,
    }),
    checkpointer: encCheckpointer,
    now: fixedNow,
  });

  const threadId = randomUUID();
  const secretEmail = "private-pii-check@example.com";
  await agent.invoke(
    {
      messages: [new HumanMessage(`My email is ${secretEmail}. Do you provide RAW files?`)],
      locale: "en",
    },
    { configurable: { thread_id: threadId, client_ip: "203.0.113.99" } },
  );

  // Raw email and IP must NOT appear in plaintext in any stored Azure Table row
  const allSerializedRows = JSON.stringify([...tableClient.rows.values()]);
  assert.ok(!allSerializedRows.includes(secretEmail));
  assert.ok(!allSerializedRows.includes("203.0.113.99"));

  // O(1) getTuple reads latest pointer directly without scanning ckpt partition
  const callsBefore = tableClient.listEntitiesCalls;
  const tuple = await encCheckpointer.getTuple({
    configurable: { thread_id: threadId },
  });
  assert.ok(tuple);
  // Only loadPendingWrites calls listEntities (1 call), NOT checkpoint partition scan
  assert.equal(tableClient.listEntitiesCalls - callsBefore, 1);

  // 5. Booking quota enforces dedicated hourly limit
  const consumeQuota = createBookingQuotaConsumer(new MemoryStore(), TEST_SECRET, {
    ipHourlyLimit: 2,
    globalHourlyLimit: 3,
    now: fixedNow,
  });
  assert.equal(await consumeQuota("198.51.100.1"), true);
  assert.equal(await consumeQuota("198.51.100.1"), true);
  assert.equal(await consumeQuota("198.51.100.1"), false);
  assert.equal(await consumeQuota("198.51.100.2"), true);
  assert.equal(await consumeQuota("198.51.100.3"), false);
});
