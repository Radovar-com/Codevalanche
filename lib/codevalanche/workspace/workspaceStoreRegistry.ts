import { readWorkspaceManifestForGetMemoized, assertCodevalancheWorkspacePublished, isWorkspaceManifestNotFoundError } from "./workspaceStoreRegistryFacts.ts"
import { assertCurrentCodevalancheBrowserWorkspaceRoot, isCurrentCodevalancheBrowserWorkspaceRootAllowed } from "./workspaceBrowserRootBoundary.ts"

/**
 * THE WORKSPACE REGISTRY (Lot 7A.3).
 *
 * Which workspaces a tenant has, and their identity on disk: listing,
 * reserved-role reconciliation, finding by start request or by root, restoring
 * a root that moved, creating, reading one manifest as a workspace, publishing,
 * renaming, re-pointing a project context and duplicating.
 *
 * Split out of workspaceStore.ts, which is now the compatible facade. The
 * manifest layer below is the only writer of a manifest file; nothing here
 * writes one directly.
 */

import { randomUUID } from "node:crypto"
import fs from "node:fs/promises"
import { isCodevalancheWorkspacePublished, type CodevalancheWorkspaceLifecycle } from "./workspaceSchemas.ts"
import { CodevalancheWorkspaceNameSchema, CodevalancheWorkspaceNameTakenError, buildCodevalancheWorkspaceNameLockKey } from "./workspaceNamePolicy.ts"
import { recordWorkspaceActivity } from "./workspaceActivity.ts"
import {
  runWithCodevalancheWorkspacePhysicalFactMemo,
} from "./workspaceRequestReadMemo.ts"
import { countCodevalancheStartupWork } from "../../observability/codevalancheStartupWork.ts"
import { writeFileAtomic } from "./workspaceAtomicWrite.ts"
import { buildWorkspaceFileChangeSummary } from "./workspaceFileChanges.ts"
import { commitWorkspaceGitSnapshot, inspectWorkspaceGitRepository, isOptionalCodevalancheGitInspectionFailure } from "./workspaceGit.ts"
import { withCodevalancheWorkspaceMutationLock } from "./workspaceMutationMutex.ts"
import { assertCodevalancheWorkspaceBootstrapWritablePath } from "./workspacePathPolicy.ts"
import { recordWorkspaceSnapshot } from "./workspaceSnapshots.ts"
import { collectWorkspaceFilesForDuplicate, resolveWorkspaceFilePath } from "./workspaceStoreFileTree.ts"
import {
  ensureCodevalancheWorkspaceInternalMetadataDirectory,
  registerCodevalancheWorkspaceInternalMetadataSidecar,
  unregisterCodevalancheWorkspaceInternalMetadataSidecar,
} from "./workspaceInternalMetadataPath.ts"
import {
  assertExistingCodevalancheWorkspaceDirectory,
  createCodevalancheWorkspaceRegistrySidecarRoot,
  codevalancheWorkspaceRootIdentitiesEqual,
  normalizeCodevalancheWorkspaceExternalRootDir,
  normalizeWorkspaceRootForComparison,
  rebindMovedExternalWorkspaceRoot,
  writeExternalWorkspaceRootPointer,
} from "./workspaceExternalMetadataSidecar.ts"
import {
  captureCodevalancheWorkspaceRootIdentity,
  captureAvailableCodevalancheWorkspaceRootIdentity,
  unregisterCodevalancheWorkspaceRootIdentity,
  type CodevalancheWorkspaceRootIdentity,
} from "./workspaceRootIdentity.ts"
import { getWorkspaceTemplateFiles } from "./workspaceTemplates.ts"
import {
  CodevalancheWorkspaceAuthError,
  assertCodevalancheWorkspaceTenantAccess,
  getActiveCodevalancheWorkspaceTenantContext,
  getCurrentCodevalancheWorkspaceTenantContext,
  runWithCodevalancheWorkspaceTenantContext,
  type CodevalancheWorkspaceTenantContext,
} from "./workspaceTenantContext.ts"
import { getActiveSessionContext, projectSessionToTenantContext } from "../session/SessionContext.ts"
import { notFoundAuthzError } from "../session/sessionErrors.ts"
import type { SessionContext } from "../session/sessionTypes.ts"
import type {
  CodevalancheWorkspaceManifest,
  CodevalancheWorkspacePrimarySource,
  CodevalancheWorkspaceSummary,
  CodevalancheWorkspaceTemplateId,
} from "./workspaceTypes.ts"
import { CODEVALANCHE_WORKSPACE_START_SPEC_PATH, type CodevalancheWorkspaceStartSpecDocument } from "./schemas/start-spec.ts"
import {
  normalizeWorkspaceBrief,
  normalizeWorkspaceProjectContextId,
  shouldScaffoldCodevalancheWorkspaceTemplate,
  slugifyWorkspaceName,
  tryInitializeWorkspaceGit,
} from "./workspaceStoreHelpers.ts"
import { toWorkspaceSummary } from "./workspaceSummary.ts"
import {
  CODEVALANCHE_RESERVED_TASKS_WORKSPACE_NAME,
  matchesCodevalancheLegacyTasksHomeSignature,
  resolveCanonicalCodevalancheReservedWorkspace,
  type CodevalancheWorkspaceReservedRole,
} from "./workspaceReservedRole.ts"
import { ensureWorkspaceStorageRoot, getTenantWorkspaceDirectory } from "./workspaceStoragePaths.ts"
import { isCodevalancheWorkspaceResourceId } from "./workspacePathPolicyShared.ts"
import { buildCodevalancheWorkspaceRegistryRemovalMarkerPath, isCodevalancheWorkspaceRemovedFromRegistry } from "./workspaceRegistryRemoval.ts"
import {
  clearMissingWorkspaceMarkerAfterRootRebindLockHeld,
  clearMissingWorkspaceMarkerForRestoredRoot,
  clearUnreadableWorkspaceRegistryQuarantine,
  inspectMissingWorkspaceBeforeRegistryListing,
  inspectUnreadableWorkspaceRegistryEntryBeforeListing,
  markMissingWorkspaceFromRegistryListing,
  quarantineUnreadableWorkspaceRegistryEntry,
  withCodevalancheWorkspaceRegistryMutationLock,
} from "./workspaceRegistryMaintenance.ts"
import {
  codevalancheWorkspaceStoreLogger,
  migrateWorkspaceManifestIfNeeded,
  readWorkspaceDirectoryEntriesForTenant,
  readWorkspaceManifest,
  readWorkspaceManifestAuthorizationCandidate,
  writeWorkspaceManifest,
} from "./workspaceStoreManifest.ts"
import type { CodevalancheWorkspaceManifestDurabilityMode } from "./workspaceStoreManifest.ts"

/**
 * ONE LISTING SHARES THE PHYSICAL FACTS IT RE-ASKS, AND NOTHING ELSE.
 *
 * Measured on a seeded 93-entry registry of the owner's shape
 * (`runWithCodevalancheWorkspaceReadMemo` open, cold process): a listing takes
 * 8 root-identity captures per registry-internal entry and 11 per adopted one —
 * all of them `lstatSync` + `realpathSync.native`, all of them on the loop the
 * whole sidecar shares. They are the same question about the same directory,
 * asked once per path resolution inside one entry's read.
 *
 * The scope is the PHYSICAL-FACT scope, not the read memo: a listing also
 * quarantines unreadable entries and reconciles a reserved role, and a writer
 * must never be handed a manifest another leg of the same call read. See
 * `runWithCodevalancheWorkspacePhysicalFactMemo` — it carries no async map at
 * all, so there is no memoised read for a write to observe. A caller that is
 * already inside a full read memo (`app/studio/page.tsx`,
 * `agent/running/route.ts`) keeps its own scope.
 */
export async function listCodevalancheWorkspaces(input: {
  tenantContext?: CodevalancheWorkspaceTenantContext
} = {}): Promise<CodevalancheWorkspaceSummary[]> {
  countCodevalancheStartupWork("workspaceRegistryListing")
  return runWithCodevalancheWorkspacePhysicalFactMemo(() => listCodevalancheWorkspacesInScope(input))
}

async function listCodevalancheWorkspacesInScope(input: {
  tenantContext?: CodevalancheWorkspaceTenantContext
} = {}): Promise<CodevalancheWorkspaceSummary[]> {
  await ensureWorkspaceStorageRoot()
  const tenantContext = input.tenantContext || getCurrentCodevalancheWorkspaceTenantContext()
  const workspaceIds = await readWorkspaceDirectoryEntriesForTenant(tenantContext.tenantId)
  const workspaces = await Promise.all(workspaceIds
    .map(async (workspaceId) => {
      let quarantined = false
      try {
        const removedFromRegistry = await isCodevalancheWorkspaceRemovedFromRegistry({
          tenantId: tenantContext.tenantId,
          workspaceId,
        })
        if (removedFromRegistry) return null
        const missingInspection = await inspectMissingWorkspaceBeforeRegistryListing({
          tenantId: tenantContext.tenantId,
          workspaceId,
        })
        if (missingInspection === "skip-silently") return null
        quarantined = await inspectUnreadableWorkspaceRegistryEntryBeforeListing({
          tenantId: tenantContext.tenantId,
          workspaceId,
        }) === "quarantined"
        const manifest = await readWorkspaceManifest(workspaceId, { tenantContext })
        // It reads again: the quarantine ends here, so the next failure is
        // reported instead of being absorbed by a stale marker.
        if (quarantined) {
          await clearUnreadableWorkspaceRegistryQuarantine({ tenantId: tenantContext.tenantId, workspaceId })
        }
        return manifest
      } catch (error) {
        const missingOutcome = await markMissingWorkspaceFromRegistryListing({
          error,
          tenantId: tenantContext.tenantId,
          workspaceId,
        })
        if (missingOutcome === "already-marked") return null
        if (missingOutcome === "marked") {
          codevalancheWorkspaceStoreLogger.warn(
            { error, tenantId: tenantContext.tenantId, workspaceId },
            "Workspace project folder is missing; recorded it for registry maintenance.",
          )
          return null
        }
        // An entry that cannot be read is a standing condition, not an event.
        // It used to buy a warning on EVERY listing: 97,945 of them in 38.9 h
        // on the reference profile, from 21 entries. Report it once, keep
        // reading it, report it again if it recovers and breaks a second time.
        if (quarantined) return null
        const quarantineOutcome = await quarantineUnreadableWorkspaceRegistryEntry({
          error,
          tenantId: tenantContext.tenantId,
          workspaceId,
        })
        if (quarantineOutcome === "already-quarantined") return null
        codevalancheWorkspaceStoreLogger.warn(
          { error, quarantined: quarantineOutcome === "quarantined", tenantId: tenantContext.tenantId, workspaceId },
          quarantineOutcome === "quarantined"
            ? "Quarantined an unreadable workspace registry entry; it is skipped until it can be read again."
            : "Skipped unreadable workspace registry entry while listing.",
        )
        return null
      }
    }))

  const published = workspaces
    .filter((workspace): workspace is CodevalancheWorkspaceManifest => workspace !== null)
    // A start that has not published yet is not a project. Listing is the
    // surface every Studio route resolves against, so hiding it here is what
    // makes an incomplete start unreachable rather than merely unfinished.
    .filter((workspace) => isCodevalancheWorkspacePublished(workspace))
    // Carry the existing browser request restriction to every registry
    // consumer, including legacy views, before they load workspace contents.
    .filter((workspace) => isCurrentCodevalancheBrowserWorkspaceRootAllowed(workspace.rootDir, {
      workspaceId: workspace.id,
      tenantId: tenantContext.tenantId,
    }))

  return (await reconcileReservedWorkspacesOnListing(published))
    .map((workspace) => toWorkspaceSummary(workspace, tenantContext))
    .sort((left, right) => right.updatedAt.localeCompare(left.updatedAt))
}

export async function listCodevalancheWorkspaceAuthorizationCandidates(input: {
  tenantContext?: CodevalancheWorkspaceTenantContext
} = {}): Promise<Array<{ id: string; rootDir: string }>> {
  countCodevalancheStartupWork("workspaceRegistryCensus")
  return runWithCodevalancheWorkspacePhysicalFactMemo(() =>
    listCodevalancheWorkspaceAuthorizationCandidatesInScope(input))
}

async function listCodevalancheWorkspaceAuthorizationCandidatesInScope(input: {
  tenantContext?: CodevalancheWorkspaceTenantContext
} = {}): Promise<Array<{ id: string; rootDir: string }>> {
  const tenantContext = input.tenantContext || getCurrentCodevalancheWorkspaceTenantContext()
  const workspaceIds = await readWorkspaceDirectoryEntriesForTenant(tenantContext.tenantId)
  const candidates = await Promise.all(workspaceIds.map(async workspaceId => {
    try {
      if (await isCodevalancheWorkspaceRemovedFromRegistry({
        tenantId: tenantContext.tenantId,
        workspaceId,
      })) return null
      const workspace = await readWorkspaceManifestAuthorizationCandidate(workspaceId, {
        tenantContext,
      })
      if (!isCodevalancheWorkspacePublished(workspace)) return null
      return { id: workspace.id, rootDir: workspace.rootDir }
    } catch {
      // A census miss may only deny a match. It never repairs, quarantines or
      // turns an unreadable entry into authority.
      return null
    }
  }))
  return candidates.filter((candidate): candidate is { id: string; rootDir: string } => candidate !== null)
}

async function reconcileReservedWorkspacesOnListing(
  workspaces: readonly CodevalancheWorkspaceManifest[],
): Promise<CodevalancheWorkspaceManifest[]> {
  const reconciled: CodevalancheWorkspaceManifest[] = []
  for (const workspace of workspaces) {
    if (workspace.reservedRole || !matchesCodevalancheLegacyTasksHomeSignature(workspace)) {
      reconciled.push(workspace)
      continue
    }
    const migrated: CodevalancheWorkspaceManifest = { ...workspace, reservedRole: "tasks_home" }
    try {
      await writeWorkspaceManifest(migrated)
    } catch (error) {
      codevalancheWorkspaceStoreLogger.warn(
        { error, workspaceId: workspace.id },
        "Could not persist the reserved role of a legacy Tasks workspace; classification still applied.",
      )
    }
    reconciled.push(migrated)
  }
  return reconciled
}

export async function ensureCodevalancheReservedWorkspace(input: {
  reservedRole: "tasks_home"
  brief?: string
  tenantContext?: CodevalancheWorkspaceTenantContext
}): Promise<CodevalancheWorkspaceSummary> {
  const tenantContext = input.tenantContext || getCurrentCodevalancheWorkspaceTenantContext()
  return withCodevalancheWorkspaceMutationLock(
    `codevalanche-reserved:${tenantContext.tenantId}:${input.reservedRole}`,
    async () => {
      const listed = await listCodevalancheWorkspaces({ tenantContext })
      const existing = resolveCanonicalCodevalancheReservedWorkspace(
        listed.filter((workspace) => workspace.reservedRole === input.reservedRole),
      )
      if (existing) return existing
      return toWorkspaceSummary(await createCodevalancheWorkspace({
        name: CODEVALANCHE_RESERVED_TASKS_WORKSPACE_NAME,
        templateId: "general_code_project",
        fidelityMode: "close",
        primarySource: "src_prompt",
        brief: input.brief || "Standalone tasks that live outside any project.",
        reservedRole: input.reservedRole,
        tenantContext,
      }))
    },
  )
}

export async function findCodevalancheWorkspaceByStartRequestId(input: {
  startRequestId: string
  tenantContext?: CodevalancheWorkspaceTenantContext
}): Promise<CodevalancheWorkspaceManifest | null> {
  const startRequestId = input.startRequestId.trim()
  if (!startRequestId) return null

  await ensureWorkspaceStorageRoot()
  const tenantContext = input.tenantContext || getCurrentCodevalancheWorkspaceTenantContext()
  const workspaceIds = await readWorkspaceDirectoryEntriesForTenant(tenantContext.tenantId)
  for (const workspaceId of workspaceIds) {
    try {
      if (await isCodevalancheWorkspaceRemovedFromRegistry({
        tenantId: tenantContext.tenantId,
        workspaceId,
      })) continue
      const manifest = await readWorkspaceManifest(workspaceId, { tenantContext })
      if (manifest.startRequestId === startRequestId) {
        return manifest
      }
    } catch (error) {
      codevalancheWorkspaceStoreLogger.warn(
        { error, tenantId: tenantContext.tenantId, workspaceId },
        "Skipped unreadable workspace registry entry while resolving a start request.",
      )
      // An unreadable manifest cannot be the match; listing already tolerates it.
    }
  }
  return null
}

export async function findCodevalancheWorkspaceByRootDir(input: {
  rootDir: string
  tenantContext?: CodevalancheWorkspaceTenantContext
}): Promise<CodevalancheWorkspaceManifest | null> {
  await ensureWorkspaceStorageRoot()
  const requestedRoot = normalizeCodevalancheWorkspaceExternalRootDir(input.rootDir)
  if (!requestedRoot) return null

  const tenantContext = input.tenantContext || getCurrentCodevalancheWorkspaceTenantContext()
  const requestedKey = normalizeWorkspaceRootForComparison(requestedRoot)
  const requestedIdentity = captureAvailableCodevalancheWorkspaceRootIdentity(requestedRoot)
  const workspaceIds = await readWorkspaceDirectoryEntriesForTenant(tenantContext.tenantId)
  for (const workspaceId of workspaceIds) {
    try {
      if (await isCodevalancheWorkspaceRemovedFromRegistry({
        tenantId: tenantContext.tenantId,
        workspaceId,
      })) continue
      const manifest = await readWorkspaceManifest(workspaceId, { tenantContext })
      if (
        isCodevalancheWorkspacePublished(manifest) &&
        (normalizeWorkspaceRootForComparison(manifest.rootDir) === requestedKey ||
          (requestedIdentity && codevalancheWorkspaceRootIdentitiesEqual(captureCodevalancheWorkspaceRootIdentity(manifest.rootDir), requestedIdentity)))
      ) {
        return manifest
      }
    } catch (error) {
      codevalancheWorkspaceStoreLogger.warn(
        { error, tenantId: tenantContext.tenantId, workspaceId },
        "Skipped unreadable workspace registry entry while resolving a project folder.",
      )
      // Match listCodevalancheWorkspaces: an unreadable registry entry cannot be a
      // trustworthy root match and must not block the rest of the tenant list.
    }
  }
  return null
}

export async function restoreCodevalancheWorkspaceByRootDir(input: {
  rootDir: string
  tenantContext?: CodevalancheWorkspaceTenantContext
}): Promise<CodevalancheWorkspaceManifest | null> {
  await ensureWorkspaceStorageRoot()
  const requestedRoot = normalizeCodevalancheWorkspaceExternalRootDir(input.rootDir)
  if (!requestedRoot) return null

  const tenantContext = input.tenantContext || getCurrentCodevalancheWorkspaceTenantContext()
  const activeTenantContext = getActiveCodevalancheWorkspaceTenantContext()
  if (activeTenantContext?.tenantId !== tenantContext.tenantId) {
    return runWithCodevalancheWorkspaceTenantContext(tenantContext, () =>
      restoreCodevalancheWorkspaceByRootDir({ ...input, tenantContext }))
  }

  const requestedKey = normalizeWorkspaceRootForComparison(requestedRoot)
  const requestedIdentity = captureAvailableCodevalancheWorkspaceRootIdentity(requestedRoot)
  const workspaceIds = await readWorkspaceDirectoryEntriesForTenant(tenantContext.tenantId)
  for (const workspaceId of workspaceIds) {
    let manifest: CodevalancheWorkspaceManifest
    try {
      manifest = await readWorkspaceManifest(workspaceId, { tenantContext })
    } catch (error) {
      const internalWorkspaceDir = getTenantWorkspaceDirectory(tenantContext.tenantId, workspaceId)
      const rebound = await withCodevalancheWorkspaceRegistryMutationLock(
        tenantContext.tenantId,
        workspaceId,
        async () => {
          const candidate = await rebindMovedExternalWorkspaceRoot({
            internalWorkspaceDir,
            selectedExternalWorkspaceDir: requestedRoot,
            expectedWorkspaceId: workspaceId,
          })
          if (!candidate) return null
          unregisterCodevalancheWorkspaceInternalMetadataSidecar({
            workspaceRoot: candidate.previousExternalRoot,
            sidecarRoot: internalWorkspaceDir,
            tenantId: tenantContext.tenantId,
          })
          registerCodevalancheWorkspaceInternalMetadataSidecar({
            workspaceRoot: requestedRoot,
            sidecarRoot: internalWorkspaceDir,
            tenantId: tenantContext.tenantId,
          })
          await writeWorkspaceManifest(candidate.manifest)
          await clearMissingWorkspaceMarkerAfterRootRebindLockHeld({
            tenantId: tenantContext.tenantId,
            workspaceId,
            expectedRootDir: requestedRoot,
          })
          return candidate
        },
      )
      if (!rebound) {
        // The same standing condition the listing path quarantines, met on the
        // other door. Measured in the owner's logs/sidecar.log on 2026-09-05:
        // 38 of these next to 1,333 from listing. It is per user action rather
        // than per poll, but it is still one warning per broken entry per
        // attempt -- 21 husks means 21 lines for one folder pick -- and the
        // condition is identical, so it is reported once and then skipped.
        if (await inspectUnreadableWorkspaceRegistryEntryBeforeListing({
          tenantId: tenantContext.tenantId,
          workspaceId,
        }) === "quarantined") continue
        const quarantineOutcome = await quarantineUnreadableWorkspaceRegistryEntry({
          error,
          tenantId: tenantContext.tenantId,
          workspaceId,
        })
        if (quarantineOutcome === "already-quarantined") continue
        codevalancheWorkspaceStoreLogger.warn(
          { error, quarantined: quarantineOutcome === "quarantined", tenantId: tenantContext.tenantId, workspaceId },
          quarantineOutcome === "quarantined"
            ? "Quarantined an unreadable workspace registry entry; it is skipped until it can be read again."
            : "Skipped unreadable workspace registry entry while restoring a project folder.",
        )
        continue
      }

      manifest = rebound.manifest
    }
    if (
      !isCodevalancheWorkspacePublished(manifest) ||
      (normalizeWorkspaceRootForComparison(manifest.rootDir) !== requestedKey &&
        !(requestedIdentity && codevalancheWorkspaceRootIdentitiesEqual(captureCodevalancheWorkspaceRootIdentity(manifest.rootDir), requestedIdentity)))
    ) {
      continue
    }

    await clearMissingWorkspaceMarkerForRestoredRoot({
      tenantId: tenantContext.tenantId,
      workspaceId,
      expectedRootDir: requestedRoot,
    })

    // Once the physical root matched, restoration failures must escape. If a
    // marker cannot be removed, returning null would let the caller create a
    // second sidecar for the same tenant/root pair.
    const markerPath = buildCodevalancheWorkspaceRegistryRemovalMarkerPath({
      tenantId: tenantContext.tenantId,
      workspaceId,
    })
    try {
      await fs.unlink(/*turbopackIgnore: true*/ markerPath)
    } catch (error) {
      if ((error as NodeJS.ErrnoException)?.code !== "ENOENT") throw error
    }
    return manifest
  }
  return null
}

export async function createCodevalancheWorkspace(input: {
  name: string
  templateId: CodevalancheWorkspaceTemplateId
  fidelityMode?: CodevalancheWorkspaceManifest["fidelityMode"]
  brief?: string
  projectContextId?: string | null
  tenantContext?: CodevalancheWorkspaceTenantContext
  primarySource?: CodevalancheWorkspacePrimarySource
  selectedDemoReference?: string
  imageReference?: string
  figmaReference?: string
  specDocument?: CodevalancheWorkspaceStartSpecDocument
  startRequestId?: string
  lifecycle?: CodevalancheWorkspaceLifecycle
  rootDir?: string
  /**
   * Marks this as a workspace Codevalanche created for itself. Written once,
   * at creation, and never derived afterwards — see workspaceReservedRole.ts.
   */
  reservedRole?: CodevalancheWorkspaceReservedRole
}): Promise<CodevalancheWorkspaceManifest> {
  await ensureWorkspaceStorageRoot()

  const tenantContext = input.tenantContext || getCurrentCodevalancheWorkspaceTenantContext()
  const activeTenantContext = getActiveCodevalancheWorkspaceTenantContext()
  if (activeTenantContext?.tenantId !== tenantContext.tenantId) {
    return runWithCodevalancheWorkspaceTenantContext(tenantContext, () =>
      createCodevalancheWorkspace({ ...input, tenantContext }))
  }
  const name = CodevalancheWorkspaceNameSchema.parse(input.name)
  const id = `cws_${randomUUID()}`, slug = slugifyWorkspaceName(name)
  const brief = normalizeWorkspaceBrief(input.brief)
  const projectContextId = normalizeWorkspaceProjectContextId(input.projectContextId)
  const internalWorkspaceDir = getTenantWorkspaceDirectory(tenantContext.tenantId, id)
  const requestedWorkspaceDir = normalizeCodevalancheWorkspaceExternalRootDir(input.rootDir)
  const workspaceDir = requestedWorkspaceDir || internalWorkspaceDir
  const now = new Date().toISOString()

  let adoptionSidecarOwned = false
  let adoptionSidecarIdentity: CodevalancheWorkspaceRootIdentity | null = null
  let adoptionBindingRegistered = false
  try {
  if (requestedWorkspaceDir) {
    await assertExistingCodevalancheWorkspaceDirectory(workspaceDir)
    const sidecarCreation = await createCodevalancheWorkspaceRegistrySidecarRoot(internalWorkspaceDir)
    adoptionSidecarIdentity = sidecarCreation.identity
    // fs.mkdir inside the helper is the exclusive ownership boundary. EEXIST
    // returns by throwing, so only a successful helper return proves this
    // attempt may recursively remove the UUID directory during later rollback.
    adoptionSidecarOwned = true
    await ensureCodevalancheWorkspaceInternalMetadataDirectory(internalWorkspaceDir)
    registerCodevalancheWorkspaceInternalMetadataSidecar({
      workspaceRoot: workspaceDir,
      sidecarRoot: internalWorkspaceDir,
      tenantId: tenantContext.tenantId,
    })
    adoptionBindingRegistered = true
    await writeExternalWorkspaceRootPointer({
      internalWorkspaceDir,
      externalWorkspaceDir: workspaceDir,
    })
  } else {
    await fs.mkdir(/*turbopackIgnore: true*/ workspaceDir, { recursive: true })
    await ensureCodevalancheWorkspaceInternalMetadataDirectory(workspaceDir)
  }
  const shouldScaffoldTemplate = requestedWorkspaceDir ? false : await shouldScaffoldCodevalancheWorkspaceTemplate(workspaceDir)

  const templateFiles = shouldScaffoldTemplate
    ? getWorkspaceTemplateFiles({
      name,
      templateId: input.templateId,
      fidelityMode: input.fidelityMode || "close",
      brief: brief || null,
      specDocument: input.specDocument || null,
    })
    : []
  // The manifest may only claim specification evidence the workspace actually
  // contains: adopting an existing local folder skips scaffolding entirely.
  const writtenSpecDocument = templateFiles.some(
    (file) => file.path === CODEVALANCHE_WORKSPACE_START_SPEC_PATH,
  )
    ? input.specDocument ?? null
    : null

  for (const file of templateFiles) {
    const relativePath = assertCodevalancheWorkspaceBootstrapWritablePath(file.path)
    const filePath = resolveWorkspaceFilePath(workspaceDir, relativePath)
    await writeFileAtomic(filePath, file.content)
  }

  let gitState: Awaited<ReturnType<typeof inspectWorkspaceGitRepository>> | null = null
  if (requestedWorkspaceDir) {
    try { gitState = await inspectWorkspaceGitRepository(workspaceDir) }
    catch (error) { if (!isOptionalCodevalancheGitInspectionFailure(error)) throw error }
  }
  const gitInitialized = requestedWorkspaceDir ? gitState?.initialized === true : await tryInitializeWorkspaceGit(workspaceDir)
  const manifest: CodevalancheWorkspaceManifest = {
    id,
    tenantId: tenantContext.tenantId,
    ownerId: tenantContext.userId,
    name,
    slug,
    templateId: input.templateId,
    fidelityMode: input.fidelityMode || "close",
    brief: brief || null,
    intakeCreatedAt: now,
    createdAt: now,
    updatedAt: now,
    rootDir: workspaceDir,
    gitInitialized,
    gitManagement: requestedWorkspaceDir ? "external_read_only" : "codevalanche",
    latestCommitSha: requestedWorkspaceDir ? gitState?.headSha ?? null : null,
    projectContextId,
    primarySource: input.primarySource || "src_prompt",
    selectedDemoReference: input.selectedDemoReference || null,
    imageReference: input.imageReference || null,
    figmaReference: input.figmaReference || null,
    specReference: writtenSpecDocument?.fileName || null,
    startRequestId: input.startRequestId || null,
    lifecycle: input.lifecycle || "ready",
    reservedRole: input.reservedRole ?? null,
  }

  await writeWorkspaceManifest(manifest)
  const initialFileChanges = templateFiles.map((file) =>
    buildWorkspaceFileChangeSummary({
      path: file.path,
      previousContent: null,
      nextContent: file.content,
    }),
  )

  await recordWorkspaceActivity({
    workspaceId: manifest.id,
    workspaceRoot: manifest.rootDir,
    source: "workspace_create",
    actor: "system",
    summary: shouldScaffoldTemplate
      ? `Scaffolded ${manifest.templateId} workspace.`
      : "Adopted existing local workspace.",
    fileChanges: initialFileChanges,
    createdAt: now,
  })
  if (!requestedWorkspaceDir || templateFiles.length > 0) {
    await recordWorkspaceSnapshot({
      workspaceId: manifest.id,
      workspaceRoot: manifest.rootDir,
      source: "workspace_create",
      actor: "system",
      summary: shouldScaffoldTemplate
        ? `Scaffolded ${manifest.templateId} workspace.`
        : "Adopted existing local workspace.",
      files: templateFiles.map((file, index) => ({
        ...initialFileChanges[index]!,
        content: file.content,
      })),
      createdAt: now,
    })
  }
  if (manifest.gitInitialized && manifest.gitManagement === "codevalanche") {
    const latestCommitSha = await commitWorkspaceGitSnapshot({
      workspaceRoot: manifest.rootDir,
      message: `Scaffold ${manifest.templateId} workspace`,
      gitManagement: manifest.gitManagement,
    })

    if (latestCommitSha) {
      const committedManifest: CodevalancheWorkspaceManifest = {
        ...manifest,
        latestCommitSha,
      }
      await writeWorkspaceManifest(committedManifest)
      return committedManifest
    }
  }

  return manifest
  } catch (error) {
    if (requestedWorkspaceDir && adoptionSidecarOwned) {
      if (adoptionBindingRegistered) {
        unregisterCodevalancheWorkspaceInternalMetadataSidecar({
          workspaceRoot: requestedWorkspaceDir,
          sidecarRoot: internalWorkspaceDir,
          tenantId: tenantContext.tenantId,
        })
      }
      let currentSidecarIdentity: CodevalancheWorkspaceRootIdentity | null = null
      try {
        currentSidecarIdentity = captureCodevalancheWorkspaceRootIdentity(internalWorkspaceDir)
      } catch {
        // A missing or replaced path is no longer the directory this attempt
        // created. Uncertainty is a deny for recursive deletion.
      }
      const stillOwnsSidecar = adoptionSidecarIdentity !== null &&
        currentSidecarIdentity !== null &&
        codevalancheWorkspaceRootIdentitiesEqual(currentSidecarIdentity, adoptionSidecarIdentity)
      if (!stillOwnsSidecar) {
        if (adoptionSidecarIdentity) {
          unregisterCodevalancheWorkspaceRootIdentity({
            workspaceRoot: internalWorkspaceDir,
            expectedIdentity: adoptionSidecarIdentity,
          })
        }
        throw new AggregateError(
          [
            error,
            new Error(
              "Codevalanche registry sidecar identity changed during adoption; refusing to remove an unowned directory.",
            ),
          ],
          "Codevalanche refused to remove an unowned project registry sidecar during rollback.",
        )
      }
      unregisterCodevalancheWorkspaceRootIdentity({
        workspaceRoot: internalWorkspaceDir,
        expectedIdentity: adoptionSidecarIdentity,
      })
      try {
        await fs.rm(/*turbopackIgnore: true*/ internalWorkspaceDir, { recursive: true, force: true })
      } catch (rollbackError) {
        throw new AggregateError(
          [error, rollbackError],
          "Codevalanche could not finish or fully roll back the new project registry sidecar.",
        )
      }
    }
    throw error
  }
}

export async function getCodevalancheWorkspace(
  workspaceId: string,
  input: {
    tenantContext?: CodevalancheWorkspaceTenantContext
    session?: SessionContext
    /**
     * Only project start sets this, and only while it is still assembling the
     * workspace's required initial artifacts. Every other reader is refused an
     * unpublished workspace, which is what "not usable" means here.
     */
    allowUnpublished?: boolean
    /**
     * `"defer"` for a cross-workspace read that opens nothing. Every check this
     * function performs is unchanged by it; only the durability inspection the
     * manifest read would have run is left to the next caller that actually
     * opens the workspace. See
     * `CodevalancheWorkspaceManifestDurabilityMode` for why that cannot move a
     * decision taken here.
     */
    durability?: CodevalancheWorkspaceManifestDurabilityMode
  } = {},
): Promise<CodevalancheWorkspaceManifest> {
  // Resolve the effective session for this read:
  //   1. explicit `input.session` always wins
  //   2. explicit `input.tenantContext` keeps the legacy contract intact
  //      (used by background callers and tests that intentionally inject a
  //      hand-crafted tenant context)
  //   3. implicit SessionContext from AsyncLocalStorage — populated by
  //      `withSession` — gives migrated routes session-managed semantics on
  //      every store re-entry, even from helpers that do not know about
  //      sessions (the macro-wave blocker fix)
  //   4. fall back to the legacy tenant context AsyncLocalStorage
  const effectiveSession =
    input.session ?? (input.tenantContext ? null : getActiveSessionContext())
  if (!isCodevalancheWorkspaceResourceId(workspaceId)) {
    if (effectiveSession) throw notFoundAuthzError("Workspace not found.")
    throw new CodevalancheWorkspaceAuthError("Workspace not found.", 404)
  }

  // Session-managed path: callers that already passed through `withSession`
  // have an AuthorizationService decision and a SessionContext. The store
  // therefore only enforces tenant scope (path-scoped read + manifest tenant
  // check), and does not re-run the legacy role assertion (which lacks the
  // project_role vocabulary that the AuthorizationService relies on).
  if (effectiveSession) {
    const tenantContext = projectSessionToTenantContext(effectiveSession)
    let workspace: CodevalancheWorkspaceManifest
    try {
      workspace = await readWorkspaceManifestForGetMemoized(workspaceId, tenantContext, input.durability)
    } catch (error) {
      if (isWorkspaceManifestNotFoundError(error)) {
        throw notFoundAuthzError("Workspace not found.")
      }
      throw error
    }
    if (workspace.tenantId !== effectiveSession.claims.tenantId) {
      throw notFoundAuthzError("Workspace not found.")
    }
    assertCodevalancheWorkspacePublished(workspace, input.allowUnpublished)
    // Tenant-resource consumers (including stored attachments) re-enter here
    // without a workspace route gate. Bind the browser restriction to the
    // authorized manifest before they can open any workspace content.
    assertCurrentCodevalancheBrowserWorkspaceRoot(workspace.rootDir, {
      workspaceId: workspace.id,
      tenantId: workspace.tenantId,
    })
    return workspace
  }

  const tenantContext = input.tenantContext || getCurrentCodevalancheWorkspaceTenantContext()
  let workspace: CodevalancheWorkspaceManifest
  try {
    workspace = await readWorkspaceManifestForGetMemoized(workspaceId, tenantContext, input.durability)
  } catch (error) {
    if (isWorkspaceManifestNotFoundError(error)) {
      throw new CodevalancheWorkspaceAuthError("Workspace not found.", 404)
    }
    throw error
  }
  assertCodevalancheWorkspaceTenantAccess({
    workspace,
    tenantContext,
  })
  assertCodevalancheWorkspacePublished(workspace, input.allowUnpublished)
  assertCurrentCodevalancheBrowserWorkspaceRoot(workspace.rootDir, {
    workspaceId: workspace.id,
    tenantId: workspace.tenantId,
  })
  return workspace
}

export async function publishCodevalancheWorkspace(input: {
  workspaceId: string
  tenantContext?: CodevalancheWorkspaceTenantContext
}): Promise<CodevalancheWorkspaceManifest> {
  const tenantContext = input.tenantContext || getCurrentCodevalancheWorkspaceTenantContext()
  const workspace = await getCodevalancheWorkspace(input.workspaceId, {
    tenantContext,
    allowUnpublished: true,
  })
  if (isCodevalancheWorkspacePublished(workspace)) {
    return workspace
  }

  const published: CodevalancheWorkspaceManifest = {
    ...workspace,
    lifecycle: "ready",
    updatedAt: new Date().toISOString(),
  }
  await writeWorkspaceManifest(published)
  return published
}

export async function setCodevalancheWorkspaceProjectContextId(input: {
  workspaceId: string
  projectContextId: string | null
  tenantContext?: CodevalancheWorkspaceTenantContext
  session?: SessionContext
}): Promise<CodevalancheWorkspaceManifest> {
  let workspace: CodevalancheWorkspaceManifest
  if (input.session) {
    workspace = await getCodevalancheWorkspace(input.workspaceId, { session: input.session })
  } else {
    const tenantContext = input.tenantContext || getCurrentCodevalancheWorkspaceTenantContext()
    workspace = (await migrateWorkspaceManifestIfNeeded(input.workspaceId, { tenantContext })).manifest
    assertCodevalancheWorkspaceTenantAccess({ workspace, tenantContext })
  }

  const normalized = normalizeWorkspaceProjectContextId(input.projectContextId)
  if (workspace.projectContextId === normalized) {
    return workspace
  }

  const updated: CodevalancheWorkspaceManifest = {
    ...workspace,
    projectContextId: normalized,
    updatedAt: new Date().toISOString(),
  }
  await writeWorkspaceManifest(updated)
  return updated
}

export async function renameCodevalancheWorkspace(input: {
  workspaceId: string
  name: string
  tenantContext?: CodevalancheWorkspaceTenantContext
  session?: SessionContext
}): Promise<CodevalancheWorkspaceManifest> {
  const name = CodevalancheWorkspaceNameSchema.parse(input.name)

  const workspace = await getCodevalancheWorkspace(input.workspaceId, {
    tenantContext: input.tenantContext,
    session: input.session,
  })
  if (workspace.name === name) {
    return workspace
  }

  // A legacy profile may already contain same-named projects. Preserve those
  // identities, but do not introduce another ambiguous name through Rename.
  const tenantContext = input.tenantContext || (input.session
    ? projectSessionToTenantContext(input.session)
    : getCurrentCodevalancheWorkspaceTenantContext())
  return withCodevalancheWorkspaceMutationLock(buildCodevalancheWorkspaceNameLockKey(tenantContext.tenantId), async () => {
    const existing = await listCodevalancheWorkspaces({ tenantContext })
    if (existing.some((candidate) => candidate.id !== workspace.id && candidate.name.toLocaleLowerCase() === name.toLocaleLowerCase())) {
      throw new CodevalancheWorkspaceNameTakenError(name)
    }
    const updated: CodevalancheWorkspaceManifest = {
      ...workspace,
      name,
      slug: slugifyWorkspaceName(name),
      updatedAt: new Date().toISOString(),
    }
    await writeWorkspaceManifest(updated)
    return updated
  })
}

export async function duplicateCodevalancheWorkspace(input: {
  workspaceId: string
  name: string
  tenantContext?: CodevalancheWorkspaceTenantContext
  session?: SessionContext
}): Promise<CodevalancheWorkspaceManifest> {
  const name = CodevalancheWorkspaceNameSchema.parse(input.name)

  await ensureWorkspaceStorageRoot()
  const source = await getCodevalancheWorkspace(input.workspaceId, {
    tenantContext: input.tenantContext,
    session: input.session,
  })
  const tenantContext = input.tenantContext || (input.session ? projectSessionToTenantContext(input.session) : getCurrentCodevalancheWorkspaceTenantContext())
  const id = `cws_${randomUUID()}`
  const workspaceDir = getTenantWorkspaceDirectory(tenantContext.tenantId, id)
  const now = new Date().toISOString()
  const files = await collectWorkspaceFilesForDuplicate(source.rootDir)

  await fs.mkdir(/*turbopackIgnore: true*/ workspaceDir, { recursive: true })
  await ensureCodevalancheWorkspaceInternalMetadataDirectory(workspaceDir)
  for (const file of files) {
    const targetPath = resolveWorkspaceFilePath(workspaceDir, file.relativePath)
    await writeFileAtomic(targetPath, file.bytes)
  }

  const gitInitialized = await tryInitializeWorkspaceGit(workspaceDir)
  let manifest: CodevalancheWorkspaceManifest = {
    ...source,
    id,
    tenantId: tenantContext.tenantId,
    ownerId: tenantContext.userId,
    name,
    slug: slugifyWorkspaceName(name),
    createdAt: now,
    updatedAt: now,
    rootDir: workspaceDir,
    gitInitialized,
    gitManagement: "codevalanche",
    latestCommitSha: null,
    projectContextId: null,
  }

  await writeWorkspaceManifest(manifest)
  const fileChanges = files.map((file) => file.textContent === null
    ? {
        path: file.relativePath,
        changeType: "created" as const,
        previousLineCount: 0,
        nextLineCount: 0,
        lineDelta: 0,
      }
    : buildWorkspaceFileChangeSummary({
        path: file.relativePath,
        previousContent: null,
        nextContent: file.textContent,
      }))

  await recordWorkspaceActivity({
    workspaceId: manifest.id,
    workspaceRoot: manifest.rootDir,
    source: "workspace_create",
    actor: "user",
    summary: `Duplicated workspace from ${source.name}.`,
    fileChanges,
    createdAt: now,
  })
  const textSnapshotFiles = files.flatMap((file, index) => file.textContent === null
    ? []
    : [{
        ...fileChanges[index]!,
        content: file.textContent,
      }])
  if (textSnapshotFiles.length > 0) {
    await recordWorkspaceSnapshot({
      workspaceId: manifest.id,
      workspaceRoot: manifest.rootDir,
      source: "workspace_create",
      actor: "user",
      summary: `Duplicated workspace from ${source.name}.`,
      files: textSnapshotFiles,
      createdAt: now,
    })
  }

  if (manifest.gitInitialized && manifest.gitManagement === "codevalanche") {
    const latestCommitSha = await commitWorkspaceGitSnapshot({
      workspaceRoot: manifest.rootDir,
      message: `Duplicate workspace from ${source.name}`,
      paths: files.map((file) => file.relativePath),
      gitManagement: manifest.gitManagement,
    })
    if (latestCommitSha) {
      manifest = {
        ...manifest,
        latestCommitSha,
      }
      await writeWorkspaceManifest(manifest)
    }
  }

  return manifest
}
