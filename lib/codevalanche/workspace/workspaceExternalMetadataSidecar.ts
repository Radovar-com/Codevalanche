import fs from "node:fs/promises"
import type { BigIntStats, Dirent } from "node:fs"
import path from "node:path"

import { writeFileAtomic, writeJsonFileAtomic } from "./workspaceAtomicWrite.ts"
import {
  maybeThrowWorkspaceDurabilityFailpoint,
  maybeTriggerWorkspaceDurabilityFailpoint,
  resolveWorkspaceMigrationSimulatedFreeSpaceBytes,
} from "./workspaceDurabilityFailpoints.ts"
import {
  ensureCodevalancheWorkspaceInternalMetadataDirectory,
  prepareContainedCodevalancheMetadataWritePath,
  resolveCodevalancheWorkspaceInternalMetadataPath,
} from "./workspaceInternalMetadataPath.ts"
import {
  assertCodevalancheWorkspaceMigrationDestinationIsWritable,
  describeCodevalancheWorkspaceMigrationPreflightError,
  resolveContainedNearestExistingAncestorDirectory,
} from "./workspaceMigrationPreflight.ts"
import { resolveWorkspaceFilePath } from "./workspaceStoreFileTree.ts"
import { assertRawWriterAllowedBeforeShareLeaseCutover } from "./workspaceShareLeaseProtocol.ts"
import {
  getNestedTenantWorkspaceDirectory,
  getTenantWorkspaceDirectory,
  getWorkspaceStorageRoot,
} from "./workspaceStoragePaths.ts"
import { CODEVALANCHE_LOCAL_TENANT_ID } from "./workspaceTenantContext.ts"
import type { CodevalancheWorkspaceManifest } from "./workspaceTypes.ts"
import { CodevalancheWorkspaceManifestSchema } from "./workspaceSchemas.ts"
import {
  CODEVALANCHE_WORKSPACE_ROOT_IS_SYMLINK_MESSAGE,
  CODEVALANCHE_WORKSPACE_ROOT_TRAVERSES_SYMLINK_MESSAGE,
  captureCodevalancheWorkspaceRootIdentity,
  parseCodevalancheWorkspaceRootIdentity,
  registerCodevalancheWorkspaceRootIdentity,
  type CodevalancheWorkspaceRootIdentity,
} from "./workspaceRootIdentity.ts"

const CODEVALANCHE_INTERNAL_ROOT = ".creator"
const EXTERNAL_POINTER_FILENAME = "workspace-root.json"
const MANIFEST_FILENAME = "workspace.json"
const MAX_LEGACY_METADATA_FILES = 10_000
const MAX_LEGACY_METADATA_ENTRIES = 20_000
const MAX_LEGACY_METADATA_FILE_BYTES = 64 * 1024 * 1024
const MAX_LEGACY_METADATA_TOTAL_BYTES = 512 * 1024 * 1024
const MAX_LEGACY_METADATA_DEPTH = 64
const MIGRATION_PREFLIGHT_PROBE_FILE_PREFIX = ".creator-migration-preflight-probe."
const METADATA_MIGRATION_REFUSAL_PREFIX = "Codevalanche workspace metadata migration preflight refused"
/**
 * The in-flight failure prefix. Distinct from the preflight prefix on purpose:
 * "refused" means nothing was written, "did not complete" means something was.
 * A user who cannot tell those two apart cannot tell whether to worry.
 */
const METADATA_MIGRATION_INTERRUPTED_PREFIX =
  "Codevalanche workspace metadata migration did not complete"

export type CodevalancheWorkspaceAdoptionErrorCode =
  | "folder_access_denied"
  | "folder_already_connected"
  | "folder_invalid"
  | "folder_open_failed"
  | "folder_replaced"
  | "folder_unavailable"

export class CodevalancheWorkspaceAdoptionError extends Error {
  readonly code: CodevalancheWorkspaceAdoptionErrorCode
  readonly status: number

  constructor(input: {
    code: CodevalancheWorkspaceAdoptionErrorCode
    message: string
    status: number
    cause?: unknown
  }) {
    super(input.message, input.cause === undefined ? undefined : { cause: input.cause })
    this.name = "CodevalancheWorkspaceAdoptionError"
    this.code = input.code
    this.status = input.status
  }
}

export function normalizeCodevalancheWorkspaceExternalRootDir(rootDir: string | undefined) {
  if (typeof rootDir !== "string") return null
  const trimmed = rootDir.trim()
  if (!trimmed) return null
  if (!path.isAbsolute(trimmed)) {
    throw new Error("Local workspace folder must be an absolute path.")
  }
  return path.resolve(trimmed)
}

export async function writeExternalWorkspaceRootPointer(input: {
  internalWorkspaceDir: string
  externalWorkspaceDir: string
}) {
  const rootIdentity = registerCodevalancheWorkspaceRootIdentity({
    workspaceRoot: input.externalWorkspaceDir,
  })
  // Re-check containment immediately before the write: the identity
  // registration above is an intervening step, and the pointer is the seam a
  // junction swap would most like to redirect.
  const pointerPath = await prepareContainedCodevalancheMetadataWritePath({
    workspaceRoot: input.internalWorkspaceDir,
    relativeSegments: [EXTERNAL_POINTER_FILENAME],
    refusalLabel: "External workspace root pointer",
  })
  await writeJsonFileAtomic(pointerPath, {
    schemaVersion: 2,
    rootDir: input.externalWorkspaceDir,
    rootIdentity,
  })
}

export async function readExternalWorkspaceRootPointer(internalWorkspaceDir: string) {
  const pointer = await loadExternalWorkspaceRootPointer(internalWorkspaceDir)
  return pointer?.externalRoot ?? null
}

/**
 * Registry maintenance must be able to inspect the durable pointer while the
 * pointed-to project is absent. The normal reader intentionally registers and
 * validates the physical root, which turns that expected absence into ENOENT.
 * This narrow reader still validates the pointer document and captured identity
 * shape, but deliberately does not touch or register the external directory.
 */
export async function readExternalWorkspaceRootPointerForRegistryInspection(
  internalWorkspaceDir: string,
) {
  const pointer = await readExternalWorkspaceRootPointerRecord(internalWorkspaceDir)
  return pointer?.externalRoot ?? null
}

/**
 * Rebinds an adopted project after the user moves the physical directory.
 * Path equality is deliberately insufficient: only the device/inode/birthtime
 * identity captured when the project was adopted can claim the existing
 * account-scoped sidecar at its new absolute path.
 */
export async function rebindMovedExternalWorkspaceRoot(input: {
  internalWorkspaceDir: string
  selectedExternalWorkspaceDir: string
  expectedWorkspaceId: string
}) {
  const selectedExternalRoot = normalizeCodevalancheWorkspaceExternalRootDir(
    input.selectedExternalWorkspaceDir,
  )
  if (!selectedExternalRoot) return null

  const pointer = await readExternalWorkspaceRootPointerRecord(input.internalWorkspaceDir)
  if (!pointer || pointer.isLegacy || !pointer.expectedIdentity) {
    return null
  }

  const samePath = normalizeWorkspaceRootForComparison(pointer.externalRoot) ===
    normalizeWorkspaceRootForComparison(selectedExternalRoot)
  let selectedIdentity: CodevalancheWorkspaceRootIdentity
  try {
    selectedIdentity = captureCodevalancheWorkspaceRootIdentity(selectedExternalRoot)
  } catch (error) {
    throw codevalancheWorkspaceAdoptionFilesystemError(error)
  }
  if (samePath) {
    if (codevalancheWorkspacePhysicalIdentitiesEqual(selectedIdentity, pointer.expectedIdentity)) {
      return null
    }
    throw new CodevalancheWorkspaceAdoptionError({
      code: "folder_replaced",
      message:
        "This location now contains a different folder. Choose the moved project folder or remove the unavailable project first.",
      status: 409,
    })
  }
  if (!codevalancheWorkspacePhysicalIdentitiesEqual(selectedIdentity, pointer.expectedIdentity)) {
    return null
  }

  // Once the physical identity matches, failures must escape. Falling through
  // to a new create after a partial/invalid rebind would mint the duplicate this
  // recovery path exists to prevent.
  const manifestPath = resolveCodevalancheWorkspaceInternalMetadataPath(
    input.internalWorkspaceDir,
    MANIFEST_FILENAME,
  )
  const manifest = CodevalancheWorkspaceManifestSchema.parse(
    JSON.parse(await fs.readFile(/*turbopackIgnore: true*/ manifestPath, "utf8")),
  )
  assertCodevalancheWorkspaceManifestMatchesRequestedId(manifest, input.expectedWorkspaceId)
  if (
    normalizeWorkspaceRootForComparison(manifest.rootDir) !==
    normalizeWorkspaceRootForComparison(pointer.externalRoot)
  ) {
    throw new Error("Codevalanche moved workspace recovery found a registry root mismatch.")
  }

  await writeExternalWorkspaceRootPointer({
    internalWorkspaceDir: input.internalWorkspaceDir,
    externalWorkspaceDir: selectedExternalRoot,
  })
  return {
    previousExternalRoot: pointer.externalRoot,
    manifest: {
      ...manifest,
      rootDir: selectedExternalRoot,
      updatedAt: new Date().toISOString(),
    },
  }
}

export async function migrateLegacyExternalWorkspaceRootPointerIfNeeded(
  internalWorkspaceDir: string,
) {
  const pointer = await loadExternalWorkspaceRootPointer(internalWorkspaceDir)
  if (!pointer) return null
  if (pointer.isLegacy) {
    // Re-check containment immediately before the migration rewrite: the
    // pointer path was resolved during the earlier read.
    const containedPointerPath = await prepareContainedCodevalancheMetadataWritePath({
      workspaceRoot: internalWorkspaceDir,
      relativeSegments: [EXTERNAL_POINTER_FILENAME],
      refusalLabel: "External workspace root pointer migration",
    })
    await writeJsonFileAtomic(containedPointerPath, {
      schemaVersion: 2,
      rootDir: pointer.externalRoot,
      rootIdentity: pointer.rootIdentity,
    })
  }
  return pointer.externalRoot
}

async function loadExternalWorkspaceRootPointer(internalWorkspaceDir: string) {
  const pointer = await readExternalWorkspaceRootPointerRecord(internalWorkspaceDir)
  if (!pointer) return null
  const rootIdentity = registerCodevalancheWorkspaceRootIdentity({
    workspaceRoot: pointer.externalRoot,
    expectedIdentity: pointer.expectedIdentity,
  })
  return {
    externalRoot: pointer.externalRoot,
    isLegacy: pointer.isLegacy,
    pointerPath: pointer.pointerPath,
    rootIdentity,
  }
}

async function readExternalWorkspaceRootPointerRecord(internalWorkspaceDir: string) {
  let source: string
  let pointerPath: string
  try {
    pointerPath = resolveCodevalancheWorkspaceInternalMetadataPath(
      internalWorkspaceDir,
      EXTERNAL_POINTER_FILENAME,
    )
    source = await fs.readFile(/*turbopackIgnore: true*/ pointerPath, "utf8")
  } catch (error) {
    if ((error as NodeJS.ErrnoException)?.code === "ENOENT") return null
    throw error
  }

  let parsed: unknown
  try {
    parsed = JSON.parse(source)
  } catch {
    throw new Error("Codevalanche external workspace pointer is present but contains invalid JSON.")
  }
  if (
    !parsed ||
    typeof parsed !== "object" ||
    Array.isArray(parsed) ||
    typeof (parsed as { rootDir?: unknown }).rootDir !== "string"
  ) {
    throw new Error("Codevalanche external workspace pointer is present but has no valid rootDir.")
  }
  const pointer = parsed as { schemaVersion?: unknown; rootDir: string; rootIdentity?: unknown }
  const externalRoot = normalizeCodevalancheWorkspaceExternalRootDir(
    pointer.rootDir,
  )
  if (!externalRoot) {
    throw new Error("Codevalanche external workspace pointer is present but has an empty rootDir.")
  }
  if (pointer.schemaVersion !== undefined && pointer.schemaVersion !== 2) {
    throw new Error("Codevalanche external workspace pointer has an unsupported schema version.")
  }
  if (
    pointer.schemaVersion === undefined &&
    await internalWorkspaceManifestExists(internalWorkspaceDir)
  ) {
    throw new Error(
      "Codevalanche external workspace pointer is legacy but a registry manifest already exists; explicit workspace re-binding is required instead of trusting a downgraded pointer.",
    )
  }
  const expectedIdentity = pointer.schemaVersion === 2
    ? parseCodevalancheWorkspaceRootIdentity(pointer.rootIdentity)
    : null
  if (pointer.schemaVersion === 2 && !expectedIdentity) {
    throw new Error("Codevalanche external workspace pointer has an invalid root identity.")
  }
  return {
    externalRoot,
    isLegacy: pointer.schemaVersion !== 2,
    pointerPath,
    expectedIdentity,
  }
}

function codevalancheWorkspacePhysicalIdentitiesEqual(
  left: CodevalancheWorkspaceRootIdentity,
  right: CodevalancheWorkspaceRootIdentity,
) {
  return left.device === right.device &&
    left.inode === right.inode &&
    left.birthtimeMs === right.birthtimeMs
}

function codevalancheWorkspaceAdoptionFilesystemError(error: unknown) {
  if (error instanceof CodevalancheWorkspaceAdoptionError) return error
  const code = (error as NodeJS.ErrnoException | null)?.code
  if (code === "ENOENT" || code === "ENOTDIR") {
    return new CodevalancheWorkspaceAdoptionError({
      code: "folder_unavailable",
      message: "This folder is no longer available. Restore it or choose its new location and try again.",
      status: 409,
      cause: error,
    })
  }
  if (code === "EACCES" || code === "EPERM" || code === "EBUSY") {
    return new CodevalancheWorkspaceAdoptionError({
      code: "folder_access_denied",
      message: "Codevalanche can't access this folder. Check its permissions or close apps locking it, then try again.",
      status: 423,
      cause: error,
    })
  }
  const message = (error as Error | null)?.message
  if (
    message === CODEVALANCHE_WORKSPACE_ROOT_IS_SYMLINK_MESSAGE
    || message === CODEVALANCHE_WORKSPACE_ROOT_TRAVERSES_SYMLINK_MESSAGE
  ) {
    return new CodevalancheWorkspaceAdoptionError({
      code: "folder_invalid",
      message:
        "This path reaches the folder through a symlink or junction. Choose the folder's real location and try again.",
      status: 400,
      cause: error,
    })
  }
  return new CodevalancheWorkspaceAdoptionError({
    code: "folder_open_failed",
    message: "Codevalanche couldn't open this folder. Check that it is available and try again.",
    status: 500,
    cause: error,
  })
}

async function internalWorkspaceManifestExists(internalWorkspaceDir: string) {
  try {
    const manifestPath = resolveCodevalancheWorkspaceInternalMetadataPath(
      internalWorkspaceDir,
      MANIFEST_FILENAME,
    )
    const stats = await fs.lstat(/*turbopackIgnore: true*/ manifestPath)
    return stats.isFile() && !stats.isSymbolicLink()
  } catch (error) {
    if ((error as NodeJS.ErrnoException)?.code === "ENOENT") return false
    throw error
  }
}

export async function assertCodevalancheWorkspaceRegistryManifestDoesNotRequireMissingExternalPointer(
  registryRoot: string,
) {
  const manifestPath = resolveCodevalancheWorkspaceInternalMetadataPath(registryRoot, MANIFEST_FILENAME)
  const source = await fs.readFile(/*turbopackIgnore: true*/ manifestPath, "utf8")
  const manifest = CodevalancheWorkspaceManifestSchema.parse(JSON.parse(source))
  const manifestRoot = path.resolve(manifest.rootDir)
  const rootDoesNotMatchRegistry = normalizeWorkspaceRootForComparison(manifestRoot) !==
    normalizeWorkspaceRootForComparison(registryRoot)
  if (
    manifest.gitManagement === "external_read_only" ||
    (manifest.gitManagement === "codevalanche" && rootDoesNotMatchRegistry)
  ) {
    throw new Error("Codevalanche external workspace pointer is missing; refusing to reclassify the registry sidecar as the user project.")
  }
}

export function assertCodevalancheWorkspaceManifestMatchesRequestedId(
  manifest: CodevalancheWorkspaceManifest,
  requestedWorkspaceId: string,
) {
  if (manifest.id !== requestedWorkspaceId) {
    throw new Error("Codevalanche workspace manifest id does not match the requested workspace id.")
  }
}

export async function assertExistingCodevalancheWorkspaceDirectory(workspaceDir: string) {
  let stats: Awaited<ReturnType<typeof fs.lstat>>
  try {
    stats = await fs.lstat(/*turbopackIgnore: true*/ workspaceDir)
  } catch (error) {
    throw codevalancheWorkspaceAdoptionFilesystemError(error)
  }
  if (!stats.isDirectory() || stats.isSymbolicLink()) {
    throw new CodevalancheWorkspaceAdoptionError({
      code: "folder_invalid",
      message: "Choose a physical project folder, not a symlink, junction, or file.",
      status: 400,
    })
  }
  try {
    registerCodevalancheWorkspaceRootIdentity({ workspaceRoot: workspaceDir })
  } catch (error) {
    throw codevalancheWorkspaceAdoptionFilesystemError(error)
  }
}

export async function createCodevalancheWorkspaceRegistrySidecarRoot(sidecarRoot: string) {
  const storageRoot = path.resolve(getWorkspaceStorageRoot())
  const sidecarParent = path.dirname(path.resolve(sidecarRoot))
  const relativeParent = path.relative(storageRoot, sidecarParent)
  if (
    relativeParent === ".." ||
    relativeParent.startsWith(`..${path.sep}`) ||
    path.isAbsolute(relativeParent)
  ) {
    throw new Error("Codevalanche workspace registry sidecar escapes the storage root.")
  }

  const storageStats = await fs.lstat(/*turbopackIgnore: true*/ storageRoot)
  if (storageStats.isSymbolicLink() || !storageStats.isDirectory()) {
    throw new Error("Codevalanche workspace storage root must be a physical directory.")
  }
  if (relativeParent) {
    try {
      await fs.mkdir(/*turbopackIgnore: true*/ sidecarParent)
    } catch (error) {
      if ((error as NodeJS.ErrnoException)?.code !== "EEXIST") throw error
    }
  }
  const parentStats = await fs.lstat(/*turbopackIgnore: true*/ sidecarParent)
  if (parentStats.isSymbolicLink() || !parentStats.isDirectory()) {
    throw new Error("Codevalanche workspace registry parent must be a physical directory.")
  }
  const [realStorageRoot, realSidecarParent] = await Promise.all([
    fs.realpath(/*turbopackIgnore: true*/ storageRoot),
    fs.realpath(/*turbopackIgnore: true*/ sidecarParent),
  ])
  const realParentRelative = path.relative(realStorageRoot, realSidecarParent)
  if (
    realParentRelative === ".." ||
    realParentRelative.startsWith(`..${path.sep}`) ||
    path.isAbsolute(realParentRelative)
  ) {
    throw new Error("Codevalanche workspace registry parent escapes the storage root.")
  }

  let createdIdentity: CodevalancheWorkspaceRootIdentity | null = null
  try {
    // Non-recursive mkdir is the exclusive creation claim. If it reports
    // EEXIST, this call never owns the destination and must never remove it.
    await fs.mkdir(/*turbopackIgnore: true*/ sidecarRoot)
    createdIdentity = captureCodevalancheWorkspaceRootIdentity(sidecarRoot)
    const realSidecarRelative = path.relative(realStorageRoot, createdIdentity.realPath)
    if (
      !realSidecarRelative ||
      realSidecarRelative === ".." ||
      realSidecarRelative.startsWith(`..${path.sep}`) ||
      path.isAbsolute(realSidecarRelative)
    ) {
      throw new Error("Codevalanche workspace registry sidecar escapes the real storage root.")
    }
    registerCodevalancheWorkspaceRootIdentity({
      workspaceRoot: sidecarRoot,
      expectedIdentity: createdIdentity,
    })
  } catch (error) {
    if (createdIdentity) {
      let currentIdentity: CodevalancheWorkspaceRootIdentity | null = null
      try {
        currentIdentity = captureCodevalancheWorkspaceRootIdentity(sidecarRoot)
      } catch {
        // If the path disappeared or changed shape after creation, ownership is
        // no longer provable. Refuse to recursively delete an uncertain target.
      }
      if (currentIdentity && codevalancheWorkspaceRootIdentitiesEqual(currentIdentity, createdIdentity)) {
        try {
          await fs.rm(/*turbopackIgnore: true*/ sidecarRoot, { recursive: true, force: true })
        } catch (rollbackError) {
          throw new AggregateError(
            [error, rollbackError],
            "Codevalanche could not finish or fully roll back the newly-created registry sidecar.",
          )
        }
      }
    }
    throw error
  }
  return { created: true as const, identity: createdIdentity }
}

export function codevalancheWorkspaceRootIdentitiesEqual(
  left: CodevalancheWorkspaceRootIdentity,
  right: CodevalancheWorkspaceRootIdentity,
) {
  return normalizeWorkspaceRootForComparison(left.realPath) === normalizeWorkspaceRootForComparison(right.realPath) &&
    left.device === right.device &&
    left.inode === right.inode &&
    left.birthtimeMs === right.birthtimeMs
}

export function inferLegacyWorkspaceGitManagement(input: {
  workspaceId: string
  workspaceRoot: string
  tenantId: string
}): CodevalancheWorkspaceManifest["gitManagement"] {
  const candidates = [
    getTenantWorkspaceDirectory(input.tenantId, input.workspaceId),
    getNestedTenantWorkspaceDirectory(input.tenantId, input.workspaceId),
    ...(input.tenantId === CODEVALANCHE_LOCAL_TENANT_ID
      ? [path.join(getWorkspaceStorageRoot(), input.workspaceId)]
      : []),
  ]
  const workspaceRoot = normalizeWorkspaceRootForComparison(input.workspaceRoot)
  return candidates.some((candidate) => normalizeWorkspaceRootForComparison(candidate) === workspaceRoot)
    ? "codevalanche"
    : "external_read_only"
}

/**
 * Legacy adopted workspaces kept Codevalanche metadata inside the user project.
 * Copy that state into the registry sidecar without deleting or rewriting any
 * project file. Symlinks are never followed or reproduced.
 *
 * A preflight (free space, destination writability, existing-state sanity)
 * runs before the first byte is written and fails closed on any uncertainty.
 * The copy loop itself is safe to interrupt: every file lands atomically at
 * its destination path and the destination manifest is always written last,
 * so a crash mid-copy leaves a partial-but-uncorrupted sidecar that this same
 * function completes correctly when called again (the recovery path is
 * "resume by re-invoking" rather than a bespoke rollback).
 */
export async function migrateLegacyExternalWorkspaceMetadataToSidecar(input: {
  externalWorkspaceRoot: string
  sidecarRoot: string
  expectedWorkspaceId: string
}) {
  const sourceRoot = resolveWorkspaceFilePath(
    input.externalWorkspaceRoot,
    CODEVALANCHE_INTERNAL_ROOT,
  )
  let sourceStats: Awaited<ReturnType<typeof fs.lstat>>
  try {
    sourceStats = await fs.lstat(/*turbopackIgnore: true*/ sourceRoot)
  } catch (error) {
    if ((error as NodeJS.ErrnoException)?.code === "ENOENT") return false
    throw error
  }
  if (sourceStats.isSymbolicLink() || !sourceStats.isDirectory()) {
    throw new Error("Legacy external Codevalanche metadata root must be a physical directory.")
  }

  const copyPlan = await buildLegacyCodevalancheMetadataCopyPlan(input.externalWorkspaceRoot)
  const legacyManifest = copyPlan.find((file) =>
    file.relativeSegments.length === 1 && file.relativeSegments[0] === MANIFEST_FILENAME
  )
  if (!legacyManifest) {
    throw new Error("Legacy external Codevalanche metadata has no workspace manifest.")
  }
  let parsedLegacyManifest: unknown
  try {
    parsedLegacyManifest = JSON.parse((await readLegacyCodevalancheMetadataFile(legacyManifest)).toString("utf8"))
  } catch {
    throw new Error("Legacy external Codevalanche workspace manifest is invalid JSON.")
  }
  if (
    !parsedLegacyManifest ||
    typeof parsedLegacyManifest !== "object" ||
    Array.isArray(parsedLegacyManifest) ||
    (parsedLegacyManifest as { id?: unknown }).id !== input.expectedWorkspaceId
  ) {
    throw new Error("Legacy external Codevalanche workspace manifest id does not match the requested workspace id.")
  }
  const validatedLegacyManifest = CodevalancheWorkspaceManifestSchema.safeParse(parsedLegacyManifest)
  if (!validatedLegacyManifest.success) {
    throw new Error("Legacy external Codevalanche workspace manifest does not satisfy the current manifest schema.")
  }

  await assertCodevalancheWorkspaceMetadataMigrationPreflight({
    sidecarRoot: input.sidecarRoot,
    copyPlan,
  })

  // A permanent family is installed only after legacy migration completes.
  // Detect it before creating or copying anything, then recheck immediately
  // before its raw write below to close the preflight-to-write race.
  for (const file of copyPlan) {
    if (isAgentToolHistoryMetadataFile(file.relativeSegments)) {
      assertRawWriterAllowedBeforeShareLeaseCutover(
        resolveCodevalancheWorkspaceInternalMetadataPath(
          input.sidecarRoot,
          ...file.relativeSegments,
        ),
      )
    }
  }

  await ensureCodevalancheWorkspaceInternalMetadataDirectory(input.sidecarRoot)
  let copiedFileCount = 0
  for (const file of copyPlan) {
    try {
      // Test-only in-flight failure simulation (see
      // workspaceDurabilityFailpoints.ts). Placed BEFORE the write and after at
      // least one file has landed, so the report below has a real "copied N of
      // M, then failed on <this file>" to tell the truth about.
      if (copiedFileCount === 1) {
        await maybeThrowWorkspaceDurabilityFailpoint("mid-legacy-metadata-copy-error")
      }
      if (file.relativeSegments.length > 1) {
        await ensureCodevalancheWorkspaceInternalMetadataDirectory(
          input.sidecarRoot,
          ...file.relativeSegments.slice(0, -1),
        )
      }
      const legacyBytes = await readLegacyCodevalancheMetadataFile(file)
      // Re-check containment immediately before each copy write: the legacy
      // file read sits between resolve and write, which is a check-then-use
      // window.
      const targetPath = await prepareContainedCodevalancheMetadataWritePath({
        workspaceRoot: input.sidecarRoot,
        relativeSegments: file.relativeSegments,
        refusalLabel: "Legacy metadata migration target",
      })
      if (isAgentToolHistoryMetadataFile(file.relativeSegments)) {
        assertRawWriterAllowedBeforeShareLeaseCutover(targetPath)
      }
      await writeFileAtomic(targetPath, legacyBytes)
    } catch (error) {
      throw new Error(
        describeInterruptedCodevalancheWorkspaceMetadataMigration({
          externalWorkspaceRoot: input.externalWorkspaceRoot,
          failedSourcePath: file.sourcePath,
          copiedFileCount,
          plannedFileCount: copyPlan.length,
          cause: error,
        }),
        { cause: error },
      )
    }
    copiedFileCount += 1
    if (copiedFileCount === 1) {
      // Test-only crash simulation (see workspaceDurabilityFailpoints.ts): lets
      // the recovery test prove that a copy interrupted after the first file
      // leaves a partial-but-safe sidecar that a second call completes.
      await maybeTriggerWorkspaceDurabilityFailpoint("mid-legacy-metadata-copy")
    }
  }
  return true
}

function isAgentToolHistoryMetadataFile(relativeSegments: readonly string[]) {
  return relativeSegments.length === 1 && relativeSegments[0] === "agent-tools.json"
}

/**
 * The message a user gets when the copy dies after it has already written
 * something. Four facts, in the order a worried person needs them:
 *
 *   1. exactly how far it got, and on which file it stopped;
 *   2. that their project was not modified and nothing was lost — which is a
 *      property of this module (it only ever READS the legacy tree), not a
 *      hope;
 *   3. that the workspace has NOT been marked migrated, because the manifest is
 *      copied last, so Codevalanche keeps reading the original location rather than
 *      presenting a half-migrated workspace as healthy;
 *   4. what to actually do about it.
 *
 * A partial success that reports nothing is the worst available outcome, so the
 * partial state is never swallowed: this throws, and the raw platform errno is
 * preserved on `cause` for logs while the human-readable text carries the
 * explanation. "EBUSY: resource busy or locked, open 'C:\\...\\activity.json'"
 * — the measured bare errno this replaces — tells a user none of the four.
 */
function describeInterruptedCodevalancheWorkspaceMetadataMigration(input: {
  externalWorkspaceRoot: string
  failedSourcePath: string
  copiedFileCount: number
  plannedFileCount: number
  cause: unknown
}) {
  const legacyMetadataRoot = path.join(/*turbopackIgnore: true*/ input.externalWorkspaceRoot, CODEVALANCHE_INTERNAL_ROOT)
  return [
    `${METADATA_MIGRATION_INTERRUPTED_PREFIX}: copied ${input.copiedFileCount} of ` +
    `${input.plannedFileCount} metadata files into the workspace registry, then failed on ` +
    `${input.failedSourcePath}: ${describeCodevalancheWorkspaceMigrationPreflightError(input.cause)}`,
    `Your project files were not changed and nothing was lost: this migration only ever reads ` +
    `${legacyMetadataRoot} and never writes to or deletes from your project.`,
    `The workspace has NOT been recorded as migrated — its manifest is copied last — so Codevalanche ` +
    `keeps reading the original location and will finish the remaining files automatically the ` +
    `next time this workspace is opened.`,
    `What to do: close whatever is holding ${input.failedSourcePath} (on Windows an open editor, ` +
    `a file-sync client or an antivirus scan will lock a file), then open the workspace again.`,
  ].join(" ")
}

/**
 * Runs before a single byte of the legacy metadata copy is written. Refuses
 * the migration closed — no directory created, no file touched — unless the
 * destination volume has room for the full copy plan, the destination is
 * actually writable (a real probe write, not a permission-bit read), every
 * planned destination path is either absent or an ordinary file left by a
 * previous safely-resumable attempt, and every DIRECTORY COMPONENT the copy
 * loop will have to create is either absent or already a physical directory.
 *
 * That last clause is not decoration. `fs.lstat` of `<a-plain-file>/child`
 * reports ENOENT on win32 (measured), so checking only the leaf destination
 * paths made a blocked intermediate component look "absent, safe to write":
 * the copy loop then wrote real files and only died on the raw platform errno
 * (`EEXIST ... mkdir`) once it reached the blocked component. Any unexpected
 * error refuses rather than proceeds: uncertainty is a deny, not a warning.
 */
async function assertCodevalancheWorkspaceMetadataMigrationPreflight(input: {
  sidecarRoot: string
  copyPlan: Array<{ relativeSegments: string[]; size: number; sourcePath: string }>
}) {
  // The sidecar root is its own containment root: this call site never has to
  // create it (the external-root pointer was just read out of it), so the walk
  // must not be allowed to climb even one level and probe-write above it.
  const probeDirectory = await resolveContainedNearestExistingAncestorDirectory({
    targetPath: input.sidecarRoot,
    containmentRoot: input.sidecarRoot,
    refusalPrefix: METADATA_MIGRATION_REFUSAL_PREFIX,
  })

  await assertCodevalancheWorkspaceMetadataMigrationDestinationState(input)
  await assertCodevalancheWorkspaceMetadataMigrationSourcesAreReadable(input)

  const requiredBytes = input.copyPlan.reduce((total, file) => total + BigInt(file.size), BigInt(0))
  let availableBytes: bigint
  try {
    availableBytes = await getCodevalancheWorkspaceMetadataMigrationAvailableDiskBytes(probeDirectory)
  } catch (error) {
    throw new Error(
      `${METADATA_MIGRATION_REFUSAL_PREFIX}: could not determine free space at ${probeDirectory}: ${describeCodevalancheWorkspaceMigrationPreflightError(error)}`,
    )
  }
  if (typeof availableBytes !== "bigint" || availableBytes < requiredBytes) {
    throw new Error(
      `${METADATA_MIGRATION_REFUSAL_PREFIX}: insufficient free space at ${probeDirectory} ` +
      `(need ${requiredBytes} bytes, have ${typeof availableBytes === "bigint" ? availableBytes : "an invalid amount of"} bytes available).`,
    )
  }

  await assertCodevalancheWorkspaceMigrationDestinationIsWritable({
    probeDirectory,
    probeFilePrefix: MIGRATION_PREFLIGHT_PROBE_FILE_PREFIX,
    refusalPrefix: METADATA_MIGRATION_REFUSAL_PREFIX,
  })
}

/**
 * Inspects every destination path the copy loop will touch — each directory
 * component it would have to `mkdir`, and each leaf file it would write —
 * before anything is created.
 */
async function assertCodevalancheWorkspaceMetadataMigrationDestinationState(input: {
  sidecarRoot: string
  copyPlan: Array<{ relativeSegments: string[]; size: number }>
}) {
  const inspectedDirectories = new Set<string>()
  for (const file of input.copyPlan) {
    try {
      // depth 0 is `.creator` itself, which the copy loop also has to create.
      for (let depth = 0; depth < file.relativeSegments.length; depth += 1) {
        const directorySegments = file.relativeSegments.slice(0, depth)
        const key = directorySegments.join("/")
        if (inspectedDirectories.has(key)) continue
        inspectedDirectories.add(key)
        const directoryPath = resolveCodevalancheWorkspaceInternalMetadataPath(
          input.sidecarRoot,
          ...directorySegments,
        )
        const directoryStats = await lstatOrNullIfAbsent(directoryPath)
        if (directoryStats && (directoryStats.isSymbolicLink() || !directoryStats.isDirectory())) {
          throw new Error(
            "destination directory component is already occupied by something other than a " +
            `physical directory: ${directoryPath}`,
          )
        }
      }

      const targetPath = resolveCodevalancheWorkspaceInternalMetadataPath(
        input.sidecarRoot,
        ...file.relativeSegments,
      )
      const targetStats = await lstatOrNullIfAbsent(targetPath)
      if (targetStats && (targetStats.isSymbolicLink() || !targetStats.isFile())) {
        throw new Error(
          "destination path is already occupied by something other than a plain file " +
          `from a previous attempt: ${targetPath}`,
        )
      }
    } catch (error) {
      throw new Error(
        `${METADATA_MIGRATION_REFUSAL_PREFIX}: ${describeCodevalancheWorkspaceMigrationPreflightError(error)}`,
      )
    }
  }
}

/**
 * Proves every planned SOURCE file can actually be opened for reading, before
 * the copy loop writes its first byte.
 *
 * This closes a measured hole, not a theoretical one. The preflight checked the
 * DESTINATION exhaustively (free space, writability probe, every directory
 * component, every leaf) and the SOURCE not at all beyond the plan-time lstat —
 * and lstat succeeds on a file that cannot be opened. Measured on win32 with a
 * real second process holding `FileShare.None` on one legacy metadata file: the
 * preflight passed, the copy loop wrote `activity.json` into the registry, and
 * only then died on the bare platform errno
 * `EBUSY: resource busy or locked, open '...\\locked.json'`. That is precisely
 * the shape this whole surface exists to prevent — a migration that starts what
 * it cannot finish — and on Windows it needs no exotic setup: an open editor, a
 * sync client or an antivirus scan holds such a lock routinely.
 *
 * Opening (and immediately closing) is the check, because opening is what the
 * copy loop will do. A permission-bit read or an `access()` call is not proof of
 * the same thing: on Windows a mandatory lock is invisible to both. The handle
 * is closed straight away rather than held to the copy — holding N handles open
 * across an unbounded copy would trade this bug for a descriptor-exhaustion bug,
 * and the plan is already bounded at MAX_LEGACY_METADATA_FILES either way.
 *
 * The residual is the gap between this open and the copy loop's own open: a
 * lock taken inside that window still fails in flight. That window cannot be
 * closed by any amount of checking (it is a TOCTOU race against another
 * process), so it is handled rather than wished away — see
 * describeInterruptedCodevalancheWorkspaceMetadataMigration, which turns exactly that
 * case into a report the user can act on.
 */
async function assertCodevalancheWorkspaceMetadataMigrationSourcesAreReadable(input: {
  copyPlan: Array<{ sourcePath: string }>
}) {
  for (const file of input.copyPlan) {
    let handle: Awaited<ReturnType<typeof fs.open>>
    try {
      handle = await fs.open(/*turbopackIgnore: true*/ file.sourcePath, "r")
    } catch (error) {
      throw new Error(
        `${METADATA_MIGRATION_REFUSAL_PREFIX}: the legacy metadata file ${file.sourcePath} cannot ` +
        `be read: ${describeCodevalancheWorkspaceMigrationPreflightError(error)}. Nothing has been ` +
        `migrated and your project was not changed. Close whatever is holding that file (on ` +
        `Windows an open editor, a file-sync client or an antivirus scan will lock it), then open ` +
        `the workspace again.`,
      )
    }
    await handle.close()
  }
}

async function lstatOrNullIfAbsent(targetPath: string) {
  try {
    return await fs.lstat(/*turbopackIgnore: true*/ targetPath)
  } catch (error) {
    if ((error as NodeJS.ErrnoException)?.code === "ENOENT") return null
    throw error
  }
}

/**
 * Reads the destination volume's raw block capacity, and NOTHING else.
 *
 * The test-only simulation substitutes the READING, never the decision. It
 * used to substitute the finished byte count, which meant every refusal test
 * returned before the validation, the block arithmetic and the comparison
 * below — so the production capacity computation could be made to fail open
 * after the statfs call with the whole suite still green (round-2 finding).
 * Keeping the seam here, upstream of the arithmetic, means the simulated tests
 * and the real filesystem take exactly the same decision path.
 */
async function readCodevalancheWorkspaceMetadataMigrationFilesystemCapacity(
  targetDirectory: string,
): Promise<{ bavail: bigint; bsize: bigint }> {
  const simulatedFreeSpaceBytes = resolveWorkspaceMigrationSimulatedFreeSpaceBytes()
  if (simulatedFreeSpaceBytes !== null) return { bavail: simulatedFreeSpaceBytes, bsize: BigInt(1) }
  return await fs.statfs(targetDirectory, { bigint: true })
}

async function getCodevalancheWorkspaceMetadataMigrationAvailableDiskBytes(targetDirectory: string): Promise<bigint> {
  const fileSystem = await readCodevalancheWorkspaceMetadataMigrationFilesystemCapacity(targetDirectory)
  if (
    typeof fileSystem.bavail !== "bigint" || typeof fileSystem.bsize !== "bigint" ||
    fileSystem.bavail < BigInt(0) || fileSystem.bsize <= BigInt(0)
  ) {
    throw new Error("Codevalanche workspace metadata migration preflight received an invalid filesystem capacity result.")
  }
  return fileSystem.bavail * fileSystem.bsize
}

async function readLegacyCodevalancheMetadataFile(file: {
  sourcePath: string
  size: number
  device: string
  inode: string
  birthtimeMs: string
}) {
  const handle = await fs.open(/*turbopackIgnore: true*/ file.sourcePath, "r")
  let content: Buffer
  try {
    const before = await handle.stat(/*turbopackIgnore: true*/ { bigint: true })
    assertLegacyCodevalancheMetadataFileIdentity(before, file)
    content = await handle.readFile()
    const after = await handle.stat(/*turbopackIgnore: true*/ { bigint: true })
    assertLegacyCodevalancheMetadataFileIdentity(after, file)
  } finally {
    await handle.close()
  }
  const currentPathStats = await fs.lstat(/*turbopackIgnore: true*/ file.sourcePath, { bigint: true })
  assertLegacyCodevalancheMetadataFileIdentity(currentPathStats, file)
  return content
}

async function buildLegacyCodevalancheMetadataCopyPlan(externalWorkspaceRoot: string) {
  const files: Array<{
    relativeSegments: string[]
    sourcePath: string
    size: number
    device: string
    inode: string
    birthtimeMs: string
  }> = []
  const pending: string[][] = [[]]
  let totalBytes = 0
  let totalEntries = 0

  while (pending.length > 0) {
    const directorySegments = pending.pop()!
    if (directorySegments.length > MAX_LEGACY_METADATA_DEPTH) {
      throw new Error("Legacy external Codevalanche metadata exceeds the migration depth limit.")
    }
    const sourceDirectory = resolveWorkspaceFilePath(
      externalWorkspaceRoot,
      [CODEVALANCHE_INTERNAL_ROOT, ...directorySegments].join("/"),
    )
    const entries: Dirent[] = []
    const directory = await fs.opendir(/*turbopackIgnore: true*/ sourceDirectory)
    for await (const entry of directory) {
      totalEntries += 1
      if (totalEntries > MAX_LEGACY_METADATA_ENTRIES) {
        throw new Error("Legacy external Codevalanche metadata exceeds the migration entry-count limit.")
      }
      entries.push(entry)
    }
    entries.sort((left, right) => left.name.localeCompare(right.name))

    for (const entry of entries) {
      if (directorySegments.length === 0 && entry.name === EXTERNAL_POINTER_FILENAME) continue
      if (entry.isSymbolicLink()) continue
      const relativeSegments = [...directorySegments, entry.name]
      const sourcePath = resolveWorkspaceFilePath(
        externalWorkspaceRoot,
        [CODEVALANCHE_INTERNAL_ROOT, ...relativeSegments].join("/"),
      )
      const stats = await fs.lstat(/*turbopackIgnore: true*/ sourcePath, { bigint: true })
      if (stats.isSymbolicLink()) continue
      if (stats.isDirectory()) {
        pending.push(relativeSegments)
        continue
      }
      if (!stats.isFile()) continue
      if (stats.nlink !== BigInt(1)) {
        throw new Error("Legacy external Codevalanche metadata hardlinks are not migrated.")
      }
      if (stats.size > BigInt(MAX_LEGACY_METADATA_FILE_BYTES)) {
        throw new Error("Legacy external Codevalanche metadata exceeds the per-file migration limit.")
      }
      const size = Number(stats.size)
      totalBytes += size
      if (files.length + 1 > MAX_LEGACY_METADATA_FILES) {
        throw new Error("Legacy external Codevalanche metadata exceeds the migration file-count limit.")
      }
      if (totalBytes > MAX_LEGACY_METADATA_TOTAL_BYTES) {
        throw new Error("Legacy external Codevalanche metadata exceeds the total migration byte limit.")
      }
      files.push({
        relativeSegments,
        sourcePath,
        size,
        device: stats.dev.toString(),
        inode: stats.ino.toString(),
        birthtimeMs: stats.birthtimeMs.toString(),
      })
    }
  }

  return files.sort((left, right) => {
    const leftManifest = left.relativeSegments.length === 1 && left.relativeSegments[0] === MANIFEST_FILENAME
    const rightManifest = right.relativeSegments.length === 1 && right.relativeSegments[0] === MANIFEST_FILENAME
    if (leftManifest !== rightManifest) return leftManifest ? 1 : -1
    return left.relativeSegments.join("/").localeCompare(right.relativeSegments.join("/"))
  })
}

function assertLegacyCodevalancheMetadataFileIdentity(
  stats: BigIntStats,
  expected: {
    size: number
    device: string
    inode: string
    birthtimeMs: string
  },
) {
  if (
    !stats.isFile() ||
    stats.isSymbolicLink() ||
    stats.nlink !== BigInt(1) ||
    stats.size !== BigInt(expected.size) ||
    stats.dev.toString() !== expected.device ||
    stats.ino.toString() !== expected.inode ||
    stats.birthtimeMs.toString() !== expected.birthtimeMs
  ) {
    throw new Error("Legacy external Codevalanche metadata changed during bounded migration.")
  }
}

export function normalizeWorkspaceRootForComparison(value: string) {
  const normalized = path.resolve(value).replace(/\\/g, "/").replace(/\/+$/, "")
  return process.platform === "win32" ? normalized.toLowerCase() : normalized
}
