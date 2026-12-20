"use client"
import type { ComponentProps } from "react"
import { CODEVALANCHE_STUDIO_CHAT_CONTENT_COLUMN_CLASS } from "./codevalancheStudioChatPanelShared"

export const COMPOSER_SURFACE_BOTTOM_RADIUS_CLASS = "rounded-b-[var(--cv-radius-surface)]"
export const COMPOSER_SURFACE_RADIUS_CLASS = "rounded-[var(--cv-radius-surface)]"

// WebKitGTK can deliver a pointer event before older keystrokes. Giving
// the button focus then loses the tail and each queued Space clicks Send.
export function guardWebKitComposerClick(form: HTMLFormElement | null) {
  if (!form || !/Linux/.test(navigator.userAgent) || !/AppleWebKit/.test(navigator.userAgent)
    || /Chrome|Chromium|Android/.test(navigator.userAgent)) return
  const lifecycle = new AbortController()
  const options = { capture: true, signal: lifecycle.signal }
  // Keystrokes wait in WebKit's queue while each one is handled. On a long
  // conversation, right after an answer, one key can take far longer than
  // 120 ms, so a fixed quiet window sent half the words (1.1.86 probe, 5/10).
  // The window grows with the last gap between delivered keys and with how
  // late the last key arrived; it never exceeds 1.5 s.
  const minimumQuietMs = 120
  const maximumQuietMs = 1500
  let lastKey = -Infinity
  let lastGap = 0
  let lastLatency = 0
  let pending: { editor: HTMLTextAreaElement; stamp: number; resume: () => void } | null = null
  let timer: number | undefined
  function quietMs() {
    return Math.min(maximumQuietMs, Math.max(minimumQuietMs, lastGap * 1.5, lastLatency + minimumQuietMs))
  }
  function cancel() {
    window.clearTimeout(timer)
    pending = null
  }
  function waitForKeys() {
    window.clearTimeout(timer)
    timer = window.setTimeout(() => {
      const request = pending
      cancel()
      if (!request || !form?.isConnected || document.activeElement !== request.editor
        || request.editor.form !== form || request.editor.readOnly) return
      request.resume()
    }, quietMs())
  }
  form.addEventListener("keydown", event => {
    if (!(event.target instanceof HTMLTextAreaElement)) return
    const now = performance.now()
    const gap = now - lastKey
    // A pause longer than the cap is the person thinking, not a queue.
    lastGap = gap <= maximumQuietMs ? gap : 0
    const latency = now - event.timeStamp
    lastLatency = latency > 0 && latency <= maximumQuietMs ? latency : 0
    lastKey = now
    if (!pending) return
    // A genuinely new edit never belongs to the previous click.
    if (event.timeStamp > pending.stamp || event.isComposing || event.key === "Enter" || event.key === "Escape") cancel()
    else waitForKeys()
  }, options)
  function pointer(event: MouseEvent) {
    const editor = document.activeElement
    const button = event.target instanceof Element ? event.target.closest("button") : null
    if (event.button !== 0 || !event.detail || !button || button.type !== "submit" || button.form !== form
      || !(editor instanceof HTMLTextAreaElement) || editor.form !== form) return
    if (event.type === "mousedown") {
      event.preventDefault()
    } else if (pending || performance.now() - lastKey < quietMs()) {
      event.preventDefault()
      if (!pending) {
        pending = { editor, stamp: event.timeStamp, resume() {
          if (form && button.form === form && button.type === "submit" && !button.disabled) form.requestSubmit(button)
        } }
        waitForKeys()
      }
    }
  }
  form.addEventListener("mousedown", pointer, options)
  form.addEventListener("click", pointer, options)
  // The sidebar starts switching on pointerdown, before click. Keep the
  // original editor mounted and focused until its older keystrokes land.
  // Replay only a completed primary click on the same live destination.
  function navigate(event: MouseEvent) {
    if (event.defaultPrevented || event.button !== 0 || event.ctrlKey || event.metaKey || event.altKey || event.shiftKey) return
    const editor = document.activeElement
    if (!(editor instanceof HTMLTextAreaElement) || editor.form !== form || editor.readOnly) return
    if (event.type === "pointerdown" && pending) cancel()
    if (performance.now() - lastKey >= quietMs() || !(event.target instanceof Element)) return
    const target = event.target.closest<HTMLElement>('a[data-codevalanche-sidebar-row],button.cv-tab-main[role="tab"]')
    if (!target || (event.type === "click" && event.detail === 0)) return
    event.stopPropagation()
    if (event.type === "pointerdown") return
    event.preventDefault()
    if (event.type !== "click") return
    const href = target.getAttribute("href")
    pending = { editor, stamp: event.timeStamp, resume() {
      if (target.isConnected && target.getAttribute("href") === href) target.click()
    } }
    waitForKeys()
  }
  document.addEventListener("pointerdown", navigate, options)
  document.addEventListener("mousedown", navigate, options)
  document.addEventListener("click", navigate, options)
  window.addEventListener("blur", cancel, { signal: lifecycle.signal })
  for (const type of ["focusout", "paste", "drop", "compositionstart", "submit"]) {
    form.addEventListener(type, cancel, options)
  }
  return () => { lifecycle.abort(); cancel() }
}

/**
 * The composer's form. The start page draws it exactly as a conversation does
 * (owner, 9 Nov 2026): at the bottom, in the conversation's column and width.
 */
export function CodevalancheStudioComposerForm({ isNewConversationDraft: _isNewConversationDraft, hasComposerTopChrome = false, ...props }: ComponentProps<"form"> & {
  isNewConversationDraft: boolean; hasComposerTopChrome?: boolean
}) {
  return <form {...props} className={[
        "relative z-10 shrink-0 scroll-mt-4",
        `${CODEVALANCHE_STUDIO_CHAT_CONTENT_COLUMN_CLASS} bg-[var(--codevalanche-studio-panel-bg)] pb-[var(--codevalanche-density-composer-footer-padding-end)] ${hasComposerTopChrome ? "pt-0" : "pt-[var(--codevalanche-density-composer-footer-padding)]"}`,
    ].join(" ")} />
}

export function CodevalancheStudioComposerSurface({ isNewConversationDraft, isDraggingFiles = false, children, ...props }: ComponentProps<"div"> & {
  isNewConversationDraft: boolean; isDraggingFiles?: boolean
}) {
  return <div {...props} className={[
        "relative z-10 transition-colors",
        // The start page draws the same box as a conversation (owner, 9 Nov 2026).
        "py-[var(--codevalanche-density-composer-editor-padding-bottom)] pl-[var(--codevalanche-density-composer-editor-padding-x)] pr-[var(--codevalanche-density-composer-editor-padding-x-end)]",
        "cv-composer-surface border shadow-sm bg-[var(--cv-surface-raised)] focus-within:bg-[var(--cv-surface-raised)]",
        COMPOSER_SURFACE_RADIUS_CLASS,
        isNewConversationDraft && isDraggingFiles
            ? "ring-1 ring-[var(--codevalanche-teal)]/50"
            : "",
        isDraggingFiles
            ? "border-[var(--codevalanche-teal)] bg-[var(--cv-surface-raised)] shadow-md"
            : "codevalanche-composer-edge",
    ].join(" ")}>
    <div className="relative">{children}</div>
  </div>
}
