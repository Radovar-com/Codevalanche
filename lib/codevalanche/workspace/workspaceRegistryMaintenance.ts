import { getEnvironment } from '../../config/environment.ts'
import fs from "node:fs/promises"
import path from "node:path"
import { isCodevalancheWorkspaceResourceId } from "./workspacePathPolicyShared.ts"

import { writeJsonFileAtomic } from "./workspaceAtomicWrite.ts"
import {
  normalizeWorkspaceRootForComparison,
  readExternalWorkspaceRootPointerForRegistryInspection,
} from "./workspaceExternalMetadataSidecar.ts"
import { prepareContainedCodevalancheMetadataWritePath } from "./workspaceInternalMetadataPath.ts"
import { withCodevalancheWorkspaceMutationLock } from "./workspaceMutationMutex.ts"
import {
  buildCodevalancheWorkspaceRegistryMutationLockKey,
  publishCodevalancheWorkspaceRegistryRemovalMarkerLockHeld,
  readCodevalancheWorkspaceRegistryRemovalMarkerStrict,
} from "./workspaceRegistryRemoval.ts"
import { prepareContainedWriteUnderRoot } from "./workspaceStoreFileTree.ts"
import {
  getTenantStorageRoot,
  getTenantWorkspaceDirectory,
  getWorkspaceStorageRoot,
} from "./workspaceStoragePaths.ts"
import {
  CODEVALANCHE_LOCAL_TENANT_ID,
  getCurrentCodevalancheWorkspaceTenantContext,
  type CodevalancheWorkspaceTenantContext,
} from "./workspaceTenantContext.ts"

const CODEVALANCHE_WORKSPACE_REGISTRY_MISSING_MARKER = "registry-missing.json"
const CODEVALANCHE_WORKSPACE_REGISTRY_UNREADABLE_MARKER = "registry-unreadable.json"
const REGISTRY_MAINTENANCE_RETENTION_DAYS = 30
const DAY_MS = 24 * 60 * 60 * 1000
/** Enough of the failure to recognise it later; never the whole stack. */
const UNREADABLE_MARKER_REASON_MAX_LENGTH = 300

export type CodevalancheWorkspaceRegistryMissingMarker = {
  schemaVersion: 1
  workspaceId: string
  tenantId: string
  rootDir: string
  firstSeenMissingAt: string
}

type CodevalancheWorkspaceRegistryUnreadableMarker = {
  schemaVersion: 1
  workspaceId: string
  tenantId: string
  reason: string
  firstSeenUnreadableAt: string
}

export type CodevalancheWorkspaceRegistryMaintenancePreview = {
  missingCount: number
  eligibleCount: number
  retentionDays: 30
}

class CodevalancheWorkspaceRegistryMaintenanceStalePreviewError extends Error {
  constructor() {
    super("Workspace registry maintenance preview changed; preview again before confirming.")
    this.name = "CodevalancheWorkspaceRegistryMaintenanceStalePreviewError"
  }
}

type MissingMarkerInspection = {
  marker: CodevalancheWorkspaceRegistryMissingMarker
  rootExists: boolean
  eligible: boolean
}

type RegistryMaintenanceTestEvent = Readonly<{
  phase: "apply-lock-entered"
  tenantId: string
  workspaceId: string
}>

let activeTestObserver: ((event: RegistryMaintenanceTestEvent) => void | Promise<void>) | null = null

export async function withWorkspaceRegistryMaintenanceTestObserver<T>(
  observer: (event: RegistryMaintenanceTestEvent) => void | Promise<void>,
  run: () => Promise<T>,
): Promise<T> {
  if (getEnvironment().NODE_ENV !== "test") {
    throw new Error("Workspace registry maintenance test observation is unavailable outside test mode.")
  }
  if (activeTestObserver) throw new Error("Workspace registry maintenance test observation cannot overlap.")
  activeTestObserver = observer
  try {
    return await run()
  } finally {
    activeTestObserver = null
  }
}

export function buildCodevalancheWorkspaceRegistryMissingMarkerPath(input: {
  tenantId: string
  workspaceId: string
}) {
  return path.join(
    getTenantWorkspaceDirectory(input.tenantId, input.workspaceId),
    ".creator",
    CODEVALANCHE_WORKSPACE_REGISTRY_MISSING_MARKER,
  )
}

export function buildCodevalancheWorkspaceRegistryUnreadableMarkerPath(input: {
  tenantId: string
  workspaceId: string
}) {
  return path.join(
    getTenantWorkspaceDirectory(input.tenantId, input.workspaceId),
    ".creator",
    CODEVALANCHE_WORKSPACE_REGISTRY_UNREADABLE_MARKER,
  )
}

/**
 * QUARANTINE, NOT SILENCE. An entry whose manifest cannot be read is still
 * read on every listing and comes back the moment it can be loaded; what the
 * marker suppresses is the WARNING, which was being written once per entry per
 * request. Measured in the owner's logs/sidecar.log over 38.9 h: 21 entries
 * whose `.creator/workspace.json` was gone produced 97,945 warnings -- 2,516
 * an hour, for ever, for a condition that never changes on its own.
 *
 * `cws_example` on that profile is the shape:
 * the workspace directory exists and holds `.creator/mutations/`, but no
 * manifest and no external-root pointer. Nothing can ever read it, and nothing
 * ever will.
 */
export async function inspectUnreadableWorkspaceRegistryEntryBeforeListing(input: {
  tenantId: string
  workspaceId: string
}): Promise<"not-quarantined" | "quarantined"> {
  return await readUnreadableMarker(input) ? "quarantined" : "not-quarantined"
}

/** Records the failure once. `already-quarantined` means a concurrent listing got there first. */
export async function quarantineUnreadableWorkspaceRegistryEntry(input: {
  tenantId: string
  workspaceId: string
  error: unknown
  now?: Date
}): Promise<"quarantined" | "already-quarantined" | "not-quarantinable"> {
  try {
    return await withCodevalancheWorkspaceRegistryMutationLock(
      input.tenantId,
      input.workspaceId,
      async () => {
        if (await readUnreadableMarker(input)) return "already-quarantined"
        const marker: CodevalancheWorkspaceRegistryUnreadableMarker = {
          schemaVersion: 1,
          workspaceId: input.workspaceId,
          tenantId: input.tenantId,
          reason: describeUnreadableReason(input.error),
          firstSeenUnreadableAt: (input.now ?? new Date()).toISOString(),
        }
        await writeJsonFileAtomic(await prepareUnreadableMarkerMutationPath(input), marker)
        return "quarantined"
      },
    )
  } catch {
    // A quarantine that cannot be written is not a reason to lose the report:
    // the caller falls back to the per-request warning it always wrote.
    return "not-quarantinable"
  }
}

/** The entry loaded again: drop the quarantine so the next failure is reported. */
export async function clearUnreadableWorkspaceRegistryQuarantine(input: {
  tenantId: string
  workspaceId: string
}): Promise<void> {
  try {
    await withCodevalancheWorkspaceRegistryMutationLock(
      input.tenantId,
      input.workspaceId,
      () => unlinkUnreadableMarkerContained(input),
    )
  } catch {
    // A stale marker costs one unreported failure, never a listed workspace.
  }
}

function describeUnreadableReason(error: unknown): string {
  const code = (error as NodeJS.ErrnoException | null)?.code
  const message = error instanceof Error ? error.message : String(error)
  const described = typeof code === "string" && code.length > 0 ? `${code}: ${message}` : message
  return described.slice(0, UNREADABLE_MARKER_REASON_MAX_LENGTH)
}

export function withCodevalancheWorkspaceRegistryMutationLock<T>(
  tenantId: string,
  workspaceId: string,
  run: () => Promise<T>,
) {
  return withCodevalancheWorkspaceMutationLock(
    buildCodevalancheWorkspaceRegistryMutationLockKey(tenantId, workspaceId),
    run,
  )
}

export async function inspectMissingWorkspaceBeforeRegistryListing(input: {
  tenantId: string
  workspaceId: string
}): Promise<"continue" | "skip-silently"> {
  const marker = await readMissingMarker(input)
  if (!marker) return "continue"
  await reconcileMarkerWithAuthoritativePointer(input, marker)
  if (await pathIsAbsent(marker.rootDir)) return "skip-silently"

  return withCodevalancheWorkspaceRegistryMutationLock(
    input.tenantId,
    input.workspaceId,
    async () => {
      const currentMarker = await readMissingMarker(input)
      if (!currentMarker) return "continue"
      await reconcileMarkerWithAuthoritativePointer(input, currentMarker)
      if (await pathIsAbsent(currentMarker.rootDir)) return "skip-silently"
      await unlinkMissingMarkerContained(input)
      return "continue"
    },
  )
}

export async function markMissingWorkspaceFromRegistryListing(input: {
  tenantId: string
  workspaceId: string
  error: unknown
  now?: Date
}): Promise<"marked" | "already-marked" | "not-a-missing-root"> {
  if (!errorChainIncludesEnoent(input.error)) return "not-a-missing-root"

  return withCodevalancheWorkspaceRegistryMutationLock(
    input.tenantId,
    input.workspaceId,
    async () => {
      const sidecarRoot = getTenantWorkspaceDirectory(input.tenantId, input.workspaceId)
      const rootDir = await readExternalWorkspaceRootPointerForRegistryInspection(sidecarRoot)
      if (!rootDir || !await pathIsAbsent(rootDir)) return "not-a-missing-root"
      const existing = await readMissingMarker(input)
      if (existing) {
        await reconcileMarkerWithAuthoritativePointer(input, existing, rootDir)
        return "already-marked"
      }
      const marker: CodevalancheWorkspaceRegistryMissingMarker = {
        schemaVersion: 1,
        workspaceId: input.workspaceId,
        tenantId: input.tenantId,
        rootDir,
        firstSeenMissingAt: (input.now ?? new Date()).toISOString(),
      }
      await writeJsonFileAtomic(await prepareMissingMarkerMutationPath(input), marker)
      return "marked"
    },
  )
}

export async function clearMissingWorkspaceMarkerAfterRootRebindLockHeld(input: {
  tenantId: string
  workspaceId: string
  expectedRootDir: string
}) {
  const pointerRoot = await readExternalWorkspaceRootPointerForRegistryInspection(
    getTenantWorkspaceDirectory(input.tenantId, input.workspaceId),
  )
  if (!pointerRoot || !rootsEqual(pointerRoot, input.expectedRootDir)) {
    throw new Error("Rebound workspace root does not match the authoritative external-root pointer.")
  }
  await unlinkMissingMarkerContained(input)
}

export async function clearMissingWorkspaceMarkerForRestoredRoot(input: {
  tenantId: string
  workspaceId: string
  expectedRootDir: string
}) {
  return withCodevalancheWorkspaceRegistryMutationLock(input.tenantId, input.workspaceId, async () => {
    const marker = await readMissingMarker(input)
    if (!marker) return false
    await reconcileMarkerWithAuthoritativePointer(input, marker)
    if (!rootsEqual(marker.rootDir, input.expectedRootDir) || await pathIsAbsent(input.expectedRootDir)) {
      return false
    }
    await unlinkMissingMarkerContained(input)
    return true
  })
}

export async function previewCodevalancheWorkspaceRegistryMaintenance(input: {
  tenantContext?: CodevalancheWorkspaceTenantContext
  now?: Date
} = {}): Promise<CodevalancheWorkspaceRegistryMaintenancePreview> {
  const tenantContext = input.tenantContext ?? getCurrentCodevalancheWorkspaceTenantContext()
  return summarizeInspections(await inspectTenantMissingMarkers({
    tenantId: tenantContext.tenantId,
    now: input.now ?? new Date(),
  }))
}

export async function applyCodevalancheWorkspaceRegistryMaintenance(input: {
  tenantContext?: CodevalancheWorkspaceTenantContext
  confirmedEligibleCount?: number
  removedBy?: string | null
  now?: Date
} = {}): Promise<{
  removedCount: number
  skippedExistingCount: number
  skippedTooNewCount: number
  retentionDays: 30
}> {
  const tenantContext = input.tenantContext ?? getCurrentCodevalancheWorkspaceTenantContext()
  const now = input.now ?? new Date()
  const inspections = await inspectTenantMissingMarkers({ tenantId: tenantContext.tenantId, now })
  const preview = summarizeInspections(inspections)
  if (input.confirmedEligibleCount !== undefined && input.confirmedEligibleCount !== preview.eligibleCount) {
    throw new CodevalancheWorkspaceRegistryMaintenanceStalePreviewError()
  }

  let removedCount = 0
  let skippedExistingCount = 0
  let skippedTooNewCount = 0
  for (const inspection of inspections) {
    if (inspection.rootExists) {
      skippedExistingCount += 1
      continue
    }
    if (!inspection.eligible) {
      skippedTooNewCount += 1
      continue
    }

    const outcome = await withCodevalancheWorkspaceRegistryMutationLock(
      tenantContext.tenantId,
      inspection.marker.workspaceId,
      async () => {
        await activeTestObserver?.({
          phase: "apply-lock-entered",
          tenantId: tenantContext.tenantId,
          workspaceId: inspection.marker.workspaceId,
        })
        if (await readCodevalancheWorkspaceRegistryRemovalMarkerStrict({
          tenantId: tenantContext.tenantId,
          workspaceId: inspection.marker.workspaceId,
        })) return "already-removed" as const

        const currentMarker = await readMissingMarker({
          tenantId: tenantContext.tenantId,
          workspaceId: inspection.marker.workspaceId,
        })
        if (!currentMarker) return "existing" as const
        await reconcileMarkerWithAuthoritativePointer(
          { tenantId: tenantContext.tenantId, workspaceId: inspection.marker.workspaceId },
          currentMarker,
        )
        if (!isMarkerEligible(currentMarker, now)) return "too-new" as const
        if (!await pathIsAbsent(currentMarker.rootDir)) return "existing" as const
        await publishCodevalancheWorkspaceRegistryRemovalMarkerLockHeld({
          tenantId: tenantContext.tenantId,
          workspaceId: currentMarker.workspaceId,
          removedBy: input.removedBy,
        })
        return "removed" as const
      },
    )
    if (outcome === "removed") removedCount += 1
    else if (outcome === "existing") skippedExistingCount += 1
    else if (outcome === "too-new") skippedTooNewCount += 1
  }

  return {
    removedCount,
    skippedExistingCount,
    skippedTooNewCount,
    retentionDays: REGISTRY_MAINTENANCE_RETENTION_DAYS,
  }
}

function summarizeInspections(
  inspections: readonly MissingMarkerInspection[],
): CodevalancheWorkspaceRegistryMaintenancePreview {
  return {
    missingCount: inspections.filter((item) => !item.rootExists).length,
    eligibleCount: inspections.filter((item) => !item.rootExists && item.eligible).length,
    retentionDays: REGISTRY_MAINTENANCE_RETENTION_DAYS,
  }
}

async function inspectTenantMissingMarkers(input: { tenantId: string; now: Date }) {
  const inspections: MissingMarkerInspection[] = []
  for (const workspaceId of await listTenantWorkspaceIds(input.tenantId)) {
    if (await readCodevalancheWorkspaceRegistryRemovalMarkerStrict({
      tenantId: input.tenantId,
      workspaceId,
    })) continue
    const marker = await readMissingMarker({ tenantId: input.tenantId, workspaceId })
    if (!marker) continue
    await reconcileMarkerWithAuthoritativePointer({ tenantId: input.tenantId, workspaceId }, marker)
    inspections.push({
      marker,
      rootExists: !await pathIsAbsent(marker.rootDir),
      eligible: isMarkerEligible(marker, input.now),
    })
  }
  return inspections
}

function isMarkerEligible(marker: CodevalancheWorkspaceRegistryMissingMarker, now: Date) {
  const nowMs = now.getTime()
  if (!Number.isFinite(nowMs)) throw new Error("Registry maintenance requires a valid current time.")
  return nowMs - Date.parse(marker.firstSeenMissingAt) >= REGISTRY_MAINTENANCE_RETENTION_DAYS * DAY_MS
}

async function reconcileMarkerWithAuthoritativePointer(
  input: { tenantId: string; workspaceId: string },
  marker: CodevalancheWorkspaceRegistryMissingMarker,
  knownPointerRoot?: string,
) {
  const pointerRoot = knownPointerRoot ?? await readExternalWorkspaceRootPointerForRegistryInspection(
    getTenantWorkspaceDirectory(input.tenantId, input.workspaceId),
  )
  if (!pointerRoot || !rootsEqual(pointerRoot, marker.rootDir)) {
    throw new Error("Workspace registry missing marker does not match the authoritative external-root pointer.")
  }
}

function rootsEqual(left: string, right: string) {
  return normalizeWorkspaceRootForComparison(left) === normalizeWorkspaceRootForComparison(right)
}

/**
 * A READ, on the listing's hot path: every Studio render consults this marker
 * for every registry entry (35 of the owner's 48 on 2026-09-09). It used to go
 * through the WRITE containment helper, whose `lstatSync` + `realpathSync` per
 * path segment blocked the event loop for ~2.3 ms per marker and serialised the
 * whole `Promise.all` of the listing (81 ms for 35 markers, measured). Nothing
 * is written here, and the path is the tenant's own registry sidecar computed
 * from ids, not user input, so the read keeps the one property that matters
 * for a read -- never follow a link at the marker itself -- with a single
 * async `lstat`. The write side (`prepareMissingMarkerMutationPath`) is
 * unchanged.
 */
async function readMissingMarker(input: { tenantId: string; workspaceId: string }) {
  const markerPath = buildCodevalancheWorkspaceRegistryMissingMarkerPath(input)
  let stats: Awaited<ReturnType<typeof fs.lstat>>
  try {
    stats = await fs.lstat(/*turbopackIgnore: true*/ markerPath)
  } catch (error) {
    if ((error as NodeJS.ErrnoException)?.code === "ENOENT") return null
    throw error
  }
  if (stats.isSymbolicLink() || !stats.isFile()) {
    throw new Error("Workspace registry missing marker is not a regular file.")
  }
  let source: string
  try {
    source = await fs.readFile(/*turbopackIgnore: true*/ markerPath, "utf8")
  } catch (error) {
    if ((error as NodeJS.ErrnoException)?.code === "ENOENT") return null
    throw error
  }
  const parsed: unknown = JSON.parse(source)
  if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
    throw new Error("Workspace registry missing marker is invalid.")
  }
  const marker = parsed as Partial<CodevalancheWorkspaceRegistryMissingMarker>
  if (
    marker.schemaVersion !== 1 ||
    marker.workspaceId !== input.workspaceId ||
    // The marker lives in the tenant's own registry directory, which is what
    // scopes it; the recorded tenantId is informational. Markers written
    // before profiles were partitioned carry "local-dev" under acct-* tenants
    // (2026-09-09), and refusing them here turned every listing into 35
    // failure paths (lock + pointer read + quarantine read, per entry).
    typeof marker.tenantId !== "string" ||
    typeof marker.rootDir !== "string" ||
    !path.isAbsolute(marker.rootDir) ||
    typeof marker.firstSeenMissingAt !== "string" ||
    !Number.isFinite(Date.parse(marker.firstSeenMissingAt))
  ) {
    throw new Error("Workspace registry missing marker is invalid.")
  }
  return marker as CodevalancheWorkspaceRegistryMissingMarker
}

/**
 * TOTAL BY CONSTRUCTION, and it has to be: both callers ask this question
 * INSIDE a failure path -- the listing's per-entry catch and the restore
 * loop's catch, which has no enclosing try -- so a throw here does not report
 * a problem, it deletes a project from the list or rejects the user's folder
 * pick. Not being able to reach the marker means "not quarantined", full stop.
 *
 * The regression that made this rule explicit (2026-09-05): the containment
 * helper refuses a parent directory it cannot lstat, and that refusal is a
 * plain `Error` whose `.code` is undefined, so the ENOENT guard below missed
 * it. A registry entry with no `.creator` directory -- the legacy
 * nested-tenant layout, where the enumerated id and the directory computed for
 * it disagree -- threw, and a healthy project vanished from the project list.
 */
async function readUnreadableMarker(input: { tenantId: string; workspaceId: string }) {
  let source: string
  try {
    const markerPath = buildCodevalancheWorkspaceRegistryUnreadableMarkerPath(input)
    const containedMarkerPath = await prepareContainedWriteUnderRoot({
      containmentRoot: path.dirname(markerPath),
      filePath: markerPath,
      refusalLabel: "Workspace registry unreadable marker",
      createParentDirectory: false,
    })
    source = await fs.readFile(/*turbopackIgnore: true*/ containedMarkerPath, "utf8")
  } catch {
    // Absent, unreachable, or refused by containment: all three mean there is
    // no quarantine to honour, and none of them may escape into a caller whose
    // job is to keep listing workspaces.
    return null
  }
  let parsed: unknown
  try {
    parsed = JSON.parse(source)
  } catch {
    // A quarantine marker we cannot parse is not a quarantine. Reporting the
    // entry again is the safe direction: noise, not silence.
    return null
  }
  if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) return null
  const marker = parsed as Partial<CodevalancheWorkspaceRegistryUnreadableMarker>
  if (
    marker.schemaVersion !== 1 ||
    marker.workspaceId !== input.workspaceId ||
    marker.tenantId !== input.tenantId ||
    typeof marker.reason !== "string" ||
    typeof marker.firstSeenUnreadableAt !== "string" ||
    !Number.isFinite(Date.parse(marker.firstSeenUnreadableAt))
  ) {
    return null
  }
  return marker as CodevalancheWorkspaceRegistryUnreadableMarker
}

async function prepareUnreadableMarkerMutationPath(input: { tenantId: string; workspaceId: string }) {
  return prepareContainedCodevalancheMetadataWritePath({
    workspaceRoot: getTenantWorkspaceDirectory(input.tenantId, input.workspaceId),
    relativeSegments: [CODEVALANCHE_WORKSPACE_REGISTRY_UNREADABLE_MARKER],
    refusalLabel: "Workspace registry unreadable marker",
  })
}

async function unlinkUnreadableMarkerContained(input: { tenantId: string; workspaceId: string }) {
  const markerPath = await prepareUnreadableMarkerMutationPath(input)
  try {
    await fs.unlink(/*turbopackIgnore: true*/ markerPath)
  } catch (error) {
    if ((error as NodeJS.ErrnoException)?.code !== "ENOENT") throw error
  }
}

async function prepareMissingMarkerMutationPath(input: { tenantId: string; workspaceId: string }) {
  return prepareContainedCodevalancheMetadataWritePath({
    workspaceRoot: getTenantWorkspaceDirectory(input.tenantId, input.workspaceId),
    relativeSegments: [CODEVALANCHE_WORKSPACE_REGISTRY_MISSING_MARKER],
    refusalLabel: "Workspace registry missing marker",
  })
}

async function unlinkMissingMarkerContained(input: { tenantId: string; workspaceId: string }) {
  const markerPath = await prepareMissingMarkerMutationPath(input)
  try {
    await fs.unlink(/*turbopackIgnore: true*/ markerPath)
  } catch (error) {
    if ((error as NodeJS.ErrnoException)?.code !== "ENOENT") throw error
  }
}

async function pathIsAbsent(targetPath: string) {
  try {
    await fs.lstat(/*turbopackIgnore: true*/ targetPath)
    return false
  } catch (error) {
    if ((error as NodeJS.ErrnoException)?.code === "ENOENT") return true
    throw error
  }
}

function errorChainIncludesEnoent(error: unknown) {
  let current = error
  const seen = new Set<unknown>()
  while (current && typeof current === "object" && !seen.has(current)) {
    seen.add(current)
    if ((current as NodeJS.ErrnoException).code === "ENOENT") return true
    current = (current as { cause?: unknown }).cause
  }
  return false
}

async function listTenantWorkspaceIds(tenantId: string) {
  const workspaceIds = new Set<string>()
  const tenantRoot = getTenantStorageRoot(tenantId)
  await addWorkspaceIds(workspaceIds, tenantRoot)
  await addWorkspaceIds(workspaceIds, path.join(tenantRoot, tenantId))
  if (tenantId === CODEVALANCHE_LOCAL_TENANT_ID) await addWorkspaceIds(workspaceIds, getWorkspaceStorageRoot())
  return [...workspaceIds]
}

async function addWorkspaceIds(workspaceIds: Set<string>, root: string) {
  try {
    const entries = await fs.readdir(/*turbopackIgnore: true*/ root, { withFileTypes: true })
    for (const entry of entries) {
      if (entry.isDirectory() && entry.name.startsWith("cws_") && isCodevalancheWorkspaceResourceId(entry.name)) workspaceIds.add(entry.name)
    }
  } catch (error) {
    if ((error as NodeJS.ErrnoException)?.code !== "ENOENT") throw error
  }
}
