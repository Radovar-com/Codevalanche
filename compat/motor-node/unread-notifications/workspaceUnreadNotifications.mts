import { createHash } from "node:crypto"
import fs from "node:fs/promises"
import path from "node:path"

import { listCodevalancheWorkspaces } from "../../../lib/codevalanche/workspace/workspaceStore.ts"
import { listWorkspaceConversations } from "../../../lib/codevalanche/workspace/workspaceConversations.ts"
import { isWorkspaceConversationReplyActivity, isWorkspaceConversationUnread, type CodevalancheWorkspaceConversationSummary } from "../../../lib/codevalanche/workspace/workspaceConversationTypes.ts"
import { CODEVALANCHE_LOCAL_TENANT_ID, type CodevalancheWorkspaceTenantContext } from "../../../lib/codevalanche/workspace/workspaceTenantContext.ts"
import { resolveCodevalancheWorkspaceInternalMetadataPath } from "../../../lib/codevalanche/workspace/workspaceInternalMetadataPath.ts"
import { runWithCodevalancheWorkspacePhysicalFactMemo } from "../../../lib/codevalanche/workspace/workspaceRequestReadMemo.ts"
import { getTenantStorageRoot, getTenantWorkspaceDirectory, getWorkspaceStorageRoot } from "../../../lib/codevalanche/workspace/workspaceStoragePaths.ts"

import type { CodevalancheUnreadNotification, CodevalancheUnreadNotificationsReport } from "../../../lib/codevalanche/workspace/workspaceUnreadNotifications.ts"
export type { CodevalancheUnreadNotification, CodevalancheUnreadConversationTarget, CodevalancheUnreadNotificationsReport } from "../../../lib/codevalanche/workspace/workspaceUnreadNotifications.ts"

export function projectUnreadConversationNotifications(workspace: { id: string; name: string }, conversations: readonly CodevalancheWorkspaceConversationSummary[]): CodevalancheUnreadNotification[] {
  return conversations.filter(conversation => !conversation.archived && !conversation.deletedAt
    && isWorkspaceConversationUnread(conversation)
    && isWorkspaceConversationReplyActivity(conversation))
    .map(conversation => ({
      workspaceId: workspace.id, conversationId: conversation.id, workspaceName: workspace.name,
      title: conversation.title, updatedAt: conversation.updatedAt,
      lastActivityId: conversation.lastActivityId, lastActivityOrder: conversation.lastActivityOrder,
      href: `/studio?workspaceId=${encodeURIComponent(workspace.id)}&conversationId=${encodeURIComponent(conversation.id)}`,
    }))
}

/**
 * Lane C8 (idle load), then speed item 19 (3 Nov 2026).
 *
 * The badge asks on every native change notification and every 10 s without
 * them. A full read lists every project and reads every project's conversation
 * ledger; on the reference profile that took a median of 6.5 s (max 48 s) while an
 * agent was running, because the old key was the process-wide write count: any
 * write at all (a run journal, a prompt queue, the UI state) threw the answer
 * away, and a native notification skipped the kept answer altogether.
 *
 * Now the answer is kept against exactly what it was read from: the registry
 * directories (projects added, removed, renamed) and each project's two
 * ledgers, `conversations.json` and `archive-deletions.json`, whose identity is
 * taken BEFORE they are read. A write by this process, by the native routes or
 * by hand changes a ledger's identity, so it is seen on the next ask; a write
 * anywhere else leaves the answer standing. When something did change, only the
 * projects whose ledgers changed are read again. One read per profile runs at a
 * time: an ask that arrives meanwhile waits for it and shares its answer.
 */
export const CODEVALANCHE_UNREAD_NOTIFICATIONS_REPORT_MAX_AGE_MS = 10 * 60_000

type WorkspaceUnreadPart = {
  /** Project name and ledger identities, or null when they could not be taken. */
  readonly signature: string | null
  readonly files: ReadonlyArray<readonly [string, string]>
  readonly items: CodevalancheUnreadNotification[]
}
export type CodevalancheUnreadComputation = {
  readonly report: CodevalancheUnreadNotificationsReport
  /** Every ledger the report was read from, with the identity it had before the read. */
  readonly files: ReadonlyMap<string, string>
  /** False when a ledger's identity could not be taken: such an answer is never kept. */
  readonly keepable: boolean
  readonly parts: ReadonlyMap<string, WorkspaceUnreadPart>
}

type CachedUnreadReport = {
  readonly registry: string
  readonly computedAtMs: number
  readonly computation: CodevalancheUnreadComputation
}

type UnreadReportCacheGlobal = typeof globalThis & {
  __codevalancheUnreadNotificationsReportCache?: Map<string, CachedUnreadReport>
  __codevalancheUnreadNotificationsInFlight?: Map<string, Promise<unknown>>
}

function reportCache(): Map<string, CachedUnreadReport> {
  const cell = globalThis as UnreadReportCacheGlobal
  return cell.__codevalancheUnreadNotificationsReportCache ??= new Map()
}

function inFlightReads(): Map<string, Promise<unknown>> {
  const cell = globalThis as UnreadReportCacheGlobal
  return cell.__codevalancheUnreadNotificationsInFlight ??= new Map()
}

/** Test seam: forget every kept report. */
export function resetCodevalancheUnreadNotificationsReportCache(): void {
  reportCache().clear()
  inFlightReads().clear()
}

export type CodevalancheUnreadNotificationsReadOptions = {
  readonly now?: () => number
  /** Test seam: the registry-directories signature. Production stats them. */
  readonly readRegistrySignature?: (tenantId: string) => Promise<string>
  /** Test seam: a ledger's identity. Production stats it. */
  readonly readFileIdentity?: (filePath: string) => Promise<string>
  /** Test seam: the read. Production lists every project and reads the changed ledgers. */
  readonly computeReport?: (
    tenantContext: CodevalancheWorkspaceTenantContext,
    previous: CodevalancheUnreadComputation | null,
  ) => Promise<CodevalancheUnreadComputation>
}

export async function readWorkspaceUnreadNotifications(
  tenantContext: CodevalancheWorkspaceTenantContext,
  options: CodevalancheUnreadNotificationsReadOptions = {},
): Promise<CodevalancheUnreadNotificationsReport> {
  const now = options.now ?? Date.now
  const readFileIdentity = options.readFileIdentity ?? statIdentity
  const tenantId = tenantContext.tenantId
  const inFlight = inFlightReads()
  for (;;) {
    // Never a second scan beside a running one: wait for it, then check again.
    const running = inFlight.get(tenantId)
    if (running) await running.catch(() => undefined)
    // Captured BEFORE anything is read: a project added meanwhile moves it.
    const registry = await (options.readRegistrySignature ?? readCodevalancheUnreadRegistrySignature)(tenantId)
      .catch(() => null)
    const kept = reportCache().get(tenantId)
    if (registry !== null && kept && kept.registry === registry && now() - kept.computedAtMs < CODEVALANCHE_UNREAD_NOTIFICATIONS_REPORT_MAX_AGE_MS
      && await sameFileIdentities(kept.computation.files, readFileIdentity)) {
      return cloneUnreadReport(kept.computation.report)
    }
    if (inFlight.has(tenantId)) continue
    const read = (options.computeReport ?? ((context, previous) => computeWorkspaceUnreadNotifications(context, previous, { readFileIdentity })))(
      tenantContext, kept?.computation ?? null)
    inFlight.set(tenantId, read)
    try {
      const computation = await read
      if (registry !== null && computation.keepable) {
        reportCache().set(tenantId, { registry, computedAtMs: now(), computation })
      } else {
        reportCache().delete(tenantId)
      }
      return cloneUnreadReport(computation.report)
    } finally {
      if (inFlight.get(tenantId) === read) inFlight.delete(tenantId)
    }
  }
}

/** The full read, with nothing reused. */
export async function readWorkspaceUnreadNotificationsUncached(tenantContext: CodevalancheWorkspaceTenantContext): Promise<CodevalancheUnreadNotificationsReport> {
  return (await computeWorkspaceUnreadNotifications(tenantContext, null)).report
}

/**
 * Every project's registry entry, and the conversation ledger of each project
 * whose ledgers changed since `previous` (all of them when there is none).
 *
 * #175: one physical-fact scope for the whole read, the scope the listing
 * already opens for itself. Without it every project's ledger read asked
 * `lstatSync` + `realpathSync.native` again about the registry directory and
 * project root the listing had just checked. Measured on a 45-entry registry
 * (25 live projects, 20 whose folder is gone): 631 root-identity captures on the
 * first read and 389 on a repeat, 271 and 96 with the scope. It shares only those
 * synchronous facts, keyed on the registered identity, never a read (see the
 * scope's own comment).
 */
export async function computeWorkspaceUnreadNotifications(
  tenantContext: CodevalancheWorkspaceTenantContext,
  previous: CodevalancheUnreadComputation | null,
  options: {
    readFileIdentity?: (filePath: string) => Promise<string>
    /** Test seam: one project's conversation summaries. */
    listConversations?: typeof listWorkspaceConversations
  } = {},
): Promise<CodevalancheUnreadComputation> {
  const readFileIdentity = options.readFileIdentity ?? statIdentity
  const listConversations = options.listConversations ?? listWorkspaceConversations
  return runWithCodevalancheWorkspacePhysicalFactMemo(async () => {
    const workspaces = await listCodevalancheWorkspaces({ tenantContext })
    const parts = new Map<string, WorkspaceUnreadPart>()
    // Only summaries are needed: no transcript, file scan, CLI probe or diff.
    // Bound simultaneous disk reads without truncating the global count.
    for (let index = 0; index < workspaces.length; index += 4) {
      await Promise.all(workspaces.slice(index, index + 4).map(async (workspace) => {
        let files: Array<readonly [string, string]> = []
        let signature: string | null = null
        try {
          const ledgers = [
            resolveCodevalancheWorkspaceInternalMetadataPath(workspace.rootDir, ".creator/conversations.json"),
            resolveCodevalancheWorkspaceInternalMetadataPath(getTenantWorkspaceDirectory(workspace.tenantId || tenantContext.tenantId, workspace.id), ".creator/archive-deletions.json"),
          ]
          files = await Promise.all(ledgers.map(async (file) => [file, await readFileIdentity(file)] as const))
          signature = [workspace.name, ...files.map(([file, identity]) => `${file}=${identity}`)].join("\u0000")
        } catch {
          files = []
          signature = null
        }
        const known = previous?.parts.get(workspace.id)
        if (signature !== null && known?.signature === signature) {
          parts.set(workspace.id, known)
          return
        }
        const items = projectUnreadConversationNotifications(workspace,
          await listConversations({ workspaceId: workspace.id, archived: "exclude", tenantContext }))
        parts.set(workspace.id, { signature, files, items })
      }))
    }
    const items = [...parts.values()].flatMap((part) => part.items.map((item) => ({ ...item })))
    items.sort((a, b) => b.updatedAt.localeCompare(a.updatedAt))
    return {
      report: { items, unreadCount: items.length },
      files: new Map([...parts.values()].flatMap((part) => part.files)),
      keepable: [...parts.values()].every((part) => part.signature !== null),
      parts,
    }
  })
}

async function sameFileIdentities(files: ReadonlyMap<string, string>, readFileIdentity: (filePath: string) => Promise<string>): Promise<boolean> {
  const current = await Promise.all([...files].map(async ([file, identity]) => identity === await readFileIdentity(file).catch(() => "unreadable")))
  return current.every(Boolean)
}

/**
 * The directories a registry listing reads, and every project entry in them:
 * a project added, removed, restored or marked changes a directory's entries
 * and therefore its modification time or file id. One `readdir` per registry
 * root and one `stat` per entry — no manifest, ledger or project root is read.
 */
export async function readCodevalancheUnreadRegistrySignature(tenantId: string): Promise<string> {
  const tenantRoot = getTenantStorageRoot(tenantId)
  const roots = [tenantRoot, path.join(/*turbopackIgnore: true*/ tenantRoot, tenantId)]
  if (tenantId === CODEVALANCHE_LOCAL_TENANT_ID) roots.push(getWorkspaceStorageRoot())
  const parts: string[] = []
  for (const root of [...new Set(roots)]) {
    parts.push(`${root}=${await statIdentity(root)}`)
    let entries: import("node:fs").Dirent[]
    try {
      entries = await fs.readdir(/*turbopackIgnore: true*/ root, { withFileTypes: true })
    } catch {
      continue
    }
    for (const entry of entries.filter((item) => item.isDirectory() && item.name.startsWith("cws_")).sort((a, b) => a.name.localeCompare(b.name))) {
      parts.push(`${entry.name}=${await statIdentity(path.join(/*turbopackIgnore: true*/ root, entry.name))}`)
    }
  }
  return createHash("sha256").update(parts.join("\n")).digest("hex")
}

async function statIdentity(filePath: string): Promise<string> {
  try {
    const entry = await fs.stat(/*turbopackIgnore: true*/ filePath, { bigint: true })
    return `${entry.mtimeNs}:${entry.ctimeNs}:${entry.ino}:${entry.size}`
  } catch {
    return "absent"
  }
}

function cloneUnreadReport(report: CodevalancheUnreadNotificationsReport): CodevalancheUnreadNotificationsReport {
  return { unreadCount: report.unreadCount, items: report.items.map((item) => ({ ...item })) }
}
