"use client";

import dynamic from "next/dynamic";
import { useRef, useState } from "react";
import { useTranslations } from "next-intl";
import styles from "./ChatWidget.module.css";

const LazyChatPanel = dynamic(
  () => import("./ChatPanel").then((mod) => mod.ChatPanel),
  { ssr: false },
);

export function ChatWidget() {
  const t = useTranslations("Chat");
  const [open, setOpen] = useState(false);
  const launcherRef = useRef<HTMLButtonElement | null>(null);

  function handleClose() {
    setOpen(false);
    launcherRef.current?.focus();
  }

  return (
    <>
      {open && <LazyChatPanel onClose={handleClose} />}
      <button
        ref={launcherRef}
        type="button"
        className={styles.launcher}
        aria-expanded={open}
        aria-controls="lanafox-chat-dialog"
        aria-label={open ? t("closeLabel") : t("openLabel")}
        onClick={() => setOpen((prev) => !prev)}
      >
        <svg
          className={styles.launcherIcon}
          viewBox="0 0 24 24"
          fill="none"
          stroke="currentColor"
          strokeWidth="2"
          strokeLinecap="round"
          strokeLinejoin="round"
          aria-hidden="true"
        >
          <path d="M21 15a2 2 0 0 1-2 2H7l-4 4V5a2 2 0 0 1 2-2h14a2 2 0 0 1 2 2z" />
        </svg>
        <span>{t("buttonText")}</span>
      </button>
    </>
  );
}
