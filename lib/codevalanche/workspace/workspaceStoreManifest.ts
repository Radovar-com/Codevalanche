/**
 * MANIFEST AND METADATA MIGRATION (Lot 7A.3).
 *
 * The lowest layer of the workspace store: reading a manifest for a tenant,
 * normalising and migrating it, resolving which root on disk a workspace id
 * actually names, and the one function that writes a manifest. Everything above
 * it — the registry, the tree and file reads, the editor operations — goes
 * through here rather than touching a manifest file itself.
 *
 * Split out of workspaceStore.ts, which is now the compatible facade. Nothing
 * moved layers. This one reads a manifest FOR a tenant context it is handed; it
 * does not decide access — `assertCodevalancheWorkspaceTenantAccess` stays on
 * the registry reads that turn a manifest into a workspace. The containment
 * checks and the durability inspection here are the same calls in the same
 * order they were.
 */

import fs from "node:fs/promises"
import { moveEntry } from "../../../desktop/bridge/durable-file-io.mjs"
import path from "node:path"
import { CodevalancheWorkspaceManifestSchema } from "./workspaceSchemas.ts"
import { writeJsonFileAtomic } from "./workspaceAtomicWrite.ts"
import {
  assertCodevalancheWorkspaceMigrationDestinationIsWritable,
  createCodevalancheWorkspaceMigrationPreflightRefusal,
  describeCodevalancheWorkspaceMigrationPreflightError,
  resolveContainedNearestExistingAncestorDirectory,
} from "./workspaceMigrationPreflight.ts"
import {
  getLatestWorkspaceDurabilityStatus,
  inspectWorkspaceDurabilityOnOpen,
  type WorkspaceMutationJournal,
} from "./workspaceMutationJournal.ts"
import { resolveWorkspaceFilePath } from "./workspaceStoreFileTree.ts"
import { registerCodevalancheWorkspaceInternalMetadataSidecar, resolveCodevalancheWorkspaceMetadataStorageRoot } from "./workspaceInternalMetadataPath.ts"
import { registerCodevalancheWorkspaceRootForRead } from "./workspaceRootIdentity.ts"
import {
  assertCodevalancheWorkspaceManifestMatchesRequestedId,
  assertCodevalancheWorkspaceRegistryManifestDoesNotRequireMissingExternalPointer,
  inferLegacyWorkspaceGitManagement,
  migrateLegacyExternalWorkspaceRootPointerIfNeeded,
  migrateLegacyExternalWorkspaceMetadataToSidecar,
  readExternalWorkspaceRootPointer,
} from "./workspaceExternalMetadataSidecar.ts"
import {
  CODEVALANCHE_LOCAL_TENANT_ID,
  getCurrentCodevalancheWorkspaceTenantContext,
  type CodevalancheWorkspaceTenantContext,
} from "./workspaceTenantContext.ts"
import type { CodevalancheWorkspaceManifest } from "./workspaceTypes.ts"
import { getWorkspaceManifestPath, workspaceManifestExists } from "./workspaceStoreHelpers.ts"
import {
  getNestedTenantWorkspaceDirectory,
  getTenantStorageRoot,
  getTenantWorkspaceDirectory,
  getWorkspaceStorageRoot,
} from "./workspaceStoragePaths.ts"
import { createLogger } from "../../observability/logger.ts"
import { countCodevalancheStartupWork } from "../../observability/codevalancheStartupWork.ts"
import { isCodevalancheWorkspaceResourceId } from "./workspacePathPolicyShared.ts"

/** Internal to the workspace store: used by another of its layers. */
export const codevalancheWorkspaceStoreLogger = createLogger("codevalanche.workspace.store")

export async function readWorkspaceManifest(
  workspaceId: string,
  input: {
    tenantContext?: CodevalancheWorkspaceTenantContext
  } = {},
): Promise<CodevalancheWorkspaceManifest> {
  const tenantContext = input.tenantContext || getCurrentCodevalancheWorkspaceTenantContext()
  const resolvedWorkspace = await resolveWorkspaceRootForRead(workspaceId, tenantContext)
  const workspaceRoot = resolvedWorkspace.workspaceRoot
  const metadataStorageRoot = resolveCodevalancheWorkspaceMetadataStorageRoot(workspaceRoot, {
    tenantId: tenantContext.tenantId,
  })
  await inspectWorkspaceDurabilityForRead(metadataStorageRoot)
  const source = await fs.readFile(/*turbopackIgnore: true*/ getWorkspaceManifestPath(metadataStorageRoot), "utf8")
  const rawManifest: unknown = JSON.parse(source)
  const parsed = CodevalancheWorkspaceManifestSchema.parse(rawManifest)
  assertCodevalancheWorkspaceManifestMatchesRequestedId(parsed, workspaceId)
  const normalized = normalizeWorkspaceManifestForTenant(parsed, {
    isExternalWorkspace: resolvedWorkspace.isExternalWorkspace,
    workspaceRoot,
    tenantContext,
  })

  return normalized
}

/**
 * Read-only registry hint for request-scoped authorization census.
 *
 * This deliberately skips durability recovery and every maintenance write.
 * A matched candidate is not authority: `_workspaceAuthorization.ts` reloads
 * it through `getCodevalancheWorkspace`, which performs the canonical recovery,
 * tenant, publication, root and policy checks before granting access.
 */
export async function readWorkspaceManifestAuthorizationCandidate(
  workspaceId: string,
  input: { tenantContext?: CodevalancheWorkspaceTenantContext } = {},
): Promise<CodevalancheWorkspaceManifest> {
  const tenantContext = input.tenantContext || getCurrentCodevalancheWorkspaceTenantContext()
  const resolvedWorkspace = await resolveWorkspaceRootForRead(workspaceId, tenantContext, {
    authorizationCensus: true,
  })
  const workspaceRoot = resolvedWorkspace.workspaceRoot
  const metadataStorageRoot = resolveCodevalancheWorkspaceMetadataStorageRoot(workspaceRoot, {
    tenantId: tenantContext.tenantId,
  })
  const source = await fs.readFile(
    /*turbopackIgnore: true*/ getWorkspaceManifestPath(metadataStorageRoot),
    "utf8",
  )
  const parsed = CodevalancheWorkspaceManifestSchema.parse(JSON.parse(source))
  assertCodevalancheWorkspaceManifestMatchesRequestedId(parsed, workspaceId)
  return normalizeWorkspaceManifestForTenant(parsed, {
    isExternalWorkspace: resolvedWorkspace.isExternalWorkspace,
    workspaceRoot,
    tenantContext,
  })
}

/**
 * Whether this read is one that OPENS the workspace.
 *
 * `"inspect"` is what every existing caller does and stays the default: reading
 * a manifest is how Codevalanche opens a project, and opening it is when an
 * interrupted transaction must be rolled back before anything reads the tree.
 *
 * `"defer"` is for a cross-workspace read that opens nothing — the Running
 * surface asks "which runs are still live in this profile", and its tenant
 * decision reads N manifests for N projects the user is not looking at. On the
 * owner's shape (32 workspaces) that inspection is a Rust kernel host round trip
 * per project: measured 5.8 ms each on the A4 fixture and 31 ms each on the
 * owner's own boot (`startup event loop observed`: workspaceRecovery count 31,
 * totalMs 961-1065).
 *
 * IT IS SAFE HERE BECAUSE IT CHANGES NO INPUT OF THAT DECISION. The inspection's
 * only effect on a manifest is `updatedAt`
 * (`markCompletedWorkspaceMutationJournalInManifest`,
 * `markCompletedRustWorkspaceMutationsInManifest`); the id, tenant, root and
 * lifecycle a tenant decision reads are untouched by it. Nothing is skipped
 * product-wide either: every path that actually opens a workspace — the Studio
 * page, a file read, a mutation, starting a run — still passes `"inspect"`, and
 * the very next such open recovers exactly what it would have recovered.
 */
export type CodevalancheWorkspaceManifestDurabilityMode = "inspect" | "defer"

export async function migrateWorkspaceManifestIfNeeded(
  workspaceId: string,
  input: {
    tenantContext?: CodevalancheWorkspaceTenantContext
    durability?: CodevalancheWorkspaceManifestDurabilityMode
  } = {},
): Promise<{ migrated: boolean; manifest: CodevalancheWorkspaceManifest }> {
  const tenantContext = input.tenantContext || getCurrentCodevalancheWorkspaceTenantContext()
  const resolvedWorkspace = await resolveWorkspaceRootForRead(workspaceId, tenantContext, {
    migrateLegacy: true,
  })
  const workspaceRoot = resolvedWorkspace.workspaceRoot
  const metadataStorageRoot = resolveCodevalancheWorkspaceMetadataStorageRoot(workspaceRoot, {
    tenantId: tenantContext.tenantId,
  })
  // `workspaceManifestRead` counts one per manifest READ in either mode, so the
  // next candidate can still divide the recovery count by the reads that asked
  // for one. It is counted here rather than only inside the inspection, which a
  // deferring caller does not run.
  if (input.durability === "defer") countCodevalancheStartupWork("workspaceManifestRead")
  else await inspectWorkspaceDurabilityForRead(metadataStorageRoot)
  const source = await fs.readFile(/*turbopackIgnore: true*/ getWorkspaceManifestPath(metadataStorageRoot), "utf8")
  const rawManifest: unknown = JSON.parse(source)
  const parsed = CodevalancheWorkspaceManifestSchema.parse(rawManifest)
  assertCodevalancheWorkspaceManifestMatchesRequestedId(parsed, workspaceId)
  const normalized = normalizeWorkspaceManifestForTenant(parsed, {
    isExternalWorkspace: resolvedWorkspace.isExternalWorkspace,
    workspaceRoot,
    tenantContext,
  })
  const migrated =
    normalized.rootDir !== parsed.rootDir ||
    normalized.tenantId !== parsed.tenantId ||
    normalized.ownerId !== parsed.ownerId ||
    normalized.gitManagement !== parsed.gitManagement ||
    workspaceManifestNeedsCanonicalRewrite(rawManifest, normalized)

  if (migrated) {
    await writeWorkspaceManifest(normalized)
  }

  return { migrated, manifest: normalized }
}

function workspaceManifestNeedsCanonicalRewrite(
  rawManifest: unknown,
  normalized: CodevalancheWorkspaceManifest,
) {
  if (!rawManifest || typeof rawManifest !== "object" || Array.isArray(rawManifest)) {
    return false
  }

  const record = rawManifest as Record<string, unknown>
  const canonicalKeys = new Set(Object.keys(normalized))
  return Object.keys(record).some((key) => !canonicalKeys.has(key)) ||
    record.templateId !== normalized.templateId
}

/** Internal to the workspace store: used by another of its layers. */
export async function writeWorkspaceManifest(manifest: CodevalancheWorkspaceManifest) {
  const metadataStorageRoot = resolveCodevalancheWorkspaceMetadataStorageRoot(manifest.rootDir, {
    tenantId: manifest.tenantId,
  })
  const manifestPath = getWorkspaceManifestPath(metadataStorageRoot)
  await writeJsonFileAtomic(manifestPath, manifest)
}

async function inspectWorkspaceDurabilityForRead(workspaceRoot: string) {
  // One per manifest READ, so the next candidate can divide the recovery count
  // by the reads that asked for it and say whether the per-process sharing held.
  countCodevalancheStartupWork("workspaceManifestRead")
  return getLatestWorkspaceDurabilityStatus(workspaceRoot, {
    completeRecoveredMutation: (journal) =>
      markCompletedWorkspaceMutationJournalInManifest(workspaceRoot, journal),
    completeRecoveredRustMutations: (completed) =>
      markCompletedRustWorkspaceMutationsInManifest(workspaceRoot, completed),
  })
}

/** Internal to the workspace store: used by another of its layers. */
export async function inspectWorkspaceDurabilityBeforeMutation(workspaceRoot: string) {
  return inspectWorkspaceDurabilityOnOpen(workspaceRoot, {
    recoveryFailure: "throw",
    completeRecoveredMutation: (journal) =>
      markCompletedWorkspaceMutationJournalInManifest(workspaceRoot, journal),
    completeRecoveredRustMutations: (completed) =>
      markCompletedRustWorkspaceMutationsInManifest(workspaceRoot, completed),
  })
}

async function markCompletedRustWorkspaceMutationsInManifest(
  workspaceRoot: string,
  completed: readonly { readonly committedAtMs: number }[],
) {
  const newestCommitMs = completed.reduce(
    (newest, transaction) => Math.max(newest, transaction.committedAtMs),
    -1,
  )
  if (newestCommitMs < 0) return

  const manifestPath = getWorkspaceManifestPath(workspaceRoot)
  const source = await fs.readFile(/*turbopackIgnore: true*/ manifestPath, "utf8")
  const manifest = CodevalancheWorkspaceManifestSchema.parse(JSON.parse(source))
  const manifestUpdatedAtMs = Date.parse(manifest.updatedAt)
  if (Number.isFinite(manifestUpdatedAtMs) && manifestUpdatedAtMs >= newestCommitMs) return

  await writeJsonFileAtomic(manifestPath, {
    ...manifest,
    updatedAt: new Date(newestCommitMs).toISOString(),
  })
}

async function markCompletedWorkspaceMutationJournalInManifest(
  workspaceRoot: string,
  journal: WorkspaceMutationJournal,
) {
  const manifestPath = getWorkspaceManifestPath(workspaceRoot)
  const source = await fs.readFile(/*turbopackIgnore: true*/ manifestPath, "utf8")
  const manifest = CodevalancheWorkspaceManifestSchema.parse(JSON.parse(source))
  if (manifest.id !== journal.workspaceId) {
    return false
  }
  if (manifest.updatedAt.localeCompare(journal.createdAt) >= 0) {
    return true
  }
  await writeJsonFileAtomic(manifestPath, {
    ...manifest,
    updatedAt: journal.createdAt,
  })
  return true
}

/** Internal to the workspace store: used by another of its layers. */
export async function readWorkspaceDirectoryEntriesForTenant(tenantId: string) {
  const workspaceIds = new Set<string>()
  const tenantRoot = getTenantStorageRoot(tenantId)

  await addWorkspaceDirectoryIds(workspaceIds, tenantRoot)
  await addWorkspaceDirectoryIds(workspaceIds, path.join(tenantRoot, tenantId))

  if (tenantId === CODEVALANCHE_LOCAL_TENANT_ID) {
    const rootEntries = await fs.readdir(/*turbopackIgnore: true*/ getWorkspaceStorageRoot(), { withFileTypes: true })
    for (const entry of rootEntries) {
      if (entry.isDirectory() && entry.name.startsWith("cws_") && isCodevalancheWorkspaceResourceId(entry.name)) {
        workspaceIds.add(entry.name)
      }
    }
  }

  return [...workspaceIds]
}

async function addWorkspaceDirectoryIds(workspaceIds: Set<string>, root: string) {
  try {
    const entries = await fs.readdir(/*turbopackIgnore: true*/ root, { withFileTypes: true })
    for (const entry of entries) {
      if (entry.isDirectory() && entry.name.startsWith("cws_") && isCodevalancheWorkspaceResourceId(entry.name)) {
        workspaceIds.add(entry.name)
      }
    }
  } catch (error) {
    if ((error as NodeJS.ErrnoException)?.code !== "ENOENT") {
      throw error
    }
  }
}

async function resolveWorkspaceRootForRead(
  workspaceId: string,
  tenantContext: CodevalancheWorkspaceTenantContext,
  input: {
    migrateLegacy?: boolean
    authorizationCensus?: boolean
  } = {},
) {
  const tenantRoot = getTenantWorkspaceDirectory(tenantContext.tenantId, workspaceId)
  const externalRoot = input.migrateLegacy
    ? await migrateLegacyExternalWorkspaceRootPointerIfNeeded(tenantRoot)
    : await readExternalWorkspaceRootPointer(tenantRoot)
  if (externalRoot) {
    let sidecarManifestAvailable = await workspaceManifestExistsForRead(tenantRoot, input)
    if (!sidecarManifestAvailable && input.migrateLegacy) {
      await migrateLegacyExternalWorkspaceMetadataToSidecar({
        externalWorkspaceRoot: externalRoot,
        sidecarRoot: tenantRoot,
        expectedWorkspaceId: workspaceId,
      })
      sidecarManifestAvailable = await workspaceManifestExistsForRead(tenantRoot, input)
    }
    if (sidecarManifestAvailable) {
      registerCodevalancheWorkspaceInternalMetadataSidecar({
        workspaceRoot: externalRoot,
        sidecarRoot: tenantRoot,
        tenantId: tenantContext.tenantId,
      })
      return { isExternalWorkspace: true, workspaceRoot: externalRoot }
    } else if (await physicalWorkspaceManifestExists(externalRoot)) {
      return { isExternalWorkspace: true, workspaceRoot: externalRoot }
    }
  }

  if (await workspaceManifestExistsForRead(tenantRoot, input)) {
    await assertCodevalancheWorkspaceRegistryManifestDoesNotRequireMissingExternalPointer(tenantRoot)
    return { isExternalWorkspace: false, workspaceRoot: tenantRoot }
  }

  const nestedTenantRoot = getNestedTenantWorkspaceDirectory(tenantContext.tenantId, workspaceId)
  if (await workspaceManifestExistsForRead(nestedTenantRoot, input)) {
    if (!input.migrateLegacy) return { isExternalWorkspace: false, workspaceRoot: nestedTenantRoot }
    return {
      isExternalWorkspace: false,
      workspaceRoot: await migrateLegacyWorkspaceRoot({ legacyRoot: nestedTenantRoot, tenantRoot }),
    }
  }

  if (tenantContext.tenantId === CODEVALANCHE_LOCAL_TENANT_ID) {
    const legacyRoot = path.join(getWorkspaceStorageRoot(), workspaceId)
    if (await workspaceManifestExistsForRead(legacyRoot, input)) {
      if (!input.migrateLegacy) return { isExternalWorkspace: false, workspaceRoot: legacyRoot }
      return {
        isExternalWorkspace: false,
        workspaceRoot: await migrateLegacyWorkspaceRoot({ legacyRoot, tenantRoot }),
      }
    }
  }

  return { isExternalWorkspace: false, workspaceRoot: tenantRoot }
}

async function workspaceManifestExistsForRead(
  root: string,
  input: { authorizationCensus?: boolean },
) {
  if (input.authorizationCensus) {
    try {
      await registerCodevalancheWorkspaceRootForRead(root)
      await fs.access(/*turbopackIgnore: true*/ path.join(root, ".creator", "workspace.json"))
      return true
    } catch {
      // Missing/unsafe candidates remain misses. This census is only a hint;
      // a selected match is later read through the canonical manifest path.
      return false
    }
  }
  const exists = await workspaceManifestExists(root)
  // REGISTER THE REGISTRY DIRECTORY THE LISTING IS ABOUT TO READ.
  //
  // A registry-internal root — `.creator-workspaces/<tenant>/cws_*` — is the
  // root nothing ever registers, and `assertCodevalancheWorkspaceRootIdentity`
  // only shares a capture for a root that IS registered. So every one of the
  // eight-to-seventeen resolutions a single `readWorkspaceManifest` performs on
  // that directory took its own `lstatSync` + `realpathSync.native`, inside the
  // Studio render's memo scope as much as outside it: the memo added for exactly
  // this was inert for the majority shape.
  //
  // Registering it here is not only cheaper, it is STRICTER. Today a registry
  // directory swapped between two reads in one process is accepted silently;
  // once registered, the second read compares device/inode/birthtime against the
  // first and refuses. The census branch above has always done this; this is the
  // same call on the path every listing and every manifest read takes.
  //
  // A registration is never taken for a root whose manifest is not there: an
  // entry that does not resolve must stay an ordinary miss, and a husk must not
  // pin an identity the maintenance path may be about to remove.
  if (exists) await registerCodevalancheWorkspaceRootForRead(root)
  return exists
}

async function physicalWorkspaceManifestExists(workspaceRoot: string) {
  try {
    await fs.access(/*turbopackIgnore: true*/ resolveWorkspaceFilePath(workspaceRoot, ".creator/workspace.json"))
    return true
  } catch (error) {
    if ((error as NodeJS.ErrnoException)?.code === "ENOENT") return false
    throw error
  }
}

const LEGACY_ROOT_MIGRATION_REFUSAL_PREFIX = "Legacy workspace root migration preflight refused"

export async function assertCodevalancheWorkspaceLegacyRootMigrationPreflight(input: {
  legacyRoot: string
  tenantRoot: string
}) {
  let legacyStats: Awaited<ReturnType<typeof fs.lstat>>
  try {
    legacyStats = await fs.lstat(/*turbopackIgnore: true*/ input.legacyRoot)
  } catch (error) {
    throw createCodevalancheWorkspaceMigrationPreflightRefusal(
      `${LEGACY_ROOT_MIGRATION_REFUSAL_PREFIX}: could not inspect the legacy workspace root at ${input.legacyRoot}: ${describeCodevalancheWorkspaceMigrationPreflightError(error)}`,
      error,
    )
  }
  if (legacyStats.isSymbolicLink() || !legacyStats.isDirectory()) {
    throw createCodevalancheWorkspaceMigrationPreflightRefusal(`${LEGACY_ROOT_MIGRATION_REFUSAL_PREFIX}: ${input.legacyRoot} is not a physical directory.`)
  }

  let legacyManifestSource: string
  try {
    legacyManifestSource = await fs.readFile(/*turbopackIgnore: true*/ getWorkspaceManifestPath(input.legacyRoot), "utf8")
  } catch (error) {
    throw createCodevalancheWorkspaceMigrationPreflightRefusal(
      `${LEGACY_ROOT_MIGRATION_REFUSAL_PREFIX}: could not read the legacy workspace manifest: ${describeCodevalancheWorkspaceMigrationPreflightError(error)}`,
      error,
    )
  }
  let parsedLegacyManifest: unknown
  try {
    parsedLegacyManifest = JSON.parse(legacyManifestSource)
  } catch {
    throw createCodevalancheWorkspaceMigrationPreflightRefusal(`${LEGACY_ROOT_MIGRATION_REFUSAL_PREFIX}: the legacy workspace manifest is invalid JSON.`)
  }
  const validatedLegacyManifest = CodevalancheWorkspaceManifestSchema.safeParse(parsedLegacyManifest)
  if (!validatedLegacyManifest.success) {
    throw createCodevalancheWorkspaceMigrationPreflightRefusal(
      `${LEGACY_ROOT_MIGRATION_REFUSAL_PREFIX}: the legacy workspace manifest does not satisfy the current manifest schema.`,
    )
  }
  try {
    // tenantRoot's final path segment is the requested workspace id by
    // construction (getTenantWorkspaceDirectory/getNestedTenantWorkspaceDirectory).
    // Checking identity here — not only after the rename, as the existing
    // post-open read path already does — refuses a mismatched legacy manifest
    // before it is physically relocated.
    assertCodevalancheWorkspaceManifestMatchesRequestedId(validatedLegacyManifest.data, path.basename(input.tenantRoot))
  } catch (error) {
    throw createCodevalancheWorkspaceMigrationPreflightRefusal(
      `${LEGACY_ROOT_MIGRATION_REFUSAL_PREFIX}: ${describeCodevalancheWorkspaceMigrationPreflightError(error)}`,
      error,
    )
  }

  let tenantRootAlreadyExists = true
  try {
    await fs.lstat(/*turbopackIgnore: true*/ input.tenantRoot)
  } catch (error) {
    if ((error as NodeJS.ErrnoException)?.code !== "ENOENT") {
      throw createCodevalancheWorkspaceMigrationPreflightRefusal(
        `${LEGACY_ROOT_MIGRATION_REFUSAL_PREFIX}: could not inspect the destination at ${input.tenantRoot}: ${describeCodevalancheWorkspaceMigrationPreflightError(error)}`,
        error,
      )
    }
    tenantRootAlreadyExists = false
  }
  if (tenantRootAlreadyExists) {
    throw createCodevalancheWorkspaceMigrationPreflightRefusal(
      `${LEGACY_ROOT_MIGRATION_REFUSAL_PREFIX}: a destination already exists at ${input.tenantRoot}; ` +
      "refusing to guess at merge semantics for a directory move.",
    )
  }

  // Bounded by Codevalanche's storage root: the probe below is written into
  // whatever this returns, so an unbounded walk is an unbounded probe write.
  const destinationParent = await resolveContainedNearestExistingAncestorDirectory({
    targetPath: path.dirname(input.tenantRoot),
    containmentRoot: getWorkspaceStorageRoot(),
    refusalPrefix: LEGACY_ROOT_MIGRATION_REFUSAL_PREFIX,
  })
  let legacyDeviceStats: Awaited<ReturnType<typeof fs.stat>>
  let destinationDeviceStats: Awaited<ReturnType<typeof fs.stat>>
  try {
    ;[legacyDeviceStats, destinationDeviceStats] = await Promise.all([
      fs.stat(/*turbopackIgnore: true*/ input.legacyRoot),
      fs.stat(/*turbopackIgnore: true*/ destinationParent),
    ])
  } catch (error) {
    throw createCodevalancheWorkspaceMigrationPreflightRefusal(
      `${LEGACY_ROOT_MIGRATION_REFUSAL_PREFIX}: could not compare the legacy and destination volumes: ${describeCodevalancheWorkspaceMigrationPreflightError(error)}`,
      error,
    )
  }
  if (legacyDeviceStats.dev !== destinationDeviceStats.dev) {
    throw createCodevalancheWorkspaceMigrationPreflightRefusal(
      `${LEGACY_ROOT_MIGRATION_REFUSAL_PREFIX}: the legacy root and the destination volume are on ` +
      "different devices; a same-volume atomic rename is required and no copy fallback is attempted.",
    )
  }

  await assertCodevalancheWorkspaceMigrationDestinationIsWritable({
    probeDirectory: destinationParent,
    probeFilePrefix: ".creator-legacy-root-migration-preflight-probe.",
    refusalPrefix: LEGACY_ROOT_MIGRATION_REFUSAL_PREFIX,
  })
}

async function migrateLegacyWorkspaceRoot(input: {
  legacyRoot: string
  tenantRoot: string
}) {
  await assertCodevalancheWorkspaceLegacyRootMigrationPreflight(input)
  await fs.mkdir(/*turbopackIgnore: true*/ path.dirname(input.tenantRoot), { recursive: true })
  await moveEntry(input.legacyRoot, input.tenantRoot)
  return input.tenantRoot
}

function normalizeWorkspaceManifestForTenant(
  workspace: CodevalancheWorkspaceManifest,
  input: {
    isExternalWorkspace: boolean
    workspaceRoot: string
    tenantContext: CodevalancheWorkspaceTenantContext
  },
): CodevalancheWorkspaceManifest {
  return {
    ...workspace,
    tenantId: input.tenantContext.tenantId,
    ownerId: workspace.ownerId || input.tenantContext.userId,
    rootDir: input.workspaceRoot,
    gitManagement: input.isExternalWorkspace
      ? "external_read_only"
      : workspace.gitManagement || inferLegacyWorkspaceGitManagement({
          workspaceId: workspace.id,
          workspaceRoot: input.workspaceRoot,
          tenantId: input.tenantContext.tenantId,
        }),
  }
}
