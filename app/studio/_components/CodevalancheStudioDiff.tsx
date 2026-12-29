"use client"

import { useEffect, useId, useLayoutEffect, useMemo, useRef, useState, type CSSProperties } from "react"
import { useCodevalancheStudioLocalization } from "@/lib/localization/codevalancheStudioLocalization.ts"
import { Button } from "@/components/ui/button"
import { Textarea } from "@/components/ui/textarea"
import { readCodevalancheWebStorageItem, writeCodevalancheWebStorageItem } from "@/lib/ui/codevalancheRenamedWebStorage.ts"
import type { DiffEditableFragment } from "./CodevalancheStudioDiffFragmentEditor"
import {
  buildCodevalancheStudioCompleteHunkClipboardText,
  computeCodevalancheStudioDiffWindow,
  createCodevalancheStudioVirtualizedDiffCopyController,
  CODEVALANCHE_STUDIO_DIFF_ROW_HEIGHT as ROW_HEIGHT,
} from "./codevalancheStudioDiffWindowing.ts"
import {
  buildDiffRows,
  wordChanges,
  highlightDiffLine,
  isDiffHighlighterReady,
  loadDiffHighlighter,
  parseDiffPatch,
  projectDiffHunk,
  type DiffLine,
  type DiffSourceRow,
} from "./codevalancheStudioDiffModel.ts"

export type CodevalancheStudioDiffMode = "unified" | "split"

const viewKey = "codevalanche.diff.view.v1"
function savedView() {
  // An optional display preference: unreadable storage means the default view.
  const value = readCodevalancheWebStorageItem(() => globalThis.localStorage, viewKey)
  const split = value === "split" || value === "split-only"
  return { mode: (split ? "split" : "unified") as CodevalancheStudioDiffMode, only: value === "split-only" || value === "unified-only" }
}

export type CodevalancheStudioDiffLineCommentInput = {
  readonly path: string
  readonly line: number
  readonly body: string
}

export type CodevalancheStudioDiffProps = {
  patch?: string
  lines?: readonly DiffLine[]
  header?: string
  oldStart?: number
  newStart?: number
  path?: string
  truncated?: boolean
  copyText?: string | null
  viewportTestId?: string
  readingPlace?: { key: string; positions: Map<string, { patch: string; view: string; top: number; left: number }> }
  onEditHunk?: (fragment: DiffEditableFragment) => void
  onAddLineComment?: (input: CodevalancheStudioDiffLineCommentInput) => Promise<boolean>
  viewMode?: { value: CodevalancheStudioDiffMode; onChange: (mode: CodevalancheStudioDiffMode) => void }
}

function collectEditableFragments(source: readonly DiffSourceRow[], patch: string) {
  const fragments = new Map<string, DiffEditableFragment>()
  if (source.some(row => row.kind === "meta" && row.value === "+++ /dev/null")) return fragments

  const rawLines = patch.split("\n")
  let current: DiffEditableFragment | undefined
  let workingBlob: string | undefined
  let hasAddition = false
  for (const row of source) {
    if (row.kind === "hunk") {
      const zeroRange = /^@@ -\d+(?:,\d+)? \+(\d+),0 @@/.exec(row.value)
      hasAddition = false
      current = {
        header: row.value, firstLine: null, revealLine: 0, lines: [],
        zeroContext: zeroRange && workingBlob ? { afterLine: Number(zeroRange[1]), workingBlob, patch } : undefined,
      }
      fragments.set(row.id, current)
    } else if (row.kind === "meta") {
      current = undefined
      const index = /^index [0-9a-f]+\.\.([0-9a-f]{4,64})(?: \d+)?$/.exec(row.value)
      if (index) workingBlob = index[1]
    } else if (current) {
      if ((row.kind === "add" || row.kind === "remove") && !current.revealLine) {
        current.revealLine = current.lines.length + 1
      }
      if (row.newLine !== null) {
        hasAddition ||= row.kind === "add"
        current.deletedTail = undefined
        if (!current.lines.length) current.firstLine = row.newLine
        current.lines.push(row.value)
      } else if (row.kind === "remove" && workingBlob && !hasAddition) {
        // The display rows remove CR. The original patch still carries its line bytes.
        const raw = rawLines[Number(row.id)]
        if (raw?.startsWith("-")) {
          const bytes = (current.deletedTail?.bytes ?? "") + raw.slice(1) + "\n"
          current.deletedTail = { workingBlob, patch, bytes }
        }
      } else if (row.kind === "note" && row.annotationSide === "old" && current.deletedTail) {
        current.deletedTail.bytes = current.deletedTail.bytes.slice(0, -1)
      }
    }
  }
  return fragments
}

/** The sole diff renderer. Git and review actions remain with their callers. */
export function CodevalancheStudioDiff(input: CodevalancheStudioDiffProps) {
  const { onAddLineComment } = input
  const [commentTarget, setCommentTarget] = useState<{ rowId: string; path: string; line: number } | null>(null)
  const [commentDraft, setCommentDraft] = useState("")
  const [commentSending, setCommentSending] = useState(false)
  const [commentError, setCommentError] = useState<string | null>(null)

  async function submitInlineComment() {
    if (!onAddLineComment || !commentTarget || commentSending) return
    const body = commentDraft.trim()
    if (!body) return
    setCommentSending(true)
    setCommentError(null)
    try {
      const ok = await onAddLineComment({ path: commentTarget.path, line: commentTarget.line, body })
      if (ok) {
        setCommentDraft("")
        setCommentTarget(null)
      } else {
        setCommentError(t("studio.git.lineComment.failed"))
      }
    } catch {
      setCommentError(t("studio.git.lineComment.failed"))
    } finally {
      setCommentSending(false)
    }
  }
  const { t } = useCodevalancheStudioLocalization()
  const hunkLabelPrefix = useId()
  const [view, setView] = useState(savedView)
  const mode = input.viewMode?.value ?? view.mode
  const changesOnly = !input.truncated && view.only
  function changeView(next: CodevalancheStudioDiffMode, only: boolean) {
    if (next === mode && only === view.only) return
    if (input.viewMode && next !== mode) input.viewMode.onChange(next)
    setView({ mode: next, only })
    if (!input.viewMode) {
      // A refused write still leaves this view working; only the next diff opens in the default.
      writeCodevalancheWebStorageItem(() => globalThis.localStorage, viewKey, next + (only ? "-only" : ""))
    }
    setExpanded(new Set())
    resetScroll()
  }
  const [expanded, setExpanded] = useState<ReadonlySet<string>>(() => new Set())
  const [scrollTop, setScrollTop] = useState(0)
  const [, setHighlighterReady] = useState(isDiffHighlighterReady)
  useEffect(() => {
    if (isDiffHighlighterReady()) return
    let active = true
    void loadDiffHighlighter()
      .then(() => {
        if (active) setHighlighterReady(true)
      })
      .catch(() => undefined)
    return () => {
      active = false
    }
  }, [])
  const [viewportHeight, setViewportHeight] = useState(480)
  // One row of the grid, in whole pixels: 20 units of the text size (studio-presentation.css puts that on the
  // viewport as its line height). 20 px at the default size, and wherever the height cannot be read.
  const [rowHeight, setRowHeight] = useState(ROW_HEIGHT)
  const copyRequest = useRef(0)
  const [copyState, setCopyState] = useState<"idle" | "copied" | "error">(
    "idle"
  )
  const viewportRef = useRef<HTMLDivElement>(null)
  const navigationRef = useRef<{ hunk: number; top: number } | null>(null)
  const source = useMemo(
    () =>
      input.patch !== undefined
        ? parseDiffPatch(input.patch)
        : projectDiffHunk({ ...input, lines: input.lines ?? [] }),
    [
      input.patch,
      input.lines,
      input.header,
      input.truncated,
      input.oldStart,
      input.newStart,
      input.path,
    ]
  )
  const hasContext = useMemo(() => source.some(row => row.kind === "context"), [source])
  const rows = useMemo(
    () => buildDiffRows(source, mode, expanded, changesOnly),
    [source, mode, expanded, changesOnly]
  )
  const onEditHunk = input.truncated ? undefined : input.onEditHunk
  const canEdit = Boolean(onEditHunk)
  const fragments = useMemo(
    () => canEdit && input.patch !== undefined ? collectEditableFragments(source, input.patch) : null,
    [canEdit, input.patch, source],
  )
  const columnWidths = useMemo(() => {
    let old = 0,
      next = 0,
      largest = 0
    for (const row of source) {
      if (!["add", "remove", "context"].includes(row.kind)) continue
      // Tabs occupy tab stops; wide code points occupy two monospace cells.
      largest = Math.max(largest, row.oldLine ?? 0, row.newLine ?? 0)
      let width = row.value.length
      if (/[\t\u0080-\uffff]/.test(row.value)) {
        width = 0
        for (const character of row.value) {
          if (character === "\t") width += 8 - (width % 8)
          else
            width +=
              /[\u1100-\u115f\u2329-\ua4cf\uac00-\ud7af\uf900-\ufaff\uff01-\uff60]|\p{Extended_Pictographic}/u.test(
                character
              )
                ? 2
                : 1
        }
      }
      if (row.kind !== "add") old = Math.max(old, width)
      if (row.kind !== "remove") next = Math.max(next, width)
    }
    const gutter = String(largest).length + 2
    return { old: old + gutter + 6, next: next + gutter + 6, gutter }
  }, [source])
  const hunks = useMemo(
    () => rows.flatMap((r, i) => (r.kind === "hunk" ? [i] : [])),
    [rows]
  )
  const copyText = useMemo(
    () =>
      input.truncated
        ? null
        : input.copyText !== undefined
          ? input.copyText
          : (input.patch ??
            (input.header && input.lines
              ? buildCodevalancheStudioCompleteHunkClipboardText({
                  header: input.header,
                  lines: input.lines,
                  truncated: false,
                })
              : null)),
    [input.patch, input.header, input.lines, input.truncated, input.copyText]
  )
  const window = computeCodevalancheStudioDiffWindow({
    rowCount: rows.length,
    scrollTop,
    viewportHeight,
    rowHeight,
  })

  const positions = input.readingPlace?.positions
  const placeKey = input.readingPlace?.key
  const placeView = positions ? JSON.stringify([mode, changesOnly]) : null
  useLayoutEffect(() => {
    navigationRef.current = null
    setExpanded(new Set())
    const saved = placeKey ? positions?.get(placeKey) : undefined
    const match = saved && saved.patch === input.patch && saved.view === placeView ? saved : undefined
    if (!match && placeKey) positions?.delete(placeKey)
    const viewport = viewportRef.current
    if (viewport) {
      viewport.scrollTop = match?.top ?? 0
      viewport.scrollLeft = match?.left ?? 0
    }
    setScrollTop(viewport?.scrollTop ?? 0)
  }, [source, input.patch, positions, placeKey, placeView])
  useLayoutEffect(() => {
    copyRequest.current++
    setCopyState("idle")
  }, [source, copyText])
  useEffect(() => {
    const viewport = viewportRef.current
    if (!viewport) return
    const measure = () => {
      if (viewport.clientHeight > 0) setViewportHeight(viewport.clientHeight)
    }
    measure()
    const observer = new ResizeObserver(measure)
    observer.observe(viewport)
    return () => observer.disconnect()
  }, [])
  useEffect(() => {
    const viewport = viewportRef.current
    if (!viewport) return
    const measure = () => {
      const natural = Number.parseFloat(getComputedStyle(viewport).lineHeight)
      setRowHeight(Number.isFinite(natural) && natural >= 1 ? Math.round(natural) : ROW_HEIGHT)
    }
    measure()
    // The text size setting writes its variables on the root element's style.
    const observer = new MutationObserver(measure)
    observer.observe(document.documentElement, { attributes: true, attributeFilter: ["style", "class"] })
    return () => observer.disconnect()
  }, [])
  useEffect(() => {
    const viewport = viewportRef.current
    if (!viewport) return
    return createCodevalancheStudioVirtualizedDiffCopyController({
      viewport,
      copyText,
    })
  }, [copyText])

  function resetScroll() {
    navigationRef.current = null
    setScrollTop(0)
    if (viewportRef.current) viewportRef.current.scrollTop = 0
  }
  function jump(direction: 1 | -1) {
    const viewport = viewportRef.current
    if (!viewport || !hunks.length) return
    const group = viewport.closest("[data-diff-group]")
    const siblings = group
      ? Array.from(group.querySelectorAll<HTMLDivElement>(".cv-diff-viewport"))
      : []
    if (hunks.length <= 1 && siblings.length > 1) {
      const current = siblings.indexOf(viewport)
      const next =
        siblings[(current + direction + siblings.length) % siblings.length]!
      next.focus({ preventScroll: true })
      next.scrollIntoView({ block: "nearest" })
      return
    }
    const current = viewport.scrollTop / rowHeight
    const previous = navigationRef.current
    const index =
      previous && Math.abs(previous.top - viewport.scrollTop) < 1
        ? hunks[
            (hunks.indexOf(previous.hunk) + direction + hunks.length) %
              hunks.length
          ]!
        : direction === 1
          ? (hunks.find((i) => i > current + 0.5) ?? hunks[0]!)
          : ([...hunks].reverse().find((i) => i < current - 0.5) ??
            hunks.at(-1)!)
    viewport.scrollTop = index * rowHeight
    navigationRef.current = { hunk: index, top: viewport.scrollTop }
    setScrollTop(viewport.scrollTop)
    viewport.focus()
  }
  function cell(
    line: DiffSourceRow | null,
    side: "old" | "new",
    marks?: [number, number][]
  ) {
    const language = (line?.path ?? input.path)?.split(".").at(-1) ?? null
    return (
      <span className={`cv-diff-cell cv-diff-${line?.kind ?? "blank"}`}>
        <span
          aria-hidden="true"
          className="cv-diff-number"
          data-testid="studio-hunk-line-number"
        >
          {side === "old" ? line?.oldLine : line?.newLine}
        </span>
        <span aria-hidden="true" className="cv-diff-sign">
          {line?.kind === "add" ? "+" : line?.kind === "remove" ? "−" : ""}
        </span>
        {line ? (
          <code
            dir="ltr"
            className="cv-agent-code"
            dangerouslySetInnerHTML={{
              __html: highlightDiffLine(line.value, language, marks),
            }}
          />
        ) : null}
      </span>
    )
  }
  return (
    <section
      className="cv-diff"
      aria-label={t("studio.diff.title")}
      style={
        { "--cv-diff-gutter": `${columnWidths.gutter}ch`, "--cv-diff-row": `${rowHeight}px` } as CSSProperties
      }
    >
      <div className="cv-diff-toolbar text-platform-caption">
        <div role="group" aria-label={t("studio.diff.title")}>
          <Button variant="native" size="unstyled"
            type="button"
            aria-pressed={mode === "unified"}
            onClick={() => changeView("unified", view.only)}
          >
            {t("studio.diff.unified")}
          </Button>
          <Button variant="native" size="unstyled"
            type="button"
            aria-pressed={mode === "split"}
            onClick={() => changeView("split", view.only)}
          >
            {t("studio.diff.split")}
          </Button>
        </div>
        {!input.truncated && (changesOnly || hasContext) ? (
          <Button variant="native" size="unstyled" type="button" data-testid="diff-changes-only"
            aria-pressed={changesOnly} onClick={() => changeView(mode, !changesOnly)}>
            {t("studio.diff.changesOnly")}
          </Button>
        ) : null}
        <Button variant="native" size="unstyled"
          type="button"
          disabled={!hunks.length}
          onClick={() => jump(-1)}
          title={t("studio.diff.previous")}
        >
          {t("studio.diff.previous")}
        </Button>
        <Button variant="native" size="unstyled"
          type="button"
          disabled={!hunks.length}
          onClick={() => jump(1)}
          title={t("studio.diff.next")}
        >
          {t("studio.diff.next")}
        </Button>
        <Button variant="native" size="unstyled"
          type="button"
          onClick={() => {
            setExpanded(new Set())
            resetScroll()
          }}
          disabled={!expanded.size}
        >
          {t("studio.diff.fold")}
        </Button>
        <Button variant="native" size="unstyled"
          type="button"
          disabled={copyText === null}
          onClick={async () => {
            const request = ++copyRequest.current
            try {
              await navigator.clipboard.writeText(copyText!)
              if (request === copyRequest.current) setCopyState("copied")
            } catch {
              if (request === copyRequest.current) setCopyState("error")
            }
          }}
        >
          {t("studio.diff.copy")}
        </Button>
        <span role="status">
          {copyState === "copied"
            ? t("studio.recovery.copied")
            : copyState === "error"
              ? t("studio.composer.uiCommandCopyRefused")
              : ""}
        </span>
      </div>
      <div
        ref={viewportRef}
        className="cv-diff-viewport"
        data-testid={input.viewportTestId ?? "studio-diff-viewport"}
        data-windowed={window.windowed ? "true" : "false"}
        tabIndex={0}
        dir="ltr"
        data-mode={mode}
        aria-keyshortcuts="n p"
        onScroll={(event) => {
          const top = event.currentTarget.scrollTop
          if (positions && placeKey && placeView && input.patch) {
            // Keep only recent views in this mounted panel. Never persist patches or
            // apply offsets to a new revision or a differently expanded layout.
            const left = event.currentTarget.scrollLeft
            positions.delete(placeKey)
            if ((top || left) && !expanded.size && input.patch.length <= 256 * 1024) {
              positions.set(placeKey, { patch: input.patch, view: placeView, top, left })
              if (positions.size > 8) positions.delete(positions.keys().next().value!)
            }
          }
          if (
            navigationRef.current &&
            Math.abs(navigationRef.current.top - top) > 1
          )
            navigationRef.current = null
          setScrollTop(top)
        }}
        onKeyDown={(event) => {
          if (
            event.ctrlKey ||
            event.metaKey ||
            event.altKey ||
            event.shiftKey ||
            event.target !== event.currentTarget
          )
            return
          if (event.key === "n" || event.key === "p") {
            event.preventDefault()
            jump(event.key === "n" ? 1 : -1)
          }
        }}
      >
        <div
          className="cv-diff-content"
          style={
            mode === "split"
              ? { width: `${columnWidths.old + columnWidths.next}ch` }
              : undefined
          }
        >
          <div style={{ height: window.topPadPx }} aria-hidden="true" />
          {rows.slice(window.start, window.end).map((row) => {
            const line = row.left ?? row.right
            const marks = row.comparison
              ? wordChanges(row.comparison.before, row.comparison.after)
              : undefined
            if (row.kind === "fold")
              return (
                <div
                  className="cv-diff-row cv-diff-fold"
                  data-diff-row
                  key={row.id}
                >
                  <Button variant="native" size="unstyled"
                    type="button"
                    onClick={() =>
                      setExpanded((current) => new Set([...current, row.id]))
                    }
                  >
                    {t("studio.diff.expand", { count: row.hiddenCount! })}
                  </Button>
                </div>
              )
            if (
              row.kind === "hunk" ||
              row.kind === "meta" ||
              row.kind === "note"
            ) {
              const fragment = fragments?.get(row.id)
              if (onEditHunk && fragment?.revealLine && (fragment.firstLine !== null || fragment.zeroContext)) {
                const labelId = `${hunkLabelPrefix}-${row.id}`
                return (
                  <div className="cv-diff-row cv-diff-hunk items-center gap-2" data-diff-row data-hunk={row.id} key={row.id}>
                    <code id={labelId}>{line?.value}</code>
                    <Button
                      variant="ghost"
                      size="xs"
                      type="button"
                      aria-describedby={labelId}
                      onClick={() => onEditHunk(fragment)}
                    >
                      {t("studio.remaining.edit")}
                    </Button>
                  </div>
                )
              }
              return (
                <pre
                  className={`cv-diff-row cv-diff-${row.kind}`}
                  data-diff-row
                  data-hunk={row.kind === "hunk" ? row.id : undefined}
                  key={row.id}
                >
                  {line?.value}
                </pre>
              )
            }
            const commentPath = line?.path ?? input.path ?? ""
            const commentLine = mode === "split" ? row.right?.newLine : line?.newLine
            const canCommentRow = Boolean(onAddLineComment && commentPath && typeof commentLine === "number" && commentLine > 0)
            const isCommentingThisRow = commentTarget?.rowId === row.id
            return (
              <div key={row.id}>
              <div
                className={`cv-diff-row cv-diff-${row.kind}`}
                style={
                  mode === "split"
                    ? {
                        display: "grid",
                        gridTemplateColumns: `minmax(${columnWidths.old}ch, 1fr) minmax(${columnWidths.next}ch, 1fr)`,
                      }
                    : undefined
                }
                data-diff-row
              >
                {mode === "split" ? (
                  <>
                    {cell(row.left, "old", marks?.old)}
                    {cell(row.right, "new", marks?.new)}
                  </>
                ) : (
                  <>
                    <span
                      aria-hidden="true"
                      className="cv-diff-number"
                      data-testid="studio-hunk-line-number"
                    >
                      {line?.oldLine}
                    </span>
                    <span
                      aria-hidden={canCommentRow ? undefined : true}
                      className="cv-diff-number"
                      data-testid="studio-hunk-line-number"
                    >
                      {canCommentRow ? (
                        <Button variant="native" size="unstyled"
                          type="button"
                          className="cursor-pointer rounded px-0.5 text-inherit ui-hover-surface [--cv-hover-surface-ink:var(--cv-accent)]"
                          data-testid={`diff-line-comment-trigger-${commentLine}`}
                          title={t("studio.git.diffComment.trigger", { path: commentPath, line: commentLine! })}
                          aria-label={t("studio.git.diffComment.trigger", { path: commentPath, line: commentLine! })}
                          onClick={() => {
                            setCommentError(null)
                            setCommentTarget((current) =>
                              current?.rowId === row.id ? null : { rowId: row.id, path: commentPath, line: commentLine! },
                            )
                          }}
                        >
                          {line?.newLine}
                        </Button>
                      ) : line?.newLine}
                    </span>
                    <span aria-hidden="true" className="cv-diff-sign">
                      {line?.kind === "add"
                        ? "+"
                        : line?.kind === "remove"
                          ? "−"
                          : ""}
                    </span>
                    <code
                      dir="ltr"
                      className="cv-agent-code"
                      dangerouslySetInnerHTML={{
                        __html: highlightDiffLine(
                          line!.value,
                          (line?.path ?? input.path)?.split(".").at(-1) ?? null,
                          line?.kind === "remove" ? marks?.old : marks?.new
                        ),
                      }}
                    />
                  </>
                )}
              </div>
              {isCommentingThisRow && commentTarget ? (
                <div
                  className="border-y border-[var(--cv-border-subtle)] bg-[var(--cv-surface)] px-3 py-2 text-xs"
                  data-testid="diff-inline-comment-form"
                  data-comment-path={commentTarget.path}
                  data-comment-line={commentTarget.line}
                >
                  <div className="mb-1 flex items-center justify-between text-[var(--cv-fg-muted)]">
                    <span>{commentTarget.path}:{commentTarget.line}</span>
                  </div>
                  <Textarea
                    className="min-h-12 px-2 py-1 text-platform-caption"
                    rows={2}
                    maxLength={20000}
                    placeholder={t("studio.git.diffComment.placeholder")}
                    data-testid="diff-inline-comment-input"
                    value={commentDraft}
                    onChange={(event) => setCommentDraft(event.target.value)}
                  />
                  {commentError ? <p className="mt-1 text-[var(--cv-danger)]">{commentError}</p> : null}
                  <div className="mt-1.5 flex items-center gap-2">
                    <Button size="xs"
                      type="button"
                      data-testid="diff-inline-comment-submit"
                      disabled={commentSending || !commentDraft.trim()}
                      onClick={() => void submitInlineComment()}
                    >
                      {commentSending ? t("studio.git.lineComment.sending") : t("studio.git.lineComment.send")}
                    </Button>
                    <Button variant="ghost" size="xs"
                      type="button"
                      data-testid="diff-inline-comment-cancel"
                      disabled={commentSending}
                      onClick={() => { setCommentTarget(null); setCommentDraft(""); setCommentError(null) }}
                    >
                      {t("studio.core.cancel")}
                    </Button>
                  </div>
                </div>
              ) : null}
              </div>
            )
          })}
          <div style={{ height: window.bottomPadPx }} aria-hidden="true" />
        </div>
      </div>
    </section>
  )
}
