import { translateCodevalancheStudio as studioT } from "../../../lib/localization/codevalancheStudioLocalization.ts"
import { createElement } from "react"
import { Warning, RotateCcw } from "@/components/ui/icons"

import type { CodevalancheStudioWorkspaceDurabilityStatus } from "./codevalancheStudioWorkspaceDurability.ts"

type CodevalancheStudioWorkspaceDurabilityBannerProps = {
  status: CodevalancheStudioWorkspaceDurabilityStatus | null
  latestWorkspaceSnapshotId: string | null
  isRestoring?: boolean
  onRestoreLatestSnapshot?: (snapshotId: string) => void
}

const MAX_VISIBLE_FILES = 6

export function CodevalancheStudioWorkspaceDurabilityBanner({
  status,
  latestWorkspaceSnapshotId,
  isRestoring = false,
  onRestoreLatestSnapshot,
}: CodevalancheStudioWorkspaceDurabilityBannerProps) {
  if (!status?.interruptedMutation) {
    return null
  }

  const visibleFiles = status.files.slice(0, MAX_VISIBLE_FILES)
  const remainingCount = Math.max(0, status.fileCount - visibleFiles.length)
  const canRestore = Boolean(latestWorkspaceSnapshotId && onRestoreLatestSnapshot && !isRestoring)

  function handleRestore() {
    if (!latestWorkspaceSnapshotId || !onRestoreLatestSnapshot) return
    onRestoreLatestSnapshot(latestWorkspaceSnapshotId)
  }

  return createElement(
    "div",
    {
      role: "alert",
      "data-testid": "workspace-durability-warning",
      className: [
        "mt-3 rounded-[var(--cv-radius-control)] border border-[var(--cv-warning)]/45 bg-[var(--cv-warning)]/10 px-4 py-3",
        "text-sm text-[var(--codevalanche-neutral-900)] shadow-sm",
      ].join(" "),
    },
    createElement(
      "div",
      { className: "flex items-start gap-3" },
      createElement(
        "span",
        {
          className: [
            "mt-1 inline-flex h-8 w-8 shrink-0 items-center justify-center rounded-[var(--cv-radius-control)]",
            "bg-[var(--cv-warning)]/15 text-[var(--cv-warning)]",
          ].join(" "),
        },
        createElement(Warning, { className: "size-[var(--cv-icon)]", "aria-hidden": true }),
      ),
      createElement(
        "div",
        { className: "min-w-0 flex-1" },
        createElement(
          "div",
          { className: "flex flex-wrap items-center gap-2" },
          createElement(
            "p",
            { className: "font-semibold text-[var(--codevalanche-neutral-900)]" },
            studioT("studio.componentCopy.interrupted"),
          ),
          status.runId
            ? createElement(
              "span",
              {
                className: [
                  "inline-flex max-w-full items-center rounded-[var(--cv-radius-control)] border border-[var(--cv-border-subtle)]",
                  "bg-[var(--cv-surface)] px-2 py-0 text-xs font-medium text-[var(--codevalanche-neutral-600)]",
                ].join(" "),
              },
              status.runId,
            )
            : null,
        ),
        createElement(
          "p",
          { className: "mt-1 text-[var(--codevalanche-neutral-700)]" },
          studioT("studio.componentCopy.interruptedDetail"),
        ),
        visibleFiles.length > 0
          ? createElement(
            "ul",
            { className: "mt-2 grid gap-1 text-xs text-[var(--codevalanche-neutral-700)]" },
            ...visibleFiles.map((file) =>
              createElement(
                "li",
                { key: `${file.action}:${file.relativePath}`, className: "flex min-w-0 items-center gap-2" },
                createElement(
                  "span",
                  {
                    className: [
                      "shrink-0 rounded-[var(--cv-radius-control)] border border-[var(--cv-border-subtle)]",
                      "bg-[var(--cv-surface)] px-2 py-0 font-medium uppercase",
                    ].join(" "),
                  },
                  file.action,
                ),
                createElement(
                  "code",
                  { className: "min-w-0 truncate font-mono text-[var(--codevalanche-neutral-800)]" },
                  file.relativePath,
                ),
              ),
            ),
            remainingCount > 0
              ? createElement(
                "li",
                { key: "remaining", className: "text-[var(--codevalanche-neutral-600)]" },
                studioT("studio.count.moreAffectedPaths", { count: remainingCount }),
              )
              : null,
          )
          : createElement(
            "p",
            { className: "mt-2 text-xs text-[var(--codevalanche-neutral-600)]" },
            status.journalStatus === "corrupt"
              ? studioT("studio.componentCopy.journalCorrupt")
              : studioT("studio.componentCopy.journalMissing"),
          ),
      ),
      createElement(
        "button",
        {
          type: "button",
          disabled: !canRestore,
          onClick: handleRestore,
          className: [
            "inline-flex h-[var(--cv-control-md)] shrink-0 items-center gap-2 rounded-[var(--cv-radius-control)] border border-[var(--cv-border-subtle)]",
            "bg-[var(--cv-surface)] px-3 text-xs font-semibold text-[var(--codevalanche-neutral-900)] shadow-sm",
            "transition-colors ui-hover-surface disabled:cursor-not-allowed disabled:opacity-55",
          ].join(" "),
        },
        createElement(RotateCcw, { className: "size-[var(--cv-icon)]", "aria-hidden": true }),
        isRestoring ? studioT("studio.componentCopy.restoring") : studioT("studio.componentCopy.restoreLatest"),
      ),
    ),
  )
}
