import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import test from "node:test";
import { MemorySaver } from "@langchain/langgraph";
import {
  chatRequestSchema,
  contactSchema,
  type ContactRequest,
} from "@lanafox/contracts";
import {
  createChatAgent,
  createChatService,
  createRecaptchaVerifier,
  createRecaptchaVerifierFromEnv,
  createService,
  HybridFaqRetriever,
  loadDefaultFaqIndex,
  MemoryStore,
  MockCalendarProvider,
  ScriptedPhotographyChatModel,
  type CaptchaVerifier,
} from "../../apps/api/src";

const TEST_SECRET = "unit-test-only-hmac-secret-at-least-32-chars";

function makeContactPayload(
  overrides: Partial<ContactRequest> = {},
): ContactRequest {
  return {
    name: "Olena Koval",
    email: "olena@example.com",
    message: "Hello Svitlana, I would like to book a portrait session.",
    locale: "en",
    website: "",
    submissionId: randomUUID(),
    ...overrides,
  };
}

function makeMockFetch(
  status: number,
  body: Record<string, unknown>,
  onRequest?: (init?: RequestInit) => void,
): typeof fetch {
  return (async (_input, init) => {
    onRequest?.(init);
    return new Response(JSON.stringify(body), {
      status,
      headers: { "Content-Type": "application/json" },
    });
  }) as typeof fetch;
}

test("createRecaptchaVerifier validates success, action, score, hostname, and remoteip", async () => {
  let capturedBody = "";
  const verify = createRecaptchaVerifier({
    secretKey: "test-secret",
    minScore: 0.5,
    allowedHostnames: ["lanafox.eu"],
    fetchImpl: makeMockFetch(
      200,
      {
        success: true,
        action: "contact",
        score: 0.9,
        hostname: "lanafox.eu",
      },
      (init) => {
        capturedBody = String(init?.body ?? "");
      },
    ),
  });

  const result = await verify("valid-token-123", "contact", "203.0.113.10");
  assert.equal(result, "ok");
  assert.match(capturedBody, /secret=test-secret/);
  assert.match(capturedBody, /response=valid-token-123/);
  assert.match(capturedBody, /remoteip=203\.0\.113\.10/);
});

test("createRecaptchaVerifier rejects missing token, wrong action, low score, wrong hostname, and handles upstream failures", async () => {
  let fetchCalled = false;
  const verifyMissing = createRecaptchaVerifier({
    secretKey: "test-secret",
    fetchImpl: (async () => {
      fetchCalled = true;
      return new Response("{}");
    }) as typeof fetch,
  });
  assert.equal(await verifyMissing(undefined, "contact"), "invalid");
  assert.equal(await verifyMissing("   ", "contact"), "invalid");
  assert.equal(fetchCalled, false);

  const verifyWrongAction = createRecaptchaVerifier({
    secretKey: "test-secret",
    fetchImpl: makeMockFetch(200, {
      success: true,
      action: "chat",
      score: 0.9,
    }),
  });
  assert.equal(await verifyWrongAction("tok", "contact"), "invalid");

  const verifyLowScore = createRecaptchaVerifier({
    secretKey: "test-secret",
    minScore: 0.5,
    fetchImpl: makeMockFetch(200, {
      success: true,
      action: "contact",
      score: 0.2,
    }),
  });
  assert.equal(await verifyLowScore("tok", "contact"), "invalid");

  const verifyWrongHost = createRecaptchaVerifier({
    secretKey: "test-secret",
    allowedHostnames: ["lanafox.eu"],
    fetchImpl: makeMockFetch(200, {
      success: true,
      action: "contact",
      score: 0.9,
      hostname: "evil.example",
    }),
  });
  assert.equal(await verifyWrongHost("tok", "contact"), "invalid");

  const verifyHttp500 = createRecaptchaVerifier({
    secretKey: "test-secret",
    fetchImpl: makeMockFetch(500, {}),
  });
  assert.equal(await verifyHttp500("tok", "contact"), "unavailable");

  const verifyNetworkError = createRecaptchaVerifier({
    secretKey: "test-secret",
    fetchImpl: (async () => {
      throw new Error("network down");
    }) as typeof fetch,
  });
  assert.equal(await verifyNetworkError("tok", "contact"), "unavailable");
});

test("createRecaptchaVerifierFromEnv is opt-in and derives hostnames from ALLOWED_ORIGINS", async () => {
  assert.equal(createRecaptchaVerifierFromEnv({}), undefined);

  const verify = createRecaptchaVerifierFromEnv(
    {
      RECAPTCHA_SECRET_KEY: "secret-from-env",
      RECAPTCHA_MIN_SCORE: "0.7",
      ALLOWED_ORIGINS: "https://lanafox.eu, https://www.lanafox.eu",
    },
    makeMockFetch(200, {
      success: true,
      action: "chat",
      score: 0.75,
      hostname: "lanafox.eu",
    }),
  );
  assert.ok(verify);
  assert.equal(await verify("tok", "chat"), "ok");
});

test("contact service enforces captcha before rate limits and excludes recaptchaToken from idempotency hash", async () => {
  const store = new MemoryStore();
  const sent: ContactRequest[] = [];
  let captchaChecks = 0;

  const verifier: CaptchaVerifier = async (token, action) => {
    captchaChecks++;
    assert.equal(action, "contact");
    if (token === "boom") return "unavailable";
    return token?.startsWith("good-") ? "ok" : "invalid";
  };

  const submit = createService(
    store,
    {
      async send(msg) {
        sent.push(msg);
      },
    },
    TEST_SECRET,
    Date.now,
    verifier,
  );

  // Missing token -> 400 without consuming store counters or claims
  const missing = await submit(JSON.stringify(makeContactPayload()), "198.51.100.1");
  assert.equal(missing.status, 400);
  assert.equal(store.counts.size, 0);
  assert.equal(store.records.size, 0);
  assert.equal(sent.length, 0);

  // Upstream unavailable -> 503 without consuming store counters
  const unavailable = await submit(
    JSON.stringify(makeContactPayload({ recaptchaToken: "boom" })),
    "198.51.100.1",
  );
  assert.equal(unavailable.status, 503);
  assert.equal(store.counts.size, 0);

  // Honeypot still silently drops without invoking verifier
  const checksBeforeHoneypot = captchaChecks;
  const honeypot = await submit(
    JSON.stringify(makeContactPayload({ website: "https://spam.example" })),
    "198.51.100.1",
  );
  assert.equal(honeypot.status, 202);
  assert.equal(captchaChecks, checksBeforeHoneypot);

  // Valid submission + retry with same submissionId and a new recaptchaToken -> deduplicates cleanly (no 409)
  const payload = makeContactPayload({ recaptchaToken: "good-token-1" });
  const first = await submit(JSON.stringify(payload), "198.51.100.2");
  assert.equal(first.status, 202);
  assert.equal(sent.length, 1);

  const retryWithNewToken = await submit(
    JSON.stringify({ ...payload, recaptchaToken: "good-token-2" }),
    "198.51.100.2",
  );
  assert.equal(retryWithNewToken.status, 202);
  assert.equal(sent.length, 1);
});

test("chat service enforces captcha before consuming rate-limit quota", async () => {
  const store = new MemoryStore();
  const submitContact = createService(
    store,
    { async send() {} },
    TEST_SECRET,
  );
  const agent = createChatAgent({
    model: new ScriptedPhotographyChatModel(),
    retriever: new HybridFaqRetriever(loadDefaultFaqIndex()),
    calendar: new MockCalendarProvider(),
    submitContact,
    consumeBookingQuota: async () => true,
    checkpointer: new MemorySaver(),
  });

  const verifier: CaptchaVerifier = async (token, action) => {
    assert.equal(action, "chat");
    if (token === "boom") return "unavailable";
    return token === "good-chat-token" ? "ok" : "invalid";
  };

  const handleChat = createChatService({
    agent,
    store,
    pepper: TEST_SECRET,
    verifyCaptcha: verifier,
  });

  const missing = await handleChat(
    JSON.stringify({
      threadId: randomUUID(),
      locale: "en",
      message: "Hello!",
    }),
    "198.51.100.3",
  );
  assert.equal(missing.ok, false);
  if (!missing.ok) assert.equal(missing.status, 400);
  assert.equal(store.counts.size, 0);

  const unavailable = await handleChat(
    JSON.stringify({
      threadId: randomUUID(),
      locale: "en",
      message: "Hello!",
      recaptchaToken: "boom",
    }),
    "198.51.100.3",
  );
  assert.equal(unavailable.ok, false);
  if (!unavailable.ok) assert.equal(unavailable.status, 503);
  assert.equal(store.counts.size, 0);

  const allowed = await handleChat(
    JSON.stringify({
      threadId: randomUUID(),
      locale: "en",
      message: "What are your prices?",
      recaptchaToken: "good-chat-token",
    }),
    "198.51.100.3",
  );
  assert.equal(allowed.ok, true);
  if (allowed.ok) {
    let sawDone = false;
    for await (const ev of allowed.stream) {
      if (ev.type === "done") sawDone = true;
    }
    assert.equal(sawDone, true);
  }
});

test("contracts accept optional recaptchaToken and reject empty or oversized tokens", () => {
  const baseContact = makeContactPayload();
  assert.equal(contactSchema.safeParse(baseContact).success, true);
  assert.equal(
    contactSchema.safeParse({ ...baseContact, recaptchaToken: "abc123" }).success,
    true,
  );
  assert.equal(
    contactSchema.safeParse({ ...baseContact, recaptchaToken: "" }).success,
    false,
  );
  assert.equal(
    contactSchema.safeParse({
      ...baseContact,
      recaptchaToken: "x".repeat(4097),
    }).success,
    false,
  );

  const baseChat = {
    threadId: randomUUID(),
    locale: "en" as const,
    message: "Hi",
  };
  assert.equal(chatRequestSchema.safeParse(baseChat).success, true);
  assert.equal(
    chatRequestSchema.safeParse({ ...baseChat, recaptchaToken: "abc123" })
      .success,
    true,
  );
  assert.equal(
    chatRequestSchema.safeParse({ ...baseChat, recaptchaToken: "" }).success,
    false,
  );
});
