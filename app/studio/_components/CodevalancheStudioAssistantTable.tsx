"use client"

import { useEffect, useLayoutEffect, useRef, useState, type ReactNode, type RefObject } from "react"
import { CODEVALANCHE_STUDIO_ERROR_CODE, CodevalancheStudioError } from "./codevalancheStudioErrors.ts"
import { Check, Copy, Maximize2 } from "@/components/ui/icons"

import { Button } from "@/components/ui/button"
import { Dialog, DialogContent, DialogTitle, DialogTrigger } from "@/components/ui/dialog"
import { translateCodevalancheStudio as studioT } from "@/lib/localization/codevalancheStudioLocalization"

const COPIED_FEEDBACK_MS = 1_600

function cellText(cell: HTMLTableCellElement): string {
  // A line break inside a cell holds no text of its own: without a space its two lines become one word or number.
  const copy = cell.cloneNode(true) as HTMLTableCellElement
  // KaTeX renders the same value in MathML, a TeX annotation and visual spans.
  // Keep the source once for both clipboard formats, without changing the displayed cell.
  for (const formula of copy.querySelectorAll(".katex")) {
    const source = formula.querySelector('annotation[encoding="application/x-tex"]')?.textContent
    if (source) formula.replaceWith(source)
  }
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

// Each answer may contain several tables sharing one clipboard. Keep no cell contents here.
const latestTableCopy = new WeakMap<Document, symbol>()

async function writeTableToClipboard({ markdown, html }: ReturnType<typeof serializeCodevalancheAssistantTable>, isCurrent: () => boolean): Promise<void> {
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
      // A late refusal must not overwrite a newer copy with this older snapshot.
      if (!isCurrent()) return
    }
  }
  await clipboard.writeText(markdown)
}

// The same cells stay mounted across resizes. Visual labels are generated from
// the headings, so links, emphasis, math and the two clipboard formats survive.
const CARD_LAYOUT = [
  "data-[cards]:!border-transparent data-[cards]:!rounded-none data-[cards]:[&_table]:block",
  "data-[cards]:[&_thead]:sr-only data-[cards]:[&_tbody]:grid data-[cards]:[&_tbody]:grid-cols-1",
  "data-[cards=pair]:[&_tbody]:grid-cols-2 data-[cards]:[&_tbody]:gap-2",
  "data-[cards]:[&_tbody_tr]:block data-[cards]:[&_tbody_tr]:min-w-0 data-[cards]:[&_tbody_tr]:p-3",
  "data-[cards]:[&_tbody_tr]:rounded-[var(--cv-chat-radius)] data-[cards]:[&_tbody_tr]:!border",
  "data-[cards]:[&_tbody_tr]:border-[var(--cv-border-subtle)] data-[cards]:[&_tbody_tr]:bg-[var(--cv-chat-surface)]",
  "data-[cards]:[&_td]:block data-[cards]:[&_td]:!p-0 data-[cards]:[&_td]:!border-0 data-[cards]:[&_td]:!text-start",
  "data-[cards]:[&_td]:[overflow-wrap:anywhere] data-[cards]:[&_td]:text-platform-body",
  "data-[cards]:[&_td:first-child]:font-semibold data-[cards]:[&_td:first-child]:mb-1",
  "data-[cards]:[&_td[data-field]]:before:content-[attr(data-field)] data-[cards]:[&_td[data-field]]:before:me-1",
  "data-[cards]:[&_td[data-field]]:before:text-platform-caption data-[cards]:[&_td[data-field]]:before:text-[var(--cv-fg-muted)]",
].join(" ")

function TableGrid({ children, source }: { children: ReactNode; source?: RefObject<HTMLTableElement | null> }) {
  useLayoutEffect(() => {
    // Only the inline grid adapts. Expand keeps every column in a scrollable table.
    const table = source?.current
    const box = table?.parentElement
    if (!table || !box) return
    const head = table.tHead?.rows[0]
    const rows = table.tBodies[0]?.rows
    if (!head || !rows?.length) { delete box.dataset.cards; return }
    const headings = Array.from(head.cells, cellText)
    let width = 0
    const layout = () => {
      if (!box.clientWidth || box.clientWidth === width) return
      width = box.clientWidth
      // Measure as a table, never as the cards from the previous width.
      delete box.dataset.cards
      if (table.scrollWidth <= width) return
      const em = parseFloat(getComputedStyle(table).fontSize)
      for (const row of rows) {
        for (const cell of row.cells) {
          const label = headings[cell.cellIndex]
          if (cell.cellIndex && label) cell.dataset.field = label
          else delete cell.dataset.field
        }
      }
      box.dataset.cards = rows.length > 1 && width >= 34 * em ? "pair" : "single"
    }
    layout()
    const observer = new ResizeObserver(layout)
    observer.observe(box)
    return () => observer.disconnect()
  }, [children, source])

  return <div className={`cv-agent-table ${source ? "" : "cv-agent-table-dialog-scroll"} ${CARD_LAYOUT}`}
    tabIndex={0} role="group" aria-label={studioT("studio.message.table.region")}>
    <table ref={source} className="cv-agent-table-grid [word-break:normal] [overflow-wrap:normal]">{children}</table>
  </div>
}

export function CodevalancheStudioAssistantTable({ children }: { children?: ReactNode }) {
  const tableRef = useRef<HTMLTableElement | null>(null)
  const expandRef = useRef<HTMLButtonElement | null>(null)
  const [copyStatus, setCopyStatus] = useState<"idle" | { copiedHtml: string } | "failed">("idle")
  const copied = typeof copyStatus === "object"
  const copiedResetTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null)
  // The same answer can gain rows before or after a clipboard confirmation.
  // Compare only while showing a check. A new React tree can still carry the same cells.
  useLayoutEffect(() => {
    const table = tableRef.current
    if (!table || typeof copyStatus !== "object") return
    if (serializeCodevalancheAssistantTable(table).html !== copyStatus.copiedHtml) setCopyStatus("idle")
  }, [children, copyStatus])
  useEffect(() => () => {
    if (copiedResetTimerRef.current) clearTimeout(copiedResetTimerRef.current)
  }, [])

  async function handleCopy() {
    const table = tableRef.current
    if (!table) return
    const attempt = Symbol()
    latestTableCopy.set(table.ownerDocument, attempt)
    const isCurrent = () => tableRef.current === table && latestTableCopy.get(table.ownerDocument) === attempt
    if (copiedResetTimerRef.current) clearTimeout(copiedResetTimerRef.current)
    setCopyStatus("idle")
    let snapshot: ReturnType<typeof serializeCodevalancheAssistantTable>
    try {
      snapshot = serializeCodevalancheAssistantTable(table)
      await writeTableToClipboard(snapshot, isCurrent)
    } catch {
      if (isCurrent()) setCopyStatus("failed")
      return
    }
    if (!isCurrent()) return
    setCopyStatus({ copiedHtml: snapshot.html })
    copiedResetTimerRef.current = setTimeout(() => setCopyStatus("idle"), COPIED_FEEDBACK_MS)
  }

  return (
    <Dialog>
      <div className="cv-response-block cv-agent-table-frame">
        <div className="cv-agent-table-actions !static ms-auto mb-1 !flex w-fit !opacity-100" data-copied={copied ? "true" : "false"}>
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
        <TableGrid source={tableRef}>{children}</TableGrid>
        {copyStatus === "failed" ? (
          <div role="status" className="mt-1 text-platform-body">{studioT("studio.artifacts.copyFailed")}</div>
        ) : null}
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
          <TableGrid>{children}</TableGrid>
        </DialogContent>
      </div>
    </Dialog>
  )
}
