/**
 * THE WORKSPACE STORE FACADE (Lot 7A.3).
 *
 * This module used to be the store. It is now the one compatible door onto the
 * four layers it was delimited into — manifest and metadata migration, the
 * registry, tree and file reads, and editor operations — so that every existing
 * import keeps working while the layers stay separable.
 *
 * It contains no logic of its own. There is one writer of a manifest file
 * (workspaceStoreManifest.ts) and one path to disk for a file change
 * (workspaceStoreEditor.ts); this file adds neither a second implementation nor
 * a second authorization.
 */

export type { CodevalancheWorkspaceMutationPolicy } from "./workspaceMutationPolicy.ts"
export type { CodevalancheWorkspaceMutationReceipt } from "./workspaceMutationReceipt.ts"
export { ensureWorkspaceStorageRoot, getWorkspaceStorageRoot } from "./workspaceStoragePaths.ts"
export type { CodevalancheWorkspaceSnapshotConflictAuthority } from "./workspaceSchemas.ts"

export {
  readWorkspaceManifest,
  readWorkspaceManifestAuthorizationCandidate,
  migrateWorkspaceManifestIfNeeded,
  assertCodevalancheWorkspaceLegacyRootMigrationPreflight,
} from "./workspaceStoreManifest.ts"
export type { CodevalancheWorkspaceManifestDurabilityMode } from "./workspaceStoreManifest.ts"
export {
  listCodevalancheWorkspaces,
  listCodevalancheWorkspaceAuthorizationCandidates,
  ensureCodevalancheReservedWorkspace,
  findCodevalancheWorkspaceByStartRequestId,
  findCodevalancheWorkspaceByRootDir,
  restoreCodevalancheWorkspaceByRootDir,
  createCodevalancheWorkspace,
  getCodevalancheWorkspace,
  publishCodevalancheWorkspace,
  setCodevalancheWorkspaceProjectContextId,
  renameCodevalancheWorkspace,
  duplicateCodevalancheWorkspace,
} from "./workspaceStoreRegistry.ts"
export {
  getCodevalancheWorkspaceTree,
  getCodevalancheWorkspaceTreeSnapshot,
  readCodevalancheWorkspaceFile,
} from "./workspaceStoreReads.ts"
export {
  writeCodevalancheWorkspaceFile,
  createCodevalancheWorkspaceFileFromTemplate,
  duplicateCodevalancheWorkspaceFile,
  renameCodevalancheWorkspaceFile,
  deleteCodevalancheWorkspaceFile,
  applyCodevalancheWorkspaceMutation,
  CodevalancheWorkspaceSnapshotRestoreRefusalError,
  restoreCodevalancheWorkspaceSnapshot,
  restoreCodevalancheWorkspaceSnapshotWithPreimage,
} from "./workspaceStoreEditor.ts"
export type {
  CodevalancheWorkspaceMutationPreimageReceipt,
} from "./workspaceStoreEditor.ts"
