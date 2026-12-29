import { translateCodevalancheStudio as studioT } from "../../../lib/localization/codevalancheStudioLocalization.ts"
import type { CodevalancheWorkspaceActivityEnvironmentSnapshot } from "../../../lib/codevalanche/workspace/workspaceActivityReadContract.ts"
import type {
  CodevalancheWorkspaceConversationReport,
  CodevalancheWorkspacePreviewSession,
} from "@/lib/codevalanche/workspace/workspaceSchemas.ts"

export type CodevalancheStudioEnvironmentActivitySnapshot = CodevalancheWorkspaceActivityEnvironmentSnapshot

type CodevalancheStudioEnvironmentActivityRowId =
  | "changes"
  | "environment"
  | "branch"
  | "commit_push"
  | "local_servers"
  | "repository"

export type CodevalancheStudioEnvironmentActivityRow = {
  id: CodevalancheStudioEnvironmentActivityRowId
  label: string
  trailing: string | null
  section: "environment" | "repository"
  disabled?: boolean
  disabledReason?: string | null
}

/**
 * The Environment panel has a stable information hierarchy. Keeping that
 * order in one pure projection prevents JSX conditionals from silently moving
 * a Git control below optional sections or exposing a Git-only action for a
 * plain folder.
 */
export function buildCodevalancheStudioEnvironmentActivityRows(input: {
  snapshot: CodevalancheStudioEnvironmentActivitySnapshot
  localServerCount: number
}): CodevalancheStudioEnvironmentActivityRow[] {
  const rows: CodevalancheStudioEnvironmentActivityRow[] = []
  const snapshot = input.snapshot
  if (snapshot.isGitRepo) {
    rows.push({
      id: "changes",
      label: studioT("studio.controls.sidePanel.changes"),
      trailing: snapshot.additions === null || snapshot.deletions === null
        || (snapshot.additions === 0 && snapshot.deletions === 0)
        ? null
        : `+${snapshot.additions} -${snapshot.deletions}`,
      section: "environment",
    })
  }
  rows.push({ id: "environment", label: studioT("studio.remaining.local"), trailing: null, section: "environment" })
  if (snapshot.isGitRepo) {
    rows.push({
      id: "branch",
      label: snapshot.detached ? studioT("studio.remaining.detachedHEAD") : snapshot.branch || studioT("studio.environment.unbornBranch"),
      trailing: formatBranchDivergence(snapshot.ahead, snapshot.behind),
      section: "environment",
    })
    rows.push({ id: "commit_push", label: studioT("studio.controls.git.commit"), trailing: null, section: "environment" })
  }
  rows.push({
    id: "local_servers",
    label: studioT("studio.environment.localServers"),
    trailing: String(Math.max(0, Math.floor(input.localServerCount))),
    section: "environment",
  })
  if (snapshot.repository) {
    rows.push({
      id: "repository",
      label: snapshot.repository.nameWithOwner,
      trailing: null,
      section: "repository",
    })
  }
  return rows
}

export type CodevalancheStudioEnvironmentOutputRow = {
  path: string
  name: string
  createdAt: string
}

export type CodevalancheStudioEnvironmentKnownLocalServer = {
  id: string
  label: string
  detail: string
  canStop: boolean
}

/**
 * The Output section lists files attributed to the active thread. Codevalanche
 * already records that attribution as changedPaths on activity entries, so the
 * panel projects those paths directly instead of relabeling runs/tool calls as
 * files. Empty reports produce no section.
 */
export function buildCodevalancheStudioEnvironmentOutputRows(
  report: CodevalancheWorkspaceConversationReport | null,
): CodevalancheStudioEnvironmentOutputRow[] {
  if (!report) return []
  const seen = new Set<string>()
  const rows: CodevalancheStudioEnvironmentOutputRow[] = []
  // Newest first: the last files written are the ones being looked for.
  for (const entry of [...report.entries].reverse()) {
    for (const candidate of entry.changedPaths) {
      const path = normalizeOutputPath(candidate)
      if (!path || seen.has(path)) continue
      seen.add(path)
      rows.push({
        path,
        name: path.split("/").at(-1) || path,
        createdAt: entry.createdAt,
      })
    }
  }
  return rows
}

/**
 * Codevalanche does not have an OS-wide process monitor. The only process it
 * can identify and stop without guessing is its own preview session, so this
 * projection stays deliberately capability-scoped.
 */
export function buildCodevalancheStudioKnownLocalServers(
  preview: CodevalancheWorkspacePreviewSession | null,
): CodevalancheStudioEnvironmentKnownLocalServer[] {
  if (preview?.status !== "running" || !preview.url) return []
  let detail = preview.url
  try {
    const url = new URL(preview.url)
    detail = url.port ? `${url.hostname}:${url.port}` : url.host
  } catch {
    // Keep the persisted server identity when a legacy session has a bad URL.
  }
  return [{
    id: "codevalanche-preview",
    label: studioT("studio.activity.previewServer"),
    detail,
    canStop: true,
  }]
}

function normalizeOutputPath(value: string): string | null {
  if (typeof value !== "string") return null
  const normalized = value.trim().replace(/\\/g, "/").replace(/^\.\//, "")
  if (
    !normalized
    || normalized.startsWith("/")
    || /^[a-z]:\//i.test(normalized)
    || normalized.split("/").some((segment) => segment === "..")
    || normalized === ".env"
    || normalized.startsWith(".creator/")
  ) return null
  return normalized
}

function formatBranchDivergence(ahead: number | null, behind: number | null): string | null {
  const parts: string[] = []
  if (ahead && ahead > 0) parts.push(studioT("studio.environment.ahead", { count: ahead }))
  if (behind && behind > 0) parts.push(studioT("studio.environment.behind", { count: behind }))
  return parts.length > 0 ? parts.join(" · ") : null
}
