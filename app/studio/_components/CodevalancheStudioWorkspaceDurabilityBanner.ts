import { translateCodevalancheStudio as studioT } from "../../../lib/localization/codevalancheStudioLocalization.ts"
import { createElement } from "react"
import { Warning, RotateCcw } from "@/components/ui/icons"

import type { WorkspaceRecovery } from "./codevalancheStudioWorkspaceDurability.ts"
import type { CodevalancheStudioWorkspacePanels } from "./codevalancheStudioShellProps"
import type { useCodevalancheStudioWorkspaceSnapshotRestore } from "./useCodevalancheStudioWorkspaceSnapshotRestore"

type RecoveryPanel = Pick<CodevalancheStudioWorkspacePanels, "workspaceDurability" | "latestWorkspaceSnapshotId">
type SnapshotRestore = Pick<ReturnType<typeof useCodevalancheStudioWorkspaceSnapshotRestore>, "isRestoring" | "restoreLatestSnapshot">

export type WorkspaceRecoveryControls = RecoveryPanel & {
  recovery?: WorkspaceRecovery
  isRestoringSnapshot: SnapshotRestore["isRestoring"]
  onRestoreLatestSnapshot: (snapshotId: string) => void
}

export function buildWorkspaceRecoveryControls(
  selected: RecoveryPanel | null | undefined,
  recovery: WorkspaceRecovery,
  restore: SnapshotRestore,
): WorkspaceRecoveryControls {
  return {
    workspaceDurability: selected?.workspaceDurability ?? null,
    latestWorkspaceSnapshotId: selected?.latestWorkspaceSnapshotId || null,
    recovery,
    isRestoringSnapshot: restore.isRestoring,
    onRestoreLatestSnapshot: snapshotId => void restore.restoreLatestSnapshot(snapshotId),
  }
}

const MAX_VISIBLE_FILES = 6
const actionStyle = [
  "inline-flex h-[var(--cv-control-md)] shrink-0 items-center gap-2 rounded-[var(--cv-radius-control)] border border-[var(--cv-border-subtle)]",
  "bg-[var(--cv-surface)] px-3 text-xs font-semibold text-[var(--codevalanche-neutral-900)] shadow-sm",
  "transition-colors ui-hover-surface disabled:cursor-not-allowed disabled:opacity-55",
].join(" ")

export function CodevalancheStudioWorkspaceDurabilityBanner({
  workspaceDurability: status,
  recovery,
  latestWorkspaceSnapshotId,
  isRestoringSnapshot: isRestoring,
  onRestoreLatestSnapshot,
}: WorkspaceRecoveryControls) {
  if (!status?.interruptedMutation) {
    if (status?.journalStatus !== "clear" || !recovery?.restoreId || recovery.restoreId !== latestWorkspaceSnapshotId
      || !onRestoreLatestSnapshot || recovery.checking) return null
    return createElement("div", { className: "mt-3 flex flex-wrap items-center gap-2 text-sm" },
      createElement("span", { role: "status" }, studioT("studio.componentCopy.journalChecked")),
      createElement("button", {
        type: "button", className: actionStyle, disabled: isRestoring, "data-testid": "workspace-recovery-restore",
        onClick: () => onRestoreLatestSnapshot(latestWorkspaceSnapshotId),
      }, isRestoring ? studioT("studio.componentCopy.restoring") : studioT("studio.componentCopy.restoreLatest")),
      createElement("button", { type: "button", className: actionStyle, onClick: recovery.dismiss }, studioT("studio.core.dismiss")),
    )
  }

  const visibleFiles = status.files.slice(0, MAX_VISIBLE_FILES)
  const remainingCount = Math.max(0, status.fileCount - visibleFiles.length)
  const unavailable = status.journalStatus === "unavailable"
  const corrupt = status.journalStatus === "corrupt"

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
            unavailable ? studioT("studio.componentCopy.journalUnavailable") : studioT("studio.componentCopy.interrupted"),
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
          unavailable ? studioT("studio.componentCopy.journalRetryDetail")
            : corrupt ? studioT("studio.componentCopy.journalCorrupt")
            : studioT("studio.componentCopy.interruptedDetail"),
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
          : unavailable || corrupt ? null : createElement("p", { className: "mt-2 text-xs" }, studioT("studio.componentCopy.journalMissing")),
      ),
      createElement(
        "button",
        {
          type: "button",
          disabled: !recovery || recovery.checking || isRestoring,
          onClick: recovery?.retry,
          className: actionStyle,
        },
        createElement(RotateCcw, { className: "size-[var(--cv-icon)]", "aria-hidden": true }),
        recovery?.checking ? studioT("studio.core.loading") : studioT("studio.core.retry"),
      ),
    ),
  )
}
