import { CHAT_MAX_BODY_BYTES, type ChatStreamEvent } from "@lanafox/contracts";
import { readBounded } from "../http";
import type { ChatServiceResult } from "./service";

export function formatSseEvent(event: ChatStreamEvent): string {
  return `event: message\ndata: ${JSON.stringify(event)}\n\n`;
}

export function createChatHttpHandler(
  handleChat: (
    body: string,
    clientIp?: string,
    signal?: AbortSignal,
  ) => Promise<ChatServiceResult>,
  origins: string[],
) {
  return async (request: Request): Promise<Response> => {
    const origin = request.headers.get("origin");
    const baseHeaders: Record<string, string> = {
      "Cache-Control": "no-store",
      Vary: "Origin",
      "X-Content-Type-Options": "nosniff",
    };

    if (origin && !origins.includes(origin)) {
      return new Response(JSON.stringify({ status: "invalid" }), {
        status: 403,
        headers: { ...baseHeaders, "Content-Type": "application/json" },
      });
    }
    if (origin) baseHeaders["Access-Control-Allow-Origin"] = origin;

    if (request.method === "OPTIONS") {
      return new Response(null, {
        status: 204,
        headers: {
          ...baseHeaders,
          "Access-Control-Allow-Methods": "POST",
          "Access-Control-Allow-Headers": "Content-Type",
        },
      });
    }

    if (request.method !== "POST") {
      return new Response(null, {
        status: 405,
        headers: { ...baseHeaders, Allow: "POST, OPTIONS" },
      });
    }

    if (
      !request.headers
        .get("content-type")
        ?.toLowerCase()
        .startsWith("application/json")
    ) {
      return new Response(JSON.stringify({ status: "invalid" }), {
        status: 415,
        headers: { ...baseHeaders, "Content-Type": "application/json" },
      });
    }

    let raw: string;
    try {
      raw = await readBounded(request.body, CHAT_MAX_BODY_BYTES);
    } catch (error) {
      const isOversize =
        error instanceof Error && error.message === "oversize";
      return new Response(
        JSON.stringify({ status: isOversize ? "invalid" : "unavailable" }),
        {
          status: isOversize ? 413 : 503,
          headers: { ...baseHeaders, "Content-Type": "application/json" },
        },
      );
    }

    try {
      const clientIp =
        request.headers.get("cf-connecting-ip")?.trim() ||
        request.headers.get("x-forwarded-for")?.split(",")[0]?.trim() ||
        "unknown-ip";
      const streamAbort = new AbortController();
      const onRequestAbort = () => streamAbort.abort();
      if (request.signal.aborted) {
        streamAbort.abort();
      } else {
        request.signal.addEventListener("abort", onRequestAbort, { once: true });
      }
      const result = await handleChat(raw, clientIp, streamAbort.signal);

      if (!result.ok) {
        request.signal.removeEventListener("abort", onRequestAbort);
        const headers: Record<string, string> = {
          ...baseHeaders,
          "Content-Type": "application/json",
        };
        if (result.status === 429) {
          headers["Retry-After"] = "3600";
        }
        return new Response(JSON.stringify(result.body), {
          status: result.status,
          headers,
        });
      }

      const encoder = new TextEncoder();
      const body = new ReadableStream<Uint8Array>({
        async start(controller) {
          try {
            for await (const event of result.stream) {
              if (streamAbort.signal.aborted) break;
              controller.enqueue(encoder.encode(formatSseEvent(event)));
            }
          } catch {
            if (!streamAbort.signal.aborted) {
              controller.enqueue(
                encoder.encode(
                  formatSseEvent({
                    type: "error",
                    code: "unavailable",
                    message: "Stream interrupted.",
                  }),
                ),
              );
            }
          } finally {
            request.signal.removeEventListener("abort", onRequestAbort);
            if (!streamAbort.signal.aborted) {
              controller.close();
            }
          }
        },
        async cancel() {
          streamAbort.abort();
          request.signal.removeEventListener("abort", onRequestAbort);
          await result.stream.return?.(undefined).catch(() => undefined);
        },
      });

      return new Response(body, {
        status: 200,
        headers: {
          ...baseHeaders,
          "Content-Type": "text/event-stream; charset=utf-8",
          "X-Accel-Buffering": "no",
        },
      });
    } catch {
      return new Response(JSON.stringify({ status: "unavailable" }), {
        status: 503,
        headers: { ...baseHeaders, "Content-Type": "application/json" },
      });
    }
  };
}
