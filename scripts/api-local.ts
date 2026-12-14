import fs from "node:fs";
import { createServer } from "node:http";
import path from "node:path";
import { Readable } from "node:stream";
import { fileURLToPath } from "node:url";
import { MemorySaver } from "@langchain/langgraph";
import type { ContactRequest } from "@lanafox/contracts";
import { MockCalendarProvider } from "../apps/api/src/chat/calendar/mock-provider";
import { parseScheduleConfigFromEnv } from "../apps/api/src/chat/calendar/slots";
import { createChatAgent } from "../apps/api/src/chat/graph/agent";
import { createChatHttpHandler } from "../apps/api/src/chat/http";
import {
  createChatModelFromEnv,
  createQueryEmbedderFromEnv,
} from "../apps/api/src/chat/llm/model-factory";
import {
  HybridFaqRetriever,
  loadDefaultFaqIndex,
} from "../apps/api/src/chat/rag/retriever";
import {
  createBookingQuotaConsumer,
  createChatService,
} from "../apps/api/src/chat/service";
import { createService, MemoryStore } from "../apps/api/src/contact";
import { createHttpHandler } from "../apps/api/src/http";

const rootDir = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");

function loadOptionalLocalEnv(filePath: string) {
  if (!fs.existsSync(filePath)) return;
  const raw = fs.readFileSync(filePath, "utf8");
  for (const line of raw.split(/\r?\n/)) {
    const trimmed = line.trim();
    if (!trimmed || trimmed.startsWith("#")) continue;
    const eq = trimmed.indexOf("=");
    if (eq <= 0) continue;
    const key = trimmed.slice(0, eq).trim();
    let value = trimmed.slice(eq + 1).trim();
    if (
      (value.startsWith('"') && value.endsWith('"')) ||
      (value.startsWith("'") && value.endsWith("'"))
    ) {
      value = value.slice(1, -1);
    }
    if (key && process.env[key] === undefined) {
      process.env[key] = value;
    }
  }
}

async function main() {
  // Never load cloud keys during CI unless explicitly requested
  if (!process.env.CI) {
    loadOptionalLocalEnv(path.join(rootDir, "apps", "api", ".env.local"));
  }

  const allowedOrigins = ["http://localhost:3101", "http://localhost:3102"];
  const localPepper = "local-test-only-secret-at-least-32-characters";

  const store = new MemoryStore();
  // Local-only, bounded inbox; restarting clears it. Never log message bodies.
  const inbox: ContactRequest[] = [];
  const calendar = new MockCalendarProvider({
    config: parseScheduleConfigFromEnv(process.env),
  });

  const submitContact = createService(
    store,
    {
      async send(message) {
        inbox.push(message);
        if (inbox.length > 100) inbox.shift();
      },
    },
    localPepper,
  );

  const contactHandler = createHttpHandler(submitContact, allowedOrigins);

  const faqIndex = loadDefaultFaqIndex();
  const embedQuery = await createQueryEmbedderFromEnv(faqIndex, process.env);
  const retriever = new HybridFaqRetriever(faqIndex, embedQuery);
  const modelEnv: NodeJS.ProcessEnv = process.env.CI
    ? { ...process.env, LLM_PROVIDER: "mock" }
    : process.env;
  const { model, provider, modelName } = await createChatModelFromEnv(modelEnv);

  const agent = createChatAgent({
    model,
    retriever,
    calendar,
    submitContact,
    consumeBookingQuota: createBookingQuotaConsumer(store, localPepper),
    checkpointer: new MemorySaver(),
  });

  const handleChat = createChatService({
    agent,
    store,
    pepper: localPepper,
  });

  const chatHandler = createChatHttpHandler(handleChat, allowedOrigins);

  function isAllowedLoopbackTestRequest(
    origin: string | undefined,
    host: string | undefined,
  ): boolean {
    return (
      !origin &&
      ["localhost:7071", "127.0.0.1:7071"].includes(host || "")
    );
  }

  createServer(async (req, res) => {
    try {
      await store.cleanup(Date.now());
      const reqUrl = new URL(req.url || "/", "http://localhost:7071");

      if (reqUrl.pathname === "/__test/inbox" && req.method === "GET") {
        if (
          !isAllowedLoopbackTestRequest(req.headers.origin, req.headers.host)
        ) {
          res.writeHead(403);
          res.end();
          return;
        }
        res.writeHead(200, {
          "Content-Type": "application/json",
          "Cache-Control": "no-store",
          "X-Content-Type-Options": "nosniff",
        });
        res.end(JSON.stringify(inbox, null, 2));
        return;
      }

      if (reqUrl.pathname === "/__test/bookings" && req.method === "GET") {
        if (
          !isAllowedLoopbackTestRequest(req.headers.origin, req.headers.host)
        ) {
          res.writeHead(403);
          res.end();
          return;
        }
        res.writeHead(200, {
          "Content-Type": "application/json",
          "Cache-Control": "no-store",
          "X-Content-Type-Options": "nosniff",
        });
        res.end(JSON.stringify(calendar.bookings, null, 2));
        return;
      }

      const webRequest = new Request(`http://localhost:7071${req.url}`, {
        method: req.method,
        headers: req.headers as Record<string, string>,
        body: ["POST", "PUT"].includes(req.method || "")
          ? Readable.toWeb(req)
          : undefined,
        duplex: "half",
      } as RequestInit);

      if (reqUrl.pathname !== "/api/chat" && reqUrl.pathname !== "/api/contact") {
        res.writeHead(404, {
          "Content-Type": "application/json",
          "Cache-Control": "no-store",
          "X-Content-Type-Options": "nosniff",
        });
        res.end(JSON.stringify({ status: "not_found" }));
        return;
      }

      const response =
        reqUrl.pathname === "/api/chat"
          ? await chatHandler(webRequest)
          : await contactHandler(webRequest);

      res.writeHead(response.status, Object.fromEntries(response.headers));
      if (response.body) {
        const reader = response.body.getReader();
        while (true) {
          const { done, value } = await reader.read();
          if (done) break;
          res.write(value);
        }
      }
      res.end();
    } catch {
      res.writeHead(500);
      res.end();
    }
  }).listen(7071, "127.0.0.1", () => {
    console.log(
      `Local API listening on http://localhost:7071 (/api/contact, /api/chat [llm=${provider}:${modelName}], /__test/inbox, /__test/bookings) — sends no real email or calendar writes`,
    );
  });
}

main().catch((error) => {
  console.error(
    error instanceof Error ? error.message : "Failed to start local API",
  );
  process.exit(1);
});
