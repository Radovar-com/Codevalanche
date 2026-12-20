import {
  readHostApiTextSearchBatchRequest, readHostApiTextApplyEditsRequest, readHostApiIndexGrepRequest,
  readHostApiWorkspaceRecoverRequest, readHostApiWorkspaceTurnRequest, readHostApiFsBorrowCommitRequest,
  readHostApiFsWriteAtomicRequest, readHostApiFsSweepAtomicTempsRequest,
  readHostApiFsLockTryAcquireRequest, readHostApiFsLockHeartbeatRequest,
  readHostApiFsLockReleaseRequest,
  type HostApiTextSearchBatchRequest, type HostApiTextApplyEditsRequest, type HostApiIndexGrepRequest,
  type HostApiWorkspaceRecoverRequest, type HostApiWorkspaceTurnRequest, type HostApiFsBorrowCommitRequest,
  type HostApiFsWriteAtomicRequest, type HostApiFsSweepAtomicTempsRequest,
  type HostApiFsLockTryAcquireRequest, type HostApiFsLockHeartbeatRequest,
  type HostApiFsLockReleaseRequest,
  type HostApiContractReading,
} from "../generated/contracts/host-api-selected/selected-operations.ts"

export type CodevalancheKernelOwnedRequest =
  | HostApiTextSearchBatchRequest | HostApiTextApplyEditsRequest | HostApiIndexGrepRequest
  | HostApiWorkspaceTurnRequest | HostApiWorkspaceRecoverRequest | HostApiFsBorrowCommitRequest
  | HostApiFsWriteAtomicRequest | HostApiFsSweepAtomicTempsRequest
  | HostApiFsLockTryAcquireRequest | HostApiFsLockHeartbeatRequest
  | HostApiFsLockReleaseRequest

const readers: Readonly<Record<string, (value: unknown) => HostApiContractReading<CodevalancheKernelOwnedRequest>>> = {
  textSearchBatch: readHostApiTextSearchBatchRequest,
  textApplyEdits: readHostApiTextApplyEditsRequest,
  indexGrep: readHostApiIndexGrepRequest,
  workspaceRecover: readHostApiWorkspaceRecoverRequest,
  workspaceTurn: readHostApiWorkspaceTurnRequest,
  fsBorrowCommit: readHostApiFsBorrowCommitRequest,
  fsWriteAtomic: readHostApiFsWriteAtomicRequest,
  fsSweepAtomicTemps: readHostApiFsSweepAtomicTempsRequest,
  fsLockTryAcquire: readHostApiFsLockTryAcquireRequest,
  fsLockHeartbeat: readHostApiFsLockHeartbeatRequest,
  fsLockRelease: readHostApiFsLockReleaseRequest,
}

/** Called only after the incumbent capability gate. Shape confers no authority. */
export function readCodevalancheKernelOwnedRequest(type: string, value: unknown) {
  return Object.hasOwn(readers, type) ? readers[type](value) : null
}
