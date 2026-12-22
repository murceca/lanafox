"use client";

import {
  useEffect,
  useRef,
  useState,
  type FormEvent,
} from "react";
import { useLocale, useTranslations } from "next-intl";
import {
  CHAT_MAX_MESSAGE_LENGTH,
  chatStreamEventSchema,
  type BookingSlot,
  type ChatRequest,
  type ChatStreamEvent,
  type Locale,
  type PendingAction,
} from "@lanafox/contracts";
import { href } from "../content/site";
import { apiUrl } from "../lib/api";
import { executeRecaptcha, preloadRecaptcha } from "../lib/recaptcha";
import { createUuid } from "../lib/uuid";
import styles from "./ChatWidget.module.css";

interface UiMessage {
  id: string;
  role: "user" | "assistant";
  text: string;
  slots?: BookingSlot[];
}

function parseSseFrames(
  buffer: string,
): { events: ChatStreamEvent[]; remainder: string } {
  const parts = buffer.split(/\r?\n\r?\n/);
  const remainder = parts.pop() ?? "";
  const events: ChatStreamEvent[] = [];

  for (const frame of parts) {
    const dataLines = frame
      .split(/\r?\n/)
      .filter((line) => line.startsWith("data:"))
      .map((line) => line.slice(5).trim());
    if (dataLines.length === 0) continue;
    try {
      const rawJson = JSON.parse(dataLines.join("\n"));
      const parsed = chatStreamEventSchema.safeParse(rawJson);
      if (parsed.success) {
        events.push(parsed.data);
      }
    } catch {
      // Ignore malformed partial frames
    }
  }

  return { events, remainder };
}

export function ChatPanel({
  onClose,
}: {
  onClose: () => void;
}) {
  const t = useTranslations("Chat");
  const locale = useLocale() as Locale;
  const endpoint = apiUrl("/api/chat");

  const [threadId, setThreadId] = useState<string>(() => createUuid());
  const [messages, setMessages] = useState<UiMessage[]>(() => [
    { id: "welcome", role: "assistant", text: t("welcome") },
  ]);
  const [input, setInput] = useState("");
  const [isStreaming, setIsStreaming] = useState(false);
  const [pendingAction, setPendingAction] = useState<PendingAction | null>(null);
  const [errorText, setErrorText] = useState<string | null>(null);

  const inputRef = useRef<HTMLInputElement | null>(null);
  const confirmHeadingRef = useRef<HTMLHeadingElement | null>(null);
  const logRef = useRef<HTMLDivElement | null>(null);
  const abortRef = useRef<AbortController | null>(null);

  useEffect(() => {
    inputRef.current?.focus();
    preloadRecaptcha();
    return () => {
      abortRef.current?.abort();
    };
  }, []);

  useEffect(() => {
    function handleKeyDown(event: KeyboardEvent) {
      if (event.key === "Escape") {
        event.preventDefault();
        onClose();
      }
    }
    window.addEventListener("keydown", handleKeyDown);
    return () => window.removeEventListener("keydown", handleKeyDown);
  }, [onClose]);

  useEffect(() => {
    if (logRef.current) {
      logRef.current.scrollTop = logRef.current.scrollHeight;
    }
  }, [messages, pendingAction, isStreaming, errorText]);

  useEffect(() => {
    if (pendingAction) {
      confirmHeadingRef.current?.focus();
    }
  }, [pendingAction]);

  async function sendPayload(payload: ChatRequest, userDisplayText?: string) {
    if (isStreaming) return;
    setErrorText(null);
    setIsStreaming(true);

    const assistantMsgId = createUuid();

    if (userDisplayText) {
      setMessages((prev) => [
        ...prev,
        { id: createUuid(), role: "user", text: userDisplayText },
        { id: assistantMsgId, role: "assistant", text: "" },
      ]);
    } else {
      setMessages((prev) => [
        ...prev,
        { id: assistantMsgId, role: "assistant", text: "" },
      ]);
    }

    const controller = new AbortController();
    abortRef.current = controller;

    try {
      const recaptchaToken = await executeRecaptcha("chat");
      const requestBody = recaptchaToken
        ? { ...payload, recaptchaToken }
        : payload;
      const response = await fetch(endpoint, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify(requestBody),
        signal: controller.signal,
      });

      if (!response.ok) {
        let errCode = "";
        try {
          const errJson = (await response.json()) as { status?: string };
          errCode = errJson.status ?? "";
        } catch {
          // ignore
        }
        setMessages((prev) => prev.filter((m) => m.id !== assistantMsgId));
        if (errCode === "turn_limit") {
          setErrorText(t("errorTurnLimit"));
        } else if (response.status === 429) {
          setErrorText(t("errorRateLimit"));
        } else {
          setErrorText(t("errorGeneric"));
        }
        return;
      }

      if (!response.body) {
        setMessages((prev) => prev.filter((m) => m.id !== assistantMsgId));
        setErrorText(t("errorGeneric"));
        return;
      }

      const reader = response.body.getReader();
      const decoder = new TextDecoder();
      let buffer = "";
      let receivedAnyText = false;
      let pendingDelta = "";
      let rafId: number | null = null;

      const flushPendingDelta = () => {
        if (rafId !== null) {
          cancelAnimationFrame(rafId);
          rafId = null;
        }
        if (!pendingDelta) return;
        const deltaToFlush = pendingDelta;
        pendingDelta = "";
        setMessages((prev) =>
          prev.map((m) =>
            m.id === assistantMsgId ? { ...m, text: m.text + deltaToFlush } : m,
          ),
        );
      };

      const scheduleDeltaFlush = () => {
        if (rafId !== null) return;
        rafId = requestAnimationFrame(() => {
          rafId = null;
          flushPendingDelta();
        });
      };

      const applyEvent = (ev: ChatStreamEvent) => {
        if (ev.type === "token") {
          receivedAnyText = true;
          pendingDelta += ev.delta;
          scheduleDeltaFlush();
        } else if (ev.type === "slots") {
          flushPendingDelta();
          setMessages((prev) =>
            prev.map((m) =>
              m.id === assistantMsgId ? { ...m, slots: ev.slots } : m,
            ),
          );
        } else if (ev.type === "confirmation_required") {
          flushPendingDelta();
          setPendingAction(ev.action);
        } else if (ev.type === "action_result") {
          flushPendingDelta();
          setPendingAction(null);
        } else if (ev.type === "error") {
          flushPendingDelta();
          setErrorText(ev.message || t("errorGeneric"));
        }
      };

      try {
        while (true) {
          const { done, value } = await reader.read();
          if (done) break;
          buffer += decoder.decode(value, { stream: true });
          const { events, remainder } = parseSseFrames(buffer);
          buffer = remainder;
          for (const ev of events) {
            applyEvent(ev);
          }
        }

        if (buffer.trim()) {
          const { events } = parseSseFrames(`${buffer}\n\n`);
          for (const ev of events) {
            applyEvent(ev);
          }
        }
      } finally {
        flushPendingDelta();
      }

      // Remove empty assistant placeholder if pause happened at confirmation_required with no text
      if (!receivedAnyText) {
        setMessages((prev) =>
          prev.filter(
            (m) =>
              m.id !== assistantMsgId ||
              m.text.trim().length > 0 ||
              (m.slots && m.slots.length > 0),
          ),
        );
      }
    } catch (error) {
      if (error instanceof DOMException && error.name === "AbortError") {
        return;
      }
      setMessages((prev) => prev.filter((m) => m.id !== assistantMsgId));
      setErrorText(t("errorGeneric"));
    } finally {
      if (abortRef.current === controller) {
        abortRef.current = null;
      }
      setIsStreaming(false);
      inputRef.current?.focus();
    }
  }

  async function handleSubmit(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    const trimmed = input.trim();
    if (!trimmed || isStreaming || pendingAction) return;
    setInput("");
    await sendPayload(
      {
        threadId,
        locale,
        message: trimmed,
      },
      trimmed,
    );
  }

  async function handleQuickPrompt(promptText: string) {
    if (isStreaming || pendingAction) return;
    await sendPayload(
      {
        threadId,
        locale,
        message: promptText,
      },
      promptText,
    );
  }

  async function handleConfirmation(decision: "approve" | "reject") {
    if (!pendingAction || isStreaming) return;
    const actionId = pendingAction.actionId;
    setPendingAction(null);
    await sendPayload({
      threadId,
      locale,
      resume: { actionId, decision },
    });
  }

  function handleSlotSelect(slot: BookingSlot) {
    const prefix =
      locale === "uk"
        ? `Хочу забронювати ${slot.startIso} – ${slot.endIso}. Тип зйомки: Портрет, Локація: Прага, Ім’я: , Email: `
        : locale === "cs"
          ? `Chci rezervovat ${slot.startIso} – ${slot.endIso}. Typ focení: Portrét, Lokalita: Praha, Jméno: , Email: `
          : `I would like to book ${slot.startIso} to ${slot.endIso}. Shoot type: Portrait, Location: Prague, Name: , Email: `;
    setInput(prefix);
    inputRef.current?.focus();
  }

  function handleReset() {
    if (isStreaming) return;
    setThreadId(createUuid());
    setMessages([{ id: "welcome", role: "assistant", text: t("welcome") }]);
    setPendingAction(null);
    setErrorText(null);
    setInput("");
    inputRef.current?.focus();
  }

  return (
    <section
      id="lanafox-chat-dialog"
      className={styles.panel}
      role="dialog"
      aria-label={t("title")}
      aria-modal="false"
    >
      <header className={styles.header}>
        <div>
          <h2 className={styles.headerTitle}>{t("title")}</h2>
          <p className={styles.headerSubtitle}>{t("subtitle")}</p>
        </div>
        <div className={styles.headerActions}>
          <button
            type="button"
            className={styles.headerBtn}
            onClick={handleReset}
            disabled={isStreaming}
          >
            {t("newChat")}
          </button>
          <button
            type="button"
            className={styles.headerBtn}
            onClick={onClose}
            aria-label={t("closeLabel")}
          >
            <span aria-hidden="true">×</span>
          </button>
        </div>
      </header>

      <div
        ref={logRef}
        className={styles.messages}
        role="log"
        aria-live="polite"
        aria-relevant="additions text"
        aria-busy={isStreaming}
      >
        {messages.map((msg) => (
          <div
            key={msg.id}
            className={`${styles.bubbleRow} ${
              msg.role === "user" ? styles.userRow : styles.assistantRow
            }`}
          >
            {msg.text && (
              <div
                className={`${styles.bubble} ${
                  msg.role === "user" ? styles.userBubble : styles.assistantBubble
                }`}
              >
                <span className={styles.srOnly}>
                  {msg.role === "user"
                    ? t("speakerUser")
                    : t("speakerAssistant")}{" "}
                </span>
                {msg.text}
              </div>
            )}

            {msg.slots && msg.slots.length > 0 && (
              <div className={styles.slotsBox}>
                <p className={styles.slotsTitle}>{t("slotsTitle")}</p>
                <div className={styles.slotsGrid}>
                  {msg.slots.slice(0, 6).map((slot) => (
                    <button
                      key={slot.startIso}
                      type="button"
                      className={styles.slotBtn}
                      disabled={isStreaming || Boolean(pendingAction)}
                      onClick={() => handleSlotSelect(slot)}
                    >
                      {slot.label}
                    </button>
                  ))}
                </div>
              </div>
            )}
          </div>
        ))}

        {messages.length === 1 && !pendingAction && (
          <div className={styles.quickRow}>
            <button
              type="button"
              className={styles.quickChip}
              disabled={isStreaming}
              onClick={() => handleQuickPrompt(t("quickFaqPrompt"))}
            >
              {t("quickFaq")}
            </button>
            <button
              type="button"
              className={styles.quickChip}
              disabled={isStreaming}
              onClick={() => handleQuickPrompt(t("quickAvailabilityPrompt"))}
            >
              {t("quickAvailability")}
            </button>
            <button
              type="button"
              className={styles.quickChip}
              disabled={isStreaming}
              onClick={() => handleQuickPrompt(t("quickContactPrompt"))}
            >
              {t("quickContact")}
            </button>
          </div>
        )}

        {pendingAction && (
          <div
            className={styles.confirmCard}
            data-testid="chat-confirmation-card"
          >
            <h3
              ref={confirmHeadingRef}
              tabIndex={-1}
              className={styles.confirmTitle}
            >
              {pendingAction.kind === "booking"
                ? t("bookingConfirmTitle")
                : t("contactConfirmTitle")}
            </h3>
            {pendingAction.kind === "booking" ? (
              <>
                <ul className={styles.confirmList}>
                  <li>
                    <strong>{t("fieldSlot")}:</strong>{" "}
                    {pendingAction.booking.slotStartIso} –{" "}
                    {pendingAction.booking.slotEndIso}
                  </li>
                  <li>
                    <strong>{t("fieldShootType")}:</strong>{" "}
                    {pendingAction.booking.shootType}
                  </li>
                  <li>
                    <strong>{t("fieldLocation")}:</strong>{" "}
                    {pendingAction.booking.location}
                  </li>
                  <li>
                    <strong>{t("fieldName")}:</strong>{" "}
                    {pendingAction.booking.clientName}
                  </li>
                  <li>
                    <strong>{t("fieldEmail")}:</strong>{" "}
                    {pendingAction.booking.clientEmail}
                  </li>
                  {pendingAction.booking.notes && (
                    <li>
                      <strong>{t("fieldNotes")}:</strong>{" "}
                      {pendingAction.booking.notes}
                    </li>
                  )}
                </ul>
                <p className={styles.confirmNote}>{t("tentativeNote")}</p>
              </>
            ) : (
              <ul className={styles.confirmList}>
                <li>
                  <strong>{t("fieldName")}:</strong>{" "}
                  {pendingAction.contact.name}
                </li>
                <li>
                  <strong>{t("fieldEmail")}:</strong>{" "}
                  {pendingAction.contact.email}
                </li>
                <li>
                  <strong>{t("fieldMessage")}:</strong>{" "}
                  {pendingAction.contact.message}
                </li>
              </ul>
            )}

            <div className={styles.confirmActions}>
              <button
                type="button"
                className={styles.confirmPrimary}
                disabled={isStreaming}
                onClick={() => handleConfirmation("approve")}
              >
                {t("confirmBtn")}
              </button>
              <button
                type="button"
                className={styles.confirmSecondary}
                disabled={isStreaming}
                onClick={() => handleConfirmation("reject")}
              >
                {t("cancelBtn")}
              </button>
            </div>
          </div>
        )}

        {errorText && (
          <div className={styles.alertError} role="alert">
            {errorText}
          </div>
        )}
      </div>

      {isStreaming && (
        <p className={styles.statusPending} aria-live="polite">
          {t("sending")}
        </p>
      )}

      <form className={styles.composer} onSubmit={handleSubmit}>
        <label htmlFor="lanafox-chat-input" className={styles.srOnly}>
          {t("inputLabel")}
        </label>
        <input
          ref={inputRef}
          id="lanafox-chat-input"
          type="text"
          className={styles.input}
          maxLength={CHAT_MAX_MESSAGE_LENGTH}
          placeholder={t("inputPlaceholder")}
          value={input}
          disabled={isStreaming || Boolean(pendingAction)}
          onChange={(e) => setInput(e.target.value)}
        />
        <button
          type="submit"
          className={styles.sendBtn}
          disabled={isStreaming || Boolean(pendingAction) || !input.trim()}
        >
          {t("send")}
        </button>
      </form>
      <p className={styles.recaptchaNotice}>
        {t.rich("privacyNotice", {
          privacy: (chunks) => (
            <a href={href(locale, "privacy-policy")}>{chunks}</a>
          ),
        })}
      </p>
    </section>
  );
}
