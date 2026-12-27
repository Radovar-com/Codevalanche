"use client"

import { useEffect } from "react"

import {
  CODEVALANCHE_DESKTOP_SHELL_INBOX_EVENT,
  onDesktopInbox,
  drainCodevalancheDesktopShellInbox,
  type CodevalancheDesktopShellInboxMessage,
} from "@/lib/desktop/codevalancheDesktopQuickAsk"
import { getStateNotificationClient } from "@/lib/desktop/notifications/stateNotificationClient"

/**
 * W6-TRAY (items 21–23): what the desktop shell asks of the Studio — the
 * tray's "New conversation", a `codevalanche://` link, a Quick Ask.
 *
 * The shell appends to `window.__codevalancheDesktopInbox` and announces it;
 * this drains the array on every announcement AND once on mount, because a
 * link that launched the app may have arrived before the Studio rendered.
 * Each message is read against its exact shape and anything else is dropped
 * (`readCodevalancheDesktopShellInboxMessage`). Outside the desktop app the
 * array never exists and this does nothing.
 *
 * Registers once; `handlerRef` is refreshed by the caller on every render so
 * the live handler (live workspace, live router) answers.
 */
export function useCodevalancheDesktopShellInbox(handlerRef: {
  readonly current: (message: CodevalancheDesktopShellInboxMessage) => void
}) {
  useEffect(() => {
    const drain = () => {
      for (const message of drainCodevalancheDesktopShellInbox()) {
        if (message.kind === "journal-ready") getStateNotificationClient().notifyJournalVerified(message.journalVerificationRevision)
        else handlerRef.current(message)
      }
    }
    const onInbox = onDesktopInbox(drain)
    window.addEventListener(CODEVALANCHE_DESKTOP_SHELL_INBOX_EVENT, onInbox)
    drain()
    return () => window.removeEventListener(CODEVALANCHE_DESKTOP_SHELL_INBOX_EVENT, onInbox)
  }, [handlerRef])
}
