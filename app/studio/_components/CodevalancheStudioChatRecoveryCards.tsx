"use client"
"use client"

import { CodevalancheStudioDiff } from "./CodevalancheStudioDiff"
import { translateCodevalancheStudio as studioT } from "@/lib/localization/codevalancheStudioLocalization"

import Link from "next/link"
import {
  FileText,
  ListChecks,
} from "@/components/ui/icons"
import type {
  CodevalancheWorkspaceAgentCoordinationFileDiff,
} from "@/lib/codevalanche/workspace/workspaceSchemas.ts"
import { parseCodevalancheWorkspaceCoordinationActivitySummary } from "@/lib/codevalanche/workspace/workspaceAgentCoordinationRecovery.ts"
import { buildCodevalancheStudioFileRoute } from "./codevalancheStudioFileRoute"

export function getUserActionBadgeLabel(title: string) {
  const match = /^Recovery:\s*(.+)$/i.exec(title)
  return match?.[1]?.trim() || null
}

type RecoveryDeepLinkModel = {
  promptPreview: string | null
  primaryPath: string | null
  workspaceId: string
  /** The conversation the recovery card is being read in. */
  conversationId: string | null
  hunkPreviewId: string | null
}

export function RecoveryDeepLinks(input: {
  links: RecoveryDeepLinkModel
}) {
  const hasLinks = Boolean(input.links.primaryPath || input.links.hunkPreviewId)
  if (!hasLinks) return null

  return (
    <div className="mb-2 flex flex-wrap justify-end gap-2">
      {input.links.primaryPath ? (
        <Link
          href={buildStudioCodePathHref(
            input.links.workspaceId,
            input.links.conversationId,
            input.links.primaryPath,
          )}
          className="inline-flex h-[var(--cv-control-sm)] max-w-full items-center gap-2 rounded-full border border-[var(--cv-border-subtle)] bg-[var(--cv-surface)] px-2 text-platform-caption font-semibold text-[var(--codevalanche-neutral-700)] transition ui-hover-surface hover:text-[var(--codevalanche-neutral-900)]"
          title={input.links.primaryPath}
        >
          <FileText className="size-[var(--cv-icon)] shrink-0" />
          <span className="truncate">{studioT("studio.core.openPath")}</span>
        </Link>
      ) : null}
      {input.links.hunkPreviewId ? (
        <a
          href={`#${input.links.hunkPreviewId}`}
          className="inline-flex h-[var(--cv-control-sm)] items-center gap-2 rounded-full border border-[var(--cv-border-subtle)] bg-[var(--cv-surface)] px-2 text-platform-caption font-semibold text-[var(--codevalanche-neutral-700)] transition ui-hover-surface hover:text-[var(--codevalanche-neutral-900)]"
        >
          <ListChecks className="size-[var(--cv-icon)]" />
          {studioT("studio.core.hunks")}
        </a>
      ) : null}
    </div>
  )
}

export function buildRecoveryDeepLinkModel(input: {
  body: string
  workspaceId: string
  conversationId: string | null
  hunkPreviewId: string | null
}): RecoveryDeepLinkModel | null {
  const details = parseCodevalancheWorkspaceCoordinationActivitySummary(input.body)
  if (!details.promptPreview && !details.primaryPath && !input.hunkPreviewId) return null

  return {
    promptPreview: details.promptPreview,
    primaryPath: details.primaryPath,
    workspaceId: input.workspaceId,
    conversationId: input.conversationId,
    hunkPreviewId: input.hunkPreviewId,
  }
}

export function buildStudioCodePathHref(
  workspaceId: string,
  conversationId: string | null,
  path: string,
) {
  return buildCodevalancheStudioFileRoute({ workspaceId, conversationId, path, tab: "code" })
}

export function getChangedFilesCardId(messageId: string) {
  return `changed-files-${messageId.replace(/[^a-z0-9_-]+/gi, "-")}`
}

export function getRecoveryHunkSnapshotCardId(messageId: string) {
  return `recovery-hunks-${messageId.replace(/[^a-z0-9_-]+/gi, "-")}`
}

export function RecoveryHunkSnapshotCard(input: {
  id: string
  files: CodevalancheWorkspaceAgentCoordinationFileDiff[]
}) {
  return (
    <div
      id={input.id}
      className="mt-2 scroll-mt-[calc(var(--cv-space-8)*2+var(--cv-space-4))] overflow-hidden rounded-[var(--cv-chat-radius)] border border-[var(--cv-border-subtle)] bg-[var(--cv-surface)] text-left shadow-sm"
    >
      <div className="flex min-w-0 items-center gap-2 border-b border-[var(--cv-border-subtle)] px-3 py-2 text-platform-caption font-semibold text-[var(--codevalanche-neutral-800)]">
        <ListChecks className="size-[var(--cv-icon)] shrink-0 text-[var(--cv-fg-muted)]" />
        <span className="truncate">{studioT("studio.core.savedStaleHunkSnapshot")}</span>
      </div>
      <div className="divide-y divide-[var(--cv-border-subtle)]">
        {input.files.slice(0, 3).map((file) => (
          <div data-diff-group key={file.path} className="min-w-0 px-3 py-2">
            <p className="truncate font-mono text-platform-caption font-semibold text-[var(--codevalanche-neutral-800)]" title={file.path}>
              {file.path}
            </p>
            {file.hunks.slice(0, 2).map((hunk) => (
              <div key={`${file.path}-${hunk.header}`} className="mt-2 overflow-hidden rounded-[var(--cv-radius-control)] bg-[var(--ui-code-bg)] text-[var(--ui-code-fg)]">
                <p className="truncate border-b border-white/10 px-2 py-1 font-mono text-platform-caption leading-[1.5] text-[var(--ui-code-muted)]">
                  {hunk.header}
                </p>
                <CodevalancheStudioDiff path={file.path} header={hunk.header} lines={hunk.lines.slice(0, 10).map(line => ({type: line.type, value: line.content}))} truncated />
              </div>
            ))}
          </div>
        ))}
      </div>
    </div>
  )
}
