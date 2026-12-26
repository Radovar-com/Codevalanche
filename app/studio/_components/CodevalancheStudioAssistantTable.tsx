"use client"

import { useEffect, useRef, useState, type ReactNode } from "react"
import { CODEVALANCHE_STUDIO_ERROR_CODE, CodevalancheStudioError } from "./codevalancheStudioErrors.ts"
import { Check, Copy, Maximize2 } from "@/components/ui/icons"

import { Button } from "@/components/ui/button"
import { Dialog, DialogContent, DialogTitle, DialogTrigger } from "@/components/ui/dialog"
import { translateCodevalancheStudio as studioT } from "@/lib/localization/codevalancheStudioLocalization"

const COPIED_FEEDBACK_MS = 1_600

function cellText(cell: HTMLTableCellElement): string {
  // A line break inside a cell holds no text of its own: without a space its two lines become one word or number.
  const copy = cell.cloneNode(true) as HTMLTableCellElement
  for (const line of copy.querySelectorAll("br")) line.replaceWith(" ")
  return (copy.textContent ?? "").replace(/\s+/gu, " ").trim()
}

function escapeHtml(text: string): string {
  return text.replace(/[&<>"]/gu, (character) => (
    character === "&" ? "&amp;" : character === "<" ? "&lt;" : character === ">" ? "&gt;" : "&quot;"
  ))
}

/**
 * A rendered table as the two clipboard flavours a paste target picks from:
 * GitHub markdown for plain text (a chat, an editor) and a bare `<table>` for
 * rich text (a document, a spreadsheet). Built from the cells' TEXT, so no
 * class, link or attribute of the page travels with it.
 */
function serializeCodevalancheAssistantTable(table: HTMLTableElement): { markdown: string; html: string } {
  const rows = Array.from(table.rows).map((row) => Array.from(row.cells).map(cellText))
  const width = Math.max(1, ...rows.map((row) => row.length))
  const pad = (row: string[]) => [...row, ...Array.from({ length: width - row.length }, () => "")]
  const line = (row: string[]) => `| ${pad(row).map((cell) => cell.replace(/(\\*)\|/gu, "$1$1\\|")).join(" | ")} |`
  const headerCount = table.tHead?.rows.length ?? 0
  const header = headerCount ? rows.slice(0, headerCount) : [rows[0] ?? []]
  const body = rows.slice(header.length)
  const markdown = [
    ...header.map(line),
    `| ${Array.from({ length: width }, () => "---").join(" | ")} |`,
    ...body.map(line),
  ].join("\n")
  const htmlRow = (row: string[], tag: "th" | "td") => `<tr>${pad(row).map((cell) => `<${tag}>${escapeHtml(cell)}</${tag}>`).join("")}</tr>`
  const html = `<table><thead>${header.map((row) => htmlRow(row, "th")).join("")}</thead><tbody>${body.map((row) => htmlRow(row, "td")).join("")}</tbody></table>`
  return { markdown, html }
}

async function writeTableToClipboard(table: HTMLTableElement): Promise<void> {
  const { markdown, html } = serializeCodevalancheAssistantTable(table)
  const clipboard = navigator.clipboard
  if (!clipboard) throw new CodevalancheStudioError(CODEVALANCHE_STUDIO_ERROR_CODE.clipboardUnavailable, "no clipboard")
  if (typeof ClipboardItem === "function" && typeof clipboard.write === "function") {
    try {
      await clipboard.write([new ClipboardItem({
        "text/plain": new Blob([markdown], { type: "text/plain" }),
        "text/html": new Blob([html], { type: "text/html" }),
      })])
      return
    } catch {
      // Some hosts refuse rich clipboard writes; the markdown alone still helps.
    }
  }
  await clipboard.writeText(markdown)
}

/**
 * A table in an answer ("like Codex", owner 13 Oct 2026). It keeps scrolling
 * sideways inside its own box -- and that box takes keyboard focus for it.
 * Over its header row, revealed on hover or focus and always shown on touch,
 * sit Copy (markdown + HTML) and Expand, which opens the same table in a
 * near-full-window dialog with its own scrolling, Escape to close, and focus
 * held inside and handed back.
 */
export function CodevalancheStudioAssistantTable({ children }: { children?: ReactNode }) {
  const tableRef = useRef<HTMLTableElement | null>(null)
  const expandRef = useRef<HTMLButtonElement | null>(null)
  const [copied, setCopied] = useState(false)
  const copiedResetTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null)
  useEffect(() => () => {
    if (copiedResetTimerRef.current) clearTimeout(copiedResetTimerRef.current)
  }, [])

  function handleCopy() {
    const table = tableRef.current
    if (!table) return
    void writeTableToClipboard(table).then(() => {
      setCopied(true)
      if (copiedResetTimerRef.current) clearTimeout(copiedResetTimerRef.current)
      copiedResetTimerRef.current = setTimeout(() => setCopied(false), COPIED_FEEDBACK_MS)
    }, () => undefined)
  }

  return (
    <Dialog>
      <div className="cv-response-block cv-agent-table-frame">
        <div className="cv-agent-table-actions" data-copied={copied ? "true" : "false"}>
          <Button
            variant="unstyled"
            size="unstyled"
            type="button"
            onClick={handleCopy}
            className="cv-agent-table-action"
            aria-label={studioT(copied ? "studio.message.table.copied" : "studio.message.table.copy")}
            title={studioT(copied ? "studio.message.table.copied" : "studio.message.table.copy")}
          >
            {copied ? <Check className="size-[var(--cv-icon)]" aria-hidden="true" /> : <Copy className="size-[var(--cv-icon)]" aria-hidden="true" />}
          </Button>
          <DialogTrigger asChild>
            <Button
              ref={expandRef}
              variant="unstyled"
              size="unstyled"
              type="button"
              className="cv-agent-table-action"
              aria-label={studioT("studio.message.table.expand")}
              title={studioT("studio.message.table.expand")}
            >
              <Maximize2 className="size-[var(--cv-icon)]" aria-hidden="true" />
            </Button>
          </DialogTrigger>
        </div>
        <div className="cv-agent-table" tabIndex={0} role="group" aria-label={studioT("studio.message.table.region")}>
          <table ref={tableRef} className="cv-agent-table-grid">{children}</table>
        </div>
        <DialogContent
          closeLabel={studioT("studio.core.close")}
          className="cv-agent-table-dialog flex max-h-[var(--cv-size-assistant-markdown-media-max-h)] w-[var(--cv-size-assistant-table-w)] max-w-[var(--cv-size-assistant-table-max-w)] flex-col gap-2 p-3 pt-[calc(var(--cv-space-8)+var(--cv-space-3))] sm:max-w-[var(--cv-size-assistant-table-max-w)]"
          data-testid="studio-assistant-table-dialog"
          onCloseAutoFocus={(event) => {
            event.preventDefault()
            expandRef.current?.focus()
          }}
        >
          <DialogTitle className="sr-only">{studioT("studio.message.table.region")}</DialogTitle>
          <div className="cv-agent-table cv-agent-table-dialog-scroll" tabIndex={0} role="group" aria-label={studioT("studio.message.table.region")}>
            <table className="cv-agent-table-grid">{children}</table>
          </div>
        </DialogContent>
      </div>
    </Dialog>
  )
}
