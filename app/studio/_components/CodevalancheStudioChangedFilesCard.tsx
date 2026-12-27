"use client"
import type { CodevalancheStudioChangedFilesCardProps } from "./codevalancheStudioChangedFilesCardProps"

import { Input } from "@/components/ui/input"
import { translateCodevalancheStudio as studioT } from "@/lib/localization/codevalancheStudioLocalization.ts"
// Lot G — G1 (UI-05b): the words a person reads here come from the Studio bundles (`studio.controls.*`).
import Link from "next/link"
import { lazy, Suspense, useLayoutEffect, useRef, useState } from "react"
import type { KeyboardEvent, ReactNode } from "react"
import {
  ChevronRight,
  Eye,
  FileText,
  RotateCcw,
} from "@/components/ui/icons"
import { Button } from "@/components/ui/button"
import { DisclosureChevron } from "@/components/ui/disclosure-chevron"
import { ShowMore } from "@/components/ui/show-more"
import { CHAT_TITLE_CLASS } from "@/lib/ui/conversation-styles"
import { useCodevalancheAppearance } from "@/lib/ui/codevalancheAppearanceRuntime.ts"
import { CodevalancheFileRowIcon } from "./CodevalancheFileRowIcon"
import { buildCodevalancheWorkspaceVisualDiffContract } from "@/lib/codevalanche/workspace/visualDiffContract.ts"
import type {
  CodevalancheWorkspaceAssistantFileChange,
  CodevalancheWorkspaceCompareResult,
} from "@/lib/codevalanche/workspace/workspaceSchemas.ts"
import { getChangedFileCounts, isChangedFileOpenByDefault } from "./changedFilesCardModel"
import { projectCodevalancheStudioChangedFilesDiffStats } from "./codevalancheStudioChangedFilesDiffStats"
import { CodevalancheStudioChangedFilesStatsSummary } from "./CodevalancheStudioChangedFilesStatsSummary"
import { buildCodevalancheStudioFileRoute } from "./codevalancheStudioFileRoute"
import {
  buildAiReviewHunkDecisionKey,
  collectCodevalancheStudioHunkChoices,
  resolveCodevalancheStudioAiReviewFileTarget,
  type CodevalancheStudioAiReviewComment,
  type CodevalancheStudioAiReviewCommentEditResult,
  type CodevalancheStudioHunkChoice,
} from "./containers/agentChatAiReviewDecisions"
import { formatChatHoverTimestamp } from "./codevalancheStudioChatTimelineFormat"
import {
  formatVisualDiffStatus,
  ReviewDecisionButton,
  VisualDiffPreview,
  VisualDiffSlider,
} from "./CodevalancheStudioChangedFilesReviewDecisionButton"
import { CodevalancheStudioDiff } from "./CodevalancheStudioDiff"

const CodevalancheStudioChangedFilesTree = lazy(async () => {
  const module = await import("./CodevalancheStudioChangedFilesTree.tsx")
  return { default: module.CodevalancheStudioChangedFilesTree }
})

import {
  finishCodevalancheTranscriptRenderTiming,
  startCodevalancheTranscriptRenderTiming,
} from "./transcript/renderTiming.ts"

/** Undo reverts every file of the run at once; past this many it asks first (#206). */
const UNDO_CONFIRM_ABOVE_FILE_COUNT = 3

export function ChangedFilesCard(input: CodevalancheStudioChangedFilesCardProps) {
  // The diff branch of the transcript's render cost (Lot 3, step 7). Opened in
  // the render body, closed once this card's subtree has committed.
  const diffRenderStartedAt = startCodevalancheTranscriptRenderTiming()
  useLayoutEffect(() => {
    finishCodevalancheTranscriptRenderTiming("diff", diffRenderStartedAt)
  }, [diffRenderStartedAt])
  const [pendingHunkId, setPendingHunkId] = useState<string | null>(null)
  const [applyingPath, setApplyingPath] = useState<string | null>(null)
  const [commentDrafts, setCommentDrafts] = useState<Record<string, string>>({})
  const [unconfirmedHunkIds, setUnconfirmedHunkIds] = useState<Record<string, boolean>>({})
  const [commentingHunkId, setCommentingHunkId] = useState<string | null>(null)
  const [collapsedHunkIds, setCollapsedHunkIds] = useState<Record<string, boolean>>({})
  const [changedFilesTreeOpen, setChangedFilesTreeOpen] = useState(false)
  const [changedFilesTreeMounted, setChangedFilesTreeMounted] = useState(false)
  const cardRef = useRef<HTMLDivElement | null>(null)
  const openFilesByDefault = isChangedFileOpenByDefault(input.changedPaths.length)
  // #206: Undo reverts the whole run. The label says how many files, a second
  // press while one undo is in flight does nothing, and a big one asks first.
  const [undoPhase, setUndoPhase] = useState<"idle" | "confirming" | "applying">("idle")
  const undoing = undoPhase === "applying"
  const undoInFlightRef = useRef(false)
  const undoButtonRef = useRef<HTMLButtonElement | null>(null)

  async function runUndo() {
    if (undoInFlightRef.current) return
    undoInFlightRef.current = true
    setUndoPhase("applying")
    try {
      await input.onUndo({
        workspaceId: input.workspaceId,
        conversationId: input.conversationId,
        runId: input.runId,
        paths: input.changedPaths,
      })
    } finally {
      undoInFlightRef.current = false
      setUndoPhase("idle")
    }
  }

  function requestUndo() {
    if (undoInFlightRef.current) return
    if (input.changedPaths.length > UNDO_CONFIRM_ABOVE_FILE_COUNT) {
      setUndoPhase("confirming")
      return
    }
    void runUndo()
  }

  function cancelUndoConfirm() {
    setUndoPhase("idle")
    undoButtonRef.current?.focus()
  }

  function toggleChangedFilesTree() {
    if (!changedFilesTreeMounted) setChangedFilesTreeMounted(true)
    setChangedFilesTreeOpen((current) => !current)
  }

  function focusChangedFile(path: string) {
    const target = Array.from(
      cardRef.current?.querySelectorAll<HTMLDetailsElement>("[data-changed-file-path]") || [],
    ).find((element) => element.dataset.changedFilePath === path)
    if (!target) return
    target.open = true
    target.focus({ preventScroll: true })
    target.scrollIntoView({ block: "nearest" })
  }

  async function submitHunkComment(inputComment: {
    thread: string
    path: string
    hunkId: string
    diffSha256: string
  }) {
    const { thread } = inputComment
    const draft = (commentDrafts[thread] || "").trim()
    if (!draft || unconfirmedHunkIds[thread]) return
    setCommentingHunkId(thread)
    try {
      const result = await input.onReviewHunkComment({
        runId: input.runId,
        path: inputComment.path,
        hunkId: inputComment.hunkId,
        diffSha256: inputComment.diffSha256,
        comment: draft,
      })
      if (result.status === "committed") {
        setCommentDrafts((current) => ({ ...current, [thread]: "" }))
      } else if (result.status === "unconfirmed") {
        setUnconfirmedHunkIds((current) => ({ ...current, [thread]: true }))
      }
    } finally {
      setCommentingHunkId((current) => current === thread ? null : current)
    }
  }
  const fileChangesByPath = new Map(input.changedFiles.map((change) => [change.path, change]))
  const fileDiffsByPath = new Map(input.changedFileDiffs.map((diff) => [diff.path, diff]))
  const rows = input.changedPaths.map((path) => {
    const change = fileChangesByPath.get(path) || null
    const diff = fileDiffsByPath.get(path) || null
    return { path, change, diff, counts: getChangedFileCounts(change, diff) }
  })
  const diffStatsProjection = projectCodevalancheStudioChangedFilesDiffStats(input, rows)
  const visualDiff = input.visualDiff || buildCodevalancheWorkspaceVisualDiffContract({
    runId: input.runId,
    workspaceId: input.workspaceId,
    changedPaths: input.changedPaths,
  })
  const beforeArtifact = visualDiff.artifacts.find((artifact) => artifact.kind === "before") || null
  const afterArtifact = visualDiff.artifacts.find((artifact) => artifact.kind === "after") || null
  const diffArtifact = visualDiff.artifacts.find((artifact) => artifact.kind === "diff") || null
  // Audit UI-25 (26 Sep): "View preview" keeps the conversation being read.
  // The hand-spelled route left conversationId off, and the Studio then opened
  // the project's default (or first) conversation instead.
  const previewHref = buildCodevalancheStudioFileRoute({
    workspaceId: input.workspaceId,
    conversationId: input.conversationId,
    tab: "preview",
  })
  const detailsId = `${input.id}-details`

  async function recordHunkDecision(inputDecision: {
    path: string
    hunkId: string
    decision: "accepted" | "rejected"
    diffSha256: string
  }) {
    setPendingHunkId(inputDecision.hunkId)
    try {
      await input.onReviewHunkDecision(
        input.runId,
        inputDecision.path,
        inputDecision.hunkId,
        inputDecision.decision,
        inputDecision.diffSha256,
      )
    } finally {
      setPendingHunkId((current) => current === inputDecision.hunkId ? null : current)
    }
  }

  function handleHunkListKeyDown(
    event: KeyboardEvent<HTMLDivElement>,
    context: {
      path: string
      diffSha256: string | null
      hunks: NonNullable<CodevalancheWorkspaceCompareResult["files"][number]["hunks"]>
    },
  ) {
    const target = event.target as HTMLElement
    // Typing in the comment box (or any form control) must never trigger
    // review shortcuts.
    if (target.closest('input, textarea, [contenteditable="true"], [data-review-evidence]')) return
    const sections = Array.from(event.currentTarget.querySelectorAll<HTMLElement>("[data-hunk-id]"))
    if (sections.length === 0) return
    const active = document.activeElement
    const focusedIndex = sections.findIndex(
      (section) => section === active || (active instanceof Node && section.contains(active)),
    )
    if (event.key === "ArrowDown" || event.key === "ArrowUp" || event.key === "Home" || event.key === "End") {
      event.preventDefault()
      const nextIndex = event.key === "Home"
        ? 0
        : event.key === "End"
          ? sections.length - 1
          : Math.min(
              sections.length - 1,
              Math.max(0, (focusedIndex < 0
                ? (event.key === "ArrowDown" ? -1 : sections.length)
                : focusedIndex) + (event.key === "ArrowDown" ? 1 : -1)),
            )
      sections[nextIndex]?.focus()
      sections[nextIndex]?.scrollIntoView({ block: "nearest" })
      return
    }
    if ((event.key === "k" || event.key === "r") && context.diffSha256 && focusedIndex >= 0) {
      const hunk = context.hunks[focusedIndex]
      if (!hunk || hunk.truncated || pendingHunkId !== null || applyingPath === context.path) return
      event.preventDefault()
      void recordHunkDecision({
        path: context.path,
        hunkId: hunk.id,
        decision: event.key === "k" ? "accepted" : "rejected",
        diffSha256: context.diffSha256,
      })
    }
  }

  async function applyHunkChoices(inputApply: {
    runId: string
    snapshotId: string
    path: string
    diffSha256: string
    choices: readonly CodevalancheStudioHunkChoice[]
  }) {
    setApplyingPath(inputApply.path)
    try {
      await input.onApplyHunkChoices(inputApply)
    } finally {
      setApplyingPath((current) => current === inputApply.path ? null : current)
    }
  }

  return (
    <div
      ref={cardRef}
      id={input.id}
      className="mt-[var(--cv-chat-gap-block)] scroll-mt-[calc(var(--cv-u)*80)] overflow-hidden rounded-[var(--cv-chat-radius)] border border-[var(--cv-border-subtle)] text-[var(--cv-fg)]"
    >
      <div className="flex flex-wrap items-center justify-between gap-x-3 gap-y-1 bg-[var(--cv-chat-surface)] py-2 pe-2 ps-[calc(var(--cv-chat-card-pad-x)-0.25rem)]">
        <div className="flex min-w-0 flex-wrap items-center gap-1">
        <Button variant="native" size="unstyled"
          type="button"
          onClick={() => input.onToggle(input.messageId)}
          aria-expanded={!input.collapsed}
          aria-controls={detailsId}
          className="cv-interactive flex h-[var(--cv-control-md)] min-w-0 items-center gap-2 rounded-[var(--cv-radius-control)] px-1 text-start text-platform-body leading-[calc(22/14)] ui-hover-surface focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-[var(--codevalanche-teal)]/30"
        >
          {/* 16 Nov 2026: a card title, with the library chevron after the words like every other disclosure.
              The button carries the title's own 14/22 line so the chevron centres on the title's capitals. */}
          <p className={CHAT_TITLE_CLASS}>
            {studioT("studio.remaining.changedFiles.count", { count: input.changedPaths.length })}
          </p>
          <DisclosureChevron open={!input.collapsed} className="text-[var(--cv-fg-muted)]" />
        </Button>
        <CodevalancheStudioChangedFilesStatsSummary projection={diffStatsProjection} />
        </div>
        <div className="flex shrink-0 items-center gap-1">
          <Button asChild variant="ghost" size="xs"><Link href={previewHref}>
            <Eye aria-hidden="true" />
            {studioT("studio.remaining.viewPreview")}
          </Link></Button>
          {!input.hideUndo ? <Button
            ref={undoButtonRef}
            variant="ghost"
            size="xs"
            type="button"
            onClick={requestUndo}
            disabled={undoing}
            aria-busy={undoing || undefined}
            data-testid="codevalanche-changed-files-undo"
          >
            <RotateCcw aria-hidden="true" />
            {undoing
              ? studioT("studio.remaining.undoing")
              : studioT("studio.remaining.undoChanges", { count: input.changedPaths.length })}
          </Button> : null}
        </div>
      </div>
      {undoPhase === "confirming" ? (
        <div
          role="group"
          aria-label={studioT("studio.remaining.undoConfirmTitle", { count: input.changedPaths.length })}
          data-testid="codevalanche-changed-files-undo-confirm"
          onKeyDown={(event) => {
            if (event.key !== "Escape") return
            event.stopPropagation()
            cancelUndoConfirm()
          }}
          className="cv-surface-enter flex flex-wrap items-center justify-between gap-2 border-t border-[var(--cv-border-subtle)] px-[var(--cv-chat-card-pad-x)] py-2 text-platform-caption text-[var(--cv-fg)]"
        >
          <p className="min-w-0 flex-1">
            <span className="font-medium">{studioT("studio.remaining.undoConfirmTitle", { count: input.changedPaths.length })}</span>
            {" "}
            <span className="text-[var(--cv-fg-muted)]">{studioT("studio.remaining.undoConfirmBody")}</span>
          </p>
          <div className="flex shrink-0 items-center gap-2">
            {/* Focus lands on the safe choice. */}
            <Button
              variant="unstyled"
              size="unstyled"
              type="button"
              autoFocus
              onClick={cancelUndoConfirm}
              className="min-h-6 rounded-[var(--cv-radius-control)] border border-[var(--cv-border-subtle)] px-2 py-1 text-platform-caption font-normal ui-hover-surface"
            >
              {studioT("studio.remaining.undoConfirmKeep")}
            </Button>
            <Button
              variant="unstyled"
              size="unstyled"
              type="button"
              onClick={() => void runUndo()}
              data-testid="codevalanche-changed-files-undo-confirm-go"
              className="min-h-6 rounded-[var(--cv-radius-control)] border border-[var(--cv-danger)] px-2 py-1 text-platform-caption font-normal text-[var(--cv-danger)] ui-hover-surface"
            >
              {studioT("studio.remaining.undoConfirmAction")}
            </Button>
          </div>
        </div>
      ) : null}

      {!input.collapsed ? (
        <div id={detailsId}>
          {visualDiff.status !== "not_applicable" ? (
            <div className="border-t border-[var(--cv-border-subtle)] px-[var(--cv-chat-card-pad-x)] py-2 text-platform-caption text-[var(--cv-fg-muted)]">
              <details className="group/visual">
                <summary className="cv-interactive flex min-w-0 list-none items-center gap-2 marker:hidden focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-[var(--codevalanche-teal)]/30">
                  <Eye className="size-[var(--cv-icon)] shrink-0 text-[var(--cv-fg-muted)]" />
                  <span className="truncate">
                    {studioT("studio.remaining.visualBeforeAfter")} {formatVisualDiffStatus(visualDiff.status)}
                  </span>
                  <ChevronRight className="cv-disclosure-chevron ms-auto size-[var(--cv-chat-icon-sm)] shrink-0 text-[var(--cv-fg-muted)] rtl:[scale:-1_1] group-open/visual:[rotate:90deg]" />
                </summary>
                {beforeArtifact && afterArtifact ? (
                  <VisualDiffSlider
                    beforeArtifact={beforeArtifact}
                    afterArtifact={afterArtifact}
                    regions={visualDiff.changedRegions}
                  />
                ) : null}
                {beforeArtifact || afterArtifact || diffArtifact ? (
                  <div className="mt-2 grid gap-2 sm:grid-cols-3">
                    <VisualDiffPreview label={studioT("studio.controls.changes.before")} artifact={beforeArtifact} />
                    <VisualDiffPreview label={studioT("studio.controls.changes.after")} artifact={afterArtifact} />
                    <VisualDiffPreview label={studioT("studio.controls.changes.diff")} artifact={diffArtifact} />
                  </div>
                ) : null}
                {visualDiff.changedRegions.length > 0 ? (
                  <p className="mt-2 text-[var(--cv-fg-muted)]">
                    {studioT("studio.remaining.changedFiles.regionCount", { count: visualDiff.changedRegions.length })}
                  </p>
                ) : null}
                {visualDiff.limitation ? (
                  <p className="mt-2 text-[var(--cv-fg-muted)]">{visualDiff.limitation}</p>
                ) : null}
              </details>
            </div>
          ) : null}

          <div className="border-t border-[var(--cv-border-subtle)]">
            <ShowMore open={changedFilesTreeOpen} onClick={toggleChangedFilesTree} className="mx-[var(--cv-chat-card-pad-x)] my-2">
              {changedFilesTreeOpen ? studioT("studio.remaining.hideChangedFileTree") : studioT("studio.remaining.showChangedFileTree")}
            </ShowMore>
            {changedFilesTreeMounted ? (
              <Suspense fallback={null}>
                <CodevalancheStudioChangedFilesTree
                  changedPaths={input.changedPaths}
                  hidden={!changedFilesTreeOpen}
                  onSelectFile={focusChangedFile}
                />
              </Suspense>
            ) : null}
          </div>

          <div className="divide-y divide-[var(--cv-border-subtle)]">
            {rows.map(({ path, change, diff, counts }, fileIndex) => {
              const reviewTarget = resolveCodevalancheStudioAiReviewFileTarget({
                runId: input.runId,
                path,
                diffSha256: diff?.diffSha256,
                messageId: input.messageId,
                decisions: input.aiReviewDecisions,
              })
              const reviewDecision = reviewTarget.decision
              const hunks = diff?.hunks || []
              const hunkChoices = diff?.diffSha256
                ? collectCodevalancheStudioHunkChoices({
                    runId: input.runId,
                    path,
                    diffSha256: diff.diffSha256,
                    hunkIds: hunks.map((hunk) => hunk.id),
                    decisions: input.aiReviewDecisions,
                  })
                : { complete: false, hasRejected: false, choices: [] }
              // Derived once, beside the choices it counts: the button label and
              // the hint under it must agree about how many reverts are pending,
              // and two derivations of one number is how they stop agreeing.
              const revertCount = hunkChoices.choices.filter(
                (choice) => choice.decision === "rejected",
              ).length
              const canOfferSelectiveApply = Boolean(
                input.reviewSnapshotId &&
                (diff?.status === "modified" || diff?.status === "added" || diff?.status === "removed") &&
                diff.diffSha256 && !diff.baselineUnknown &&
                hunks.length > 0 &&
                hunks.every((hunk) => !hunk.truncated),
              )
              return (
                <details
                  key={path}
                  data-changed-file-path={path}
                  // A few files show their diffs at once; the person can still close each one.
                  open={openFilesByDefault || undefined}
                  tabIndex={-1}
                  className="group/file open:bg-[var(--cv-chat-surface)] focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-[var(--codevalanche-teal)]/30"
                >
              <summary className="cv-interactive flex list-none items-center justify-between gap-3 px-[var(--cv-chat-card-pad-x)] py-2 text-platform-body marker:hidden ui-hover-surface focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-[var(--codevalanche-teal)]/30">
                <span className="flex min-w-0 items-center gap-2">
                <CodevalancheFileRowIcon path={path} />
                <span className="flex min-w-0 items-baseline gap-2">
                  <span className="min-w-0 truncate font-mono text-platform-caption text-[var(--codevalanche-neutral-900)]">{path}</span>
                  {counts?.unknown ? (
                    <span className="shrink-0 text-platform-caption text-[var(--cv-fg-muted)]">
                      {studioT("studio.remaining.lineCountsUnavailable")}
                    </span>
                  ) : counts ? (
                    <span className="flex shrink-0 items-baseline gap-1 font-mono text-platform-caption">
                      <span className="text-[var(--cv-success)]">{counts.partial ? "≥" : ""}+{counts.added}</span>
                      <span className="text-[var(--cv-danger)]">{counts.partial ? "≥" : ""}-{counts.deleted}</span>
                      {counts.partial ? (
                        <span className="text-[var(--cv-fg-muted)]">{studioT("studio.remaining.partial")}</span>
                      ) : null}
                    </span>
                  ) : (
                    <span className="shrink-0 text-platform-caption text-[var(--cv-fg-muted)]">{studioT("studio.remaining.changed")}</span>
                  )}
                </span>
                </span>
                <ChevronRight className="cv-disclosure-chevron size-[var(--cv-chat-icon-sm)] shrink-0 text-[var(--cv-fg-muted)] rtl:[scale:-1_1] group-open/file:[rotate:90deg]" />
              </summary>
              <div className="flex flex-wrap items-center justify-between gap-x-4 gap-y-2 border-t border-[var(--cv-border-subtle)] px-[var(--cv-chat-card-pad-x)] py-2 text-platform-caption text-[var(--cv-fg-muted)]">
                <div className="flex min-w-0 flex-wrap items-center gap-x-4 gap-y-1">
                  <span>{formatChangedFileType(change)}</span>
                  {change ? (
                    <>
                      <span>{studioT("studio.remaining.before")} {studioT("studio.remaining.changedFiles.lineCount", { count: change.previousLineCount })}</span>
                      <span>{studioT("studio.remaining.after")} {studioT("studio.remaining.changedFiles.lineCount", { count: change.nextLineCount })}</span>
                      <span className={change.lineDelta >= 0 ? "text-[var(--cv-success)]" : "text-[var(--cv-danger)]"}>
                        {studioT("studio.remaining.net")} {change.lineDelta >= 0 ? "+" : ""}{change.lineDelta}
                      </span>
                    </>
                  ) : diff ? (
                    <>
                      <span>{studioT("studio.remaining.before")} {studioT("studio.remaining.changedFiles.lineCount", { count: diff.beforeLineCount })}</span>
                      <span>{studioT("studio.remaining.after")} {studioT("studio.remaining.changedFiles.lineCount", { count: diff.afterLineCount })}</span>
                      <span className={diff.lineDelta >= 0 ? "text-[var(--cv-success)]" : "text-[var(--cv-danger)]"}>
                        {studioT("studio.remaining.net")} {diff.lineDelta >= 0 ? "+" : ""}{diff.lineDelta}
                      </span>
                    </>
                  ) : (
                    <span>{studioT("studio.remaining.lineMetadataUnavailable")}</span>
                  )}
                </div>
                <div className="flex shrink-0 items-center gap-1">
                <Link
                  href={buildCodevalancheStudioFileRoute({
                    workspaceId: input.workspaceId,
                    conversationId: input.conversationId,
                    path,
                    tab: "code",
                  })}
                  className="cv-interactive inline-flex h-[var(--cv-control-sm)] items-center gap-2 rounded-[var(--cv-radius-control)] px-2 font-medium text-[var(--codevalanche-neutral-700)] ui-hover-surface focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-[var(--codevalanche-teal)]/30"
                >
                  <FileText className="size-[var(--cv-icon)]" />
                  {studioT("studio.remaining.openFile")}
                </Link>
                <div className="flex gap-1">
                  <ReviewDecisionButton
                    active={reviewDecision === "accepted"}
                    label={studioT("studio.remaining.markAllKept")}
                    tone="accept"
                    onClick={() => input.onReviewFileDecision(
                      input.runId,
                      path,
                      "accepted",
                      diff?.diffSha256,
                      reviewTarget.operationId,
                    )}
                  />
                  <ReviewDecisionButton
                    active={reviewDecision === "rejected"}
                    label={studioT("studio.remaining.markAllReverted")}
                    tone="reject"
                    onClick={() => input.onReviewFileDecision(
                      input.runId,
                      path,
                      "rejected",
                      diff?.diffSha256,
                      reviewTarget.operationId,
                    )}
                  />
                </div>
                </div>
              </div>
              <div className="border-t border-[var(--cv-border-subtle)] bg-[var(--cv-surface)]">
                {diff?.hunks?.length ? (
                  <>
                    <div
                      data-diff-group
                      className="max-h-80 overflow-auto py-1"
                      role="group"
                      aria-label={studioT("studio.remaining.changedFiles.reviewHunkCount", { count: diff.hunks.length, path })}
                      aria-keyshortcuts="ArrowUp ArrowDown Home End k r"
                      onKeyDown={(event) => handleHunkListKeyDown(event, {
                        path,
                        diffSha256: diff.baselineUnknown ? null : diff.diffSha256 ?? null,
                        hunks: diff.hunks!,
                      })}
                    >
                      {diff.hunks.map((hunk) => {
                        const reviewKey = diff.diffSha256
                          ? buildAiReviewHunkDecisionKey(input.runId, path, diff.diffSha256, hunk.id) : null
                        const hunkDecision = reviewKey ? input.aiReviewDecisions[reviewKey] || null : null
                        const comments = reviewKey ? input.aiReviewComments[reviewKey] ?? [] : []
                        const thread = JSON.stringify([input.workspaceId, input.conversationId, reviewKey ?? hunk.id])
                        return (
                          <section
                            id={buildReviewHunkAnchorId(input.runId, hunk.id) + "-" + (diff.diffSha256 ?? fileIndex)}
                            key={thread}
                            data-testid="studio-review-hunk"
                            data-hunk-id={hunk.id}
                            tabIndex={-1}
                            aria-label={studioT("studio.controls.changes.hunkLabel", { header: hunk.header, path })}
                            className="border-b border-[var(--cv-border-subtle)] last:border-b-0 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-[var(--codevalanche-teal)]/40"
                          >
                            <div className="flex items-center justify-between gap-2 bg-[var(--ui-code-bg)] px-3 py-1 font-mono text-platform-caption text-[var(--ui-code-muted)]">
                              <span>{hunk.header}</span>
                              <div className="flex items-center gap-1">
                                <Button
                                  variant="unstyled"
                                  size="unstyled"
                                  type="button"
                                  data-testid="studio-hunk-collapse-toggle"
                                  aria-expanded={!collapsedHunkIds[thread]}
                                  aria-label={collapsedHunkIds[thread] ? studioT("studio.remaining.expandHunk") : studioT("studio.remaining.collapseHunk")}
                                  onClick={() => setCollapsedHunkIds((current) => ({
                                    ...current,
                                    [thread]: !current[thread],
                                  }))}
                                  className="inline-flex h-[var(--cv-control-sm)] items-center rounded-[var(--cv-radius-control)] px-2 text-platform-caption text-[var(--ui-code-muted)] hover:bg-[var(--codevalanche-neutral-800)]"
                                >
                                  {collapsedHunkIds[thread]
                                    ? studioT("studio.remaining.expandHunk")
                                    : studioT("studio.remaining.collapseHunk")}
                                </Button>
                                {comments.length > 0 ? (
                                  <span
                                    data-testid="studio-review-hunk-comment-count"
                                    aria-label={studioT("studio.remaining.changedFiles.hunkCommentCount", {
                                      count: comments.length,
                                    })}
                                    className="rounded-[var(--cv-radius-control)] bg-[var(--codevalanche-neutral-800)] px-2 text-platform-caption text-[var(--ui-code-muted)]"
                                  >
                                    {studioT("studio.remaining.copy2")} {comments.length}
                                  </span>
                                ) : null}
                                {hunk.truncated ? (
                                  <span className="text-[var(--cv-warning)]">{studioT("studio.remaining.boundedPreview")}</span>
                                ) : null}
                                {diff.diffSha256 && !hunk.truncated && !diff.baselineUnknown ? (
                                  <>
                                    <ReviewDecisionButton
                                      active={hunkDecision === "accepted"}
                                      label={studioT("studio.controls.changes.keep")}
                                      tone="accept"
                                      disabled={pendingHunkId !== null || applyingPath === path}
                                      onClick={() => void recordHunkDecision({
                                        path,
                                        hunkId: hunk.id,
                                        decision: "accepted",
                                        diffSha256: diff.diffSha256!,
                                      })}
                                    />
                                    <ReviewDecisionButton
                                      active={hunkDecision === "rejected"}
                                      label={studioT("studio.controls.changes.revert")}
                                      tone="reject"
                                      disabled={pendingHunkId !== null || applyingPath === path}
                                      onClick={() => void recordHunkDecision({
                                        path,
                                        hunkId: hunk.id,
                                        decision: "rejected",
                                        diffSha256: diff.diffSha256!,
                                      })}
                                    />
                                  </>
                                ) : null}
                              </div>
                            </div>
                            {!collapsedHunkIds[thread] ? (
                              <WindowedHunkLines
                                path={path}
                                header={hunk.header}
                                hunkId={hunk.id}
                                lines={hunk.lines}
                                oldStart={hunk.oldStart}
                                newStart={hunk.newStart}
                                truncated={hunk.truncated}
                              />
                            ) : null}
                            {diff.diffSha256 ? (
                              <HunkCommentThread
                                comments={comments}
                                evidence={createdAt => input.renderReviewEvidence?.({
                                  runId: input.runId, path, diffSha256: diff.diffSha256!, hunkId: hunk.id,
                                  afterSha256: hunk.truncated ? undefined : diff.afterSha256, createdAt,
                                })}
                                draft={commentDrafts[thread] || ""}
                                busy={commentingHunkId === thread}
                                submissionUnconfirmed={unconfirmedHunkIds[thread] === true}
                                onDraftChange={(value) =>
                                  setCommentDrafts((current) => ({ ...current, [thread]: value }))}
                                onSubmit={() => void submitHunkComment({
                                  thread,
                                  path,
                                  hunkId: hunk.id,
                                  diffSha256: diff.diffSha256!,
                                })}
                                onEdit={input.onReviewHunkCommentEdit}
                                onDelete={input.onReviewHunkCommentDelete}
                              />
                            ) : null}
                          </section>
                        )
                      })}
                    </div>
                    {canOfferSelectiveApply ? (
                      <div className="flex items-center justify-between gap-3 border-t border-[var(--cv-border-subtle)] px-3 py-2">
                        <span className="text-platform-caption text-[var(--cv-fg-muted)]">
                          {hunkChoices.complete
                            ? hunkChoices.hasRejected
                              ? studioT("studio.remaining.saveTheExactKeepRevertSelection")
                              : studioT("studio.remaining.everyHunkIsAlreadyKeptInTheCurrentFile")
                            : studioT("studio.remaining.chooseKeepOrRevertForEveryHunk")}
                        </span>
                        <Button
                          variant="unstyled"
                          size="unstyled"
                          type="button"
                          data-testid="studio-apply-hunk-choices"
                          data-disabled-reason={
                            !hunkChoices.complete
                              ? "incomplete_selection"
                              : !hunkChoices.hasRejected
                                ? "no_rejected_hunks"
                                : pendingHunkId !== null
                                  ? "decision_pending"
                                  : applyingPath === path
                                    ? "apply_pending"
                                    : "ready"
                          }
                          disabled={
                            !hunkChoices.complete ||
                            !hunkChoices.hasRejected ||
                            pendingHunkId !== null ||
                            applyingPath === path
                          }
                          onClick={() => void applyHunkChoices({
                            runId: input.runId,
                            snapshotId: input.reviewSnapshotId!,
                            path,
                            diffSha256: diff.diffSha256!,
                            choices: hunkChoices.choices,
                          })}
                          className="inline-flex h-6 items-center rounded-[var(--cv-radius-control)] bg-[var(--codevalanche-neutral-900)] px-2 text-platform-caption font-semibold text-white disabled:cursor-not-allowed disabled:opacity-50"
                        >
                          {applyingPath === path
                            ? studioT("studio.remaining.applyingHunkChoices")
                            : studioT("studio.remaining.applyHunkChoices")}
                          {applyingPath !== path && revertCount > 0 ? (
                            <span className="ml-2 inline-flex h-4 min-w-4 items-center justify-center rounded-full bg-[var(--cv-surface)]/25 px-1 tabular-nums">
                              {revertCount}
                            </span>
                          ) : null}
                        </Button>
                      </div>
                    ) : null}
                  </>
                ) : diff?.previewLines.length ? (
                  <CodevalancheStudioDiff path={path} lines={diff.previewLines} truncated />
                ) : (
                  <div className="px-3 py-3 text-platform-caption text-[var(--cv-fg-muted)]">
                    {studioT("studio.remaining.noLineLevelPreviewIsAvailableForThisFileYet")}
                  </div>
                )}
              </div>
                </details>
              )
            })}
          </div>
        </div>
      ) : null}
    </div>
  )
}

// Compatibility adapter keeps the existing review boundary and copy refusal.
export function WindowedHunkLines(input: {
  header: string
  hunkId: string
  path?: string
  lines: CodevalancheWorkspaceCompareResult["files"][number]["previewLines"]
  oldStart: number
  newStart: number
  truncated: boolean
}) {
  return <CodevalancheStudioDiff {...input} viewportTestId="studio-hunk-window" />
}

function HunkCommentThread(input: {
  evidence: (createdAt: string) => ReactNode
  comments: CodevalancheStudioAiReviewComment[]
  draft: string
  busy: boolean
  submissionUnconfirmed: boolean
  onDraftChange: (value: string) => void
  onSubmit: () => void
  onEdit: (input: { commentId: string; expectedRevision: number; comment: string }) => Promise<CodevalancheStudioAiReviewCommentEditResult>
  onDelete: (input: { commentId: string; expectedRevision: number }) => Promise<void> | void
}) {
  const { state } = useCodevalancheAppearance()
  const [editingId, setEditingId] = useState<string | null>(null)
  const [editDraft, setEditDraft] = useState("")
  const [editBusy, setEditBusy] = useState(false)
  const threadRef = useRef<HTMLDivElement | null>(null)

  // Focus restoration: after an edit or delete completes, focus returns to
  // the thread container so keyboard users are not dropped to the body.
  function restoreFocus() {
    threadRef.current?.focus()
  }

  async function submitEdit(comment: CodevalancheStudioAiReviewComment) {
    const nextText = editDraft.trim()
    if (!nextText) return
    if (editBusy) return
    setEditBusy(true)
    try {
      const result = await input.onEdit({ commentId: comment.id, expectedRevision: comment.revision, comment: nextText })
      if (result.status === "committed") {
        setEditingId(null)
        setEditDraft("")
        restoreFocus()
      }
    } finally {
      setEditBusy(false)
    }
  }

  return (
    <div
      ref={threadRef}
      tabIndex={-1}
      className="border-t border-[var(--cv-border-subtle)] bg-[var(--cv-surface-raised)] px-3 py-2 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-[var(--codevalanche-teal)]/30"
    >
      {input.comments.length > 0 ? (
        <ul className="mb-2 grid gap-1">
          {input.comments.map((comment) => (
            <li
              key={JSON.stringify([comment.id, comment.revision])}
              data-testid="studio-review-hunk-comment"
              className="rounded-[var(--cv-radius-control)] bg-[var(--cv-surface)] px-2 py-2 text-platform-caption text-[var(--codevalanche-neutral-800)]"
            >
              {editingId === comment.id ? (
                <span className="flex items-center gap-2">
                  <Input
                    type="text"
                    value={editDraft}
                    maxLength={2000}
                    disabled={input.busy || editBusy}
                    aria-label={studioT("studio.remaining.editComment")}
                    data-testid="studio-review-hunk-comment-edit-input"
                    onChange={(event) => setEditDraft(event.target.value)}
                    onKeyDown={(event) => {
                      if (event.key === "Enter" && !event.shiftKey) {
                        event.preventDefault()
                        void submitEdit(comment)
                      } else if (event.key === "Escape") {
                        event.preventDefault()
                        setEditingId(null)
                        restoreFocus()
                      }
                    }}
                    className="h-6 min-w-0 flex-1 px-2 text-platform-caption"
                  />
                  <Button
                    variant="unstyled"
                    size="unstyled"
                    type="button"
                    disabled={input.busy || editBusy || !editDraft.trim()}
                    onClick={() => void submitEdit(comment)}
                    className="inline-flex h-6 items-center rounded-[var(--cv-radius-control)] border border-[var(--cv-border-subtle)] px-2 text-platform-caption font-semibold text-[var(--codevalanche-neutral-700)] ui-hover-surface disabled:opacity-50"
                  >
                    {studioT("studio.core.save")}
                  </Button>
                </span>
              ) : (
                <span className="flex items-start justify-between gap-2">
                  <span className="min-w-0">
                    <span className="whitespace-pre-wrap break-words">{comment.comment}</span>
                    {comment.createdAt ? (
                      <span className="ml-2 text-[var(--ui-text-placeholder)]">
                        {formatChatHoverTimestamp(comment.createdAt, state.timestampFormat)}
                      </span>
                    ) : null}
                  </span>
                  <span className="flex shrink-0 items-center gap-1">
                    <Button
                      variant="unstyled"
                      size="unstyled"
                      type="button"
                      aria-label={studioT("studio.remaining.editComment")}
                      data-testid="studio-review-hunk-comment-edit"
                      disabled={input.busy}
                      onClick={() => {
                        setEditingId(comment.id)
                        setEditDraft(comment.comment)
                      }}
                      className="rounded-[var(--cv-radius-control)] px-1 text-platform-caption text-[var(--cv-fg-muted)] ui-hover-surface hover:text-[var(--codevalanche-neutral-800)]"
                    >
                      {studioT("studio.remaining.edit")}
                    </Button>
                    <Button
                      variant="unstyled"
                      size="unstyled"
                      type="button"
                      aria-label={studioT("studio.remaining.deleteComment")}
                      data-testid="studio-review-hunk-comment-delete"
                      disabled={input.busy}
                      onClick={() => {
                        void Promise.resolve(input.onDelete({
                          commentId: comment.id,
                          expectedRevision: comment.revision,
                        })).then(restoreFocus)
                      }}
                      className="rounded-[var(--cv-radius-control)] px-1 text-platform-caption text-[var(--cv-fg-muted)] ui-hover-surface hover:text-[var(--cv-danger)]"
                    >
                      {studioT("studio.core.delete")}
                    </Button>
                  </span>
                </span>
              )}
              {editingId !== comment.id ? input.evidence(comment.createdAt) : null}
            </li>
          ))}
        </ul>
      ) : null}
      <div className="flex items-center gap-2">
        <Input
          type="text"
          value={input.draft}
          maxLength={2000}
          disabled={input.busy}
          placeholder={studioT("studio.remaining.commentOnThisHunk")}
          aria-label={studioT("studio.remaining.commentOnThisHunk2")}
          data-testid="studio-review-hunk-comment-input"
          onChange={(event) => input.onDraftChange(event.target.value)}
          onKeyDown={(event) => {
            if (event.key === "Enter" && !event.shiftKey) {
              event.preventDefault()
              input.onSubmit()
            }
          }}
          className="h-6 min-w-0 flex-1 px-2 text-platform-caption"
        />
        <Button
          variant="unstyled"
          size="unstyled"
          type="button"
          data-testid="studio-review-hunk-comment-submit"
          disabled={input.busy || input.submissionUnconfirmed || !input.draft.trim()}
          onClick={input.onSubmit}
          className="inline-flex h-6 items-center rounded-[var(--cv-radius-control)] border border-[var(--cv-border-subtle)] bg-[var(--cv-surface)] px-2 text-platform-caption font-semibold text-[var(--codevalanche-neutral-700)] transition ui-hover-surface disabled:cursor-not-allowed disabled:opacity-50"
        >
          {studioT(input.busy ? "studio.controls.changes.saving" : "studio.controls.changes.comment")}
        </Button>
      </div>
    </div>
  )
}

function buildReviewHunkAnchorId(runId: string, hunkId: string) {
  return `review-hunk-${runId.replace(/[^a-z0-9_-]+/gi, "-")}-${hunkId}`
}

function formatChangedFileType(change: CodevalancheWorkspaceAssistantFileChange | null) {
  switch (change?.changeType) {
    case "created":
      return studioT("studio.changes.fileType.created")
    case "deleted":
      return studioT("studio.changes.fileType.deleted")
    case "updated":
      return studioT("studio.changes.fileType.updated")
    case "noop":
      return studioT("studio.changes.fileType.noop")
    default:
      return studioT("studio.changes.fileType.changed")
  }
}

export function isAssistantDocumentLink(
  href: string | undefined,
  children: ReactNode,
) {
  const label = extractAssistantLinkText(children)
  return Boolean(
    href &&
    (
      /\.md(?:$|[?#])/i.test(href) ||
      /\.md$/i.test(label) ||
      /[?&]path=[^&]*\.md(?:$|&)/i.test(href)
    )
  )
}

function extractAssistantLinkText(children: ReactNode): string {
  if (typeof children === "string" || typeof children === "number") {
    return String(children)
  }
  if (Array.isArray(children)) {
    return children.map((child) => extractAssistantLinkText(child)).join("")
  }
  return ""
}
