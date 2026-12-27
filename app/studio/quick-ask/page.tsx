"use client"

import { useCallback, useEffect, useRef } from "react"

import { CodevalancheQuickAskSurface } from "@/app/studio/_components/CodevalancheQuickAskSurface"
import {
  CODEVALANCHE_QUICK_ASK_CLOSE_ROUTE,
  CODEVALANCHE_QUICK_ASK_SHOWN_EVENT,
  onQuickAskShown,
} from "@/lib/desktop/codevalancheDesktopQuickAsk"

function dismissQuickAsk() {
  window.location.assign(CODEVALANCHE_QUICK_ASK_CLOSE_ROUTE)
}

/**
 * W6-TRAY (item 22): the Quick Ask box.
 *
 * Shown by the desktop shell in a small always-on-top window
 * (`desktop/src-tauri/src/desktop_integration/quick_ask.rs`). It holds no
 * authority of its own: Enter NAVIGATES to `/studio/quick-ask/send?text=…`,
 * Esc to `/studio/quick-ask/close`, and the shell cancels both navigations
 * before any request is made. The text goes to the Studio, which sends it
 * through its own composer as a new conversation in the project on screen —
 * the same harness, model and approvals a typed message gets.
 */
export default function CodevalancheQuickAskPage() {
  const fieldRef = useRef<HTMLTextAreaElement | null>(null)

  const selection = useRef<[number, number] | null>(null)
  const attachField = useCallback((field: HTMLTextAreaElement | null) => {
    const previous = fieldRef.current
    if (!field && previous) selection.current = [previous.selectionStart, previous.selectionEnd]
    fieldRef.current = field
    if (field) {
      field.focus()
      if (selection.current) field.setSelectionRange(...selection.current)
    }
  }, [])

  useEffect(() => {
    // The shell hides the window instead of closing it; each time it comes
    // back the field is focused again, with whatever was left in it selected.
    const onShown = onQuickAskShown(() => {
      fieldRef.current?.focus()
      fieldRef.current?.select()
    })
    // The usual Escape handler lives on the field. A failed field can leave
    // this always-on-top window focused on Retry or on the document itself.
    const onMissingFieldKey = (event: KeyboardEvent) => {
      if (fieldRef.current || event.key !== "Escape" || event.defaultPrevented || event.isComposing) return
      event.preventDefault()
      dismissQuickAsk()
    }
    window.addEventListener(CODEVALANCHE_QUICK_ASK_SHOWN_EVENT, onShown)
    window.addEventListener("keydown", onMissingFieldKey)
    return () => {
      window.removeEventListener(CODEVALANCHE_QUICK_ASK_SHOWN_EVENT, onShown)
      window.removeEventListener("keydown", onMissingFieldKey)
    }
  }, [])

  return (
    <CodevalancheQuickAskSurface
      as="main"
      className="h-screen w-screen"
      fieldRef={attachField}
      onSubmit={(_text, href) => window.location.assign(href)}
      onDismiss={dismissQuickAsk}
    />
  )
}
