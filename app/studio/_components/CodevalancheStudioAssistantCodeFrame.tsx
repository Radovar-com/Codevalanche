"use client"

import { useLayoutEffect, useRef, useState, type ReactNode } from "react"
import { Check, CodeXml, Copy, WrapText } from "@/components/ui/icons"

import { Button } from "@/components/ui/button"
import { copyTextToClipboard } from "./containers/agentChatContainerHelpers"
import { translateCodevalancheStudio as studioT } from "@/lib/localization/codevalancheStudioLocalization"

/** Longer blocks fold to their first lines (`app/studio-presentation.css` draws the fold). */
const CODEVALANCHE_ASSISTANT_CODE_COLLAPSE_LINES = 30

// Long enough to be read after the pointer has already moved on.
const COPIED_FEEDBACK_MS = 1_600

/**
 * The frame around a fenced block in an answer ("like Codex", owner 13 Oct
 * 2026): a header with the `</>` glyph and the fence's language on the left,
 * and two icon buttons on the right that are always visible -- wrap long
 * lines, and copy. A block longer than 30 lines folds to its first 20 under a
 * soft fade with "Show all"; copy always copies the whole block, folded or
 * not. Fold and wrap are this block's own state, so they survive every
 * re-render while the answer streams.
 *
 * The children are the `<code>` element itself (the message body owns the
 * highlighting). Its direct parent is this frame, so a reader that asks the
 * code's parent for "Copy code block" finds it.
 *
 * DOM contract the response gallery reads: the language label is this
 * block's first non-tools SPAN child, and it exists only when the fence named
 * a language.
 */
export function CodevalancheStudioAssistantCodeFrame(input: {
  language: string | null
  /** The exact text Copy puts on the clipboard. */
  copyText: string
  lineCount: number
  children: ReactNode
}) {
  const [copyStatus, setCopyStatus] = useState<"idle" | "copied" | "failed">("idle")
  const copied = copyStatus === "copied"
  const copyAttemptRef = useRef(0)
  const [wrapped, setWrapped] = useState(false)
  const [expanded, setExpanded] = useState(false)
  const copiedResetTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null)
  useLayoutEffect(() => {
    // A streaming block can grow before the clipboard confirms its old contents.
    setCopyStatus("idle")
    return () => {
      copyAttemptRef.current++
      if (copiedResetTimerRef.current) clearTimeout(copiedResetTimerRef.current)
    }
  }, [input.copyText])
  const foldable = input.lineCount > CODEVALANCHE_ASSISTANT_CODE_COLLAPSE_LINES
  // Keep short commands beside the tools. For multiline output, give every
  // line the full reading width without inventing a language label.
  const toolsAbove = !input.language && input.lineCount > 1

  async function handleCopy() {
    if (!input.copyText.trim()) return
    const attempt = ++copyAttemptRef.current
    const didCopy = await copyTextToClipboard(input.copyText).catch(() => false)
    if (attempt !== copyAttemptRef.current) return
    setCopyStatus(didCopy ? "copied" : "failed")
    if (copiedResetTimerRef.current) clearTimeout(copiedResetTimerRef.current)
    copiedResetTimerRef.current = didCopy
      ? setTimeout(() => setCopyStatus("idle"), COPIED_FEEDBACK_MS)
      : null
  }
  return (
    <span
      dir="ltr"
      className={`cv-response-block cv-agent-code-block${toolsAbove
        ? " [&>.cv-agent-code]:!col-span-full [&>.cv-agent-code]:!row-start-2 [&>.cv-agent-code]:!pt-0 [&>.cv-agent-code]:!pe-[var(--cv-chat-card-pad-x)]"
        : ""}`}
      data-wrapped={wrapped ? "true" : "false"}
      data-folded={foldable && !expanded ? "true" : "false"}
    >
      {input.language ? (
        <span className="cv-agent-code-label">
          <CodeXml className="cv-agent-code-label-icon" aria-hidden="true" />
          {input.language}
        </span>
      ) : null}
      <span className="cv-agent-code-tools">
        <Button
          variant="unstyled"
          size="unstyled"
          type="button"
          onClick={() => setWrapped((value) => !value)}
          className="cv-agent-code-tool cv-agent-code-wrap"
          aria-pressed={wrapped}
          aria-label={studioT("studio.message.code.wrapLabel")}
          title={studioT("studio.message.code.wrapLabel")}
        >
          <WrapText className="size-[var(--cv-icon)]" aria-hidden="true" />
        </Button>
        <Button
          variant="unstyled"
          size="unstyled"
          type="button"
          onClick={handleCopy}
          className="cv-agent-code-tool cv-agent-code-copy"
          data-copied={copied ? "true" : "false"}
          aria-label={studioT(copied ? "studio.message.codeCopiedLabel" : "studio.message.codeCopyLabel")}
          title={studioT(copied ? "studio.message.codeCopied" : "studio.message.codeCopyTitle")}
        >
          {copied ? <Check className="size-[var(--cv-icon)]" aria-hidden="true" /> : <Copy className="size-[var(--cv-icon)]" aria-hidden="true" />}
        </Button>
      </span>
      {copyStatus === "failed" ? (
        <span role="status" className="block px-3 pb-2 text-platform-body">
          {studioT("studio.core.copyIsBlockedInThisBrowserSelectTheMessageTextAndCopyItManually")}
        </span>
      ) : null}
      {input.children}
      {foldable ? (
        <Button
          variant="unstyled"
          size="unstyled"
          type="button"
          onClick={() => setExpanded((value) => !value)}
          className="cv-agent-code-fold"
          aria-expanded={expanded}
        >
          {expanded
            ? studioT("studio.message.code.showLess")
            : studioT("studio.message.code.showAll", { count: input.lineCount })}
        </Button>
      ) : null}
    </span>
  )
}
