/** Branch selection only. Field definitions remain exclusively in the Serde DTOs. */
const requestNames = ["TextSearchBatch", "TextApplyEdits", "IndexGrep", "WorkspaceRecover", "WorkspaceTurn", "FsBorrowCommit", "FsWriteAtomic", "FsSweepAtomicTemps", "FsLockTryAcquire", "FsLockHeartbeat", "FsLockRelease"]
const responseNames = ["FileMatches", "BorrowAccepted", "AtomicWritten", "AtomicStaged", "AtomicTempsSwept", "LockAcquired", "LockBusy", "LockHeartbeat", "LockReleased"]
export const SELECTED_OPERATIONS_PROFILE = Object.freeze({
  name: "selected-operations",
  contract: "host-api/selected-operations",
  directory: "host-api-selected",
  files: Object.freeze({ schema: "selected-operations.schema.json", types: "selected-operations.ts", validators: "selected-operations.validators.js", declarations: "selected-operations.validators.d.ts", manifest: "manifest.json" }),
  roots: Object.freeze(Object.fromEntries([
    ...requestNames.map((name) => [`HostApi${name}Request`, `validateHostApi${name}Request`]),
    ...responseNames.map((name) => [`HostApi${name}Response`, `validateHostApi${name}Response`]),
  ])),
  signedIntegers: true,
  // Emitted without `export`: no product module reads them, and the unused-code ratchet (knip)
  // counts every exported name. They stay in the module because other emitted names use them.
  moduleLocal: Object.freeze([
    "HostApiWireAgentTurnCustodyBinding", "HostApiWireAgentTurnCustodyProofToken", "HostApiWireAgentTurnCustodyRef",
    "HostApiWireFileMatches", "HostApiWireTextEdit",
    "readHostApiAtomicStagedResponse", "readHostApiBorrowAcceptedResponse", "readHostApiLockBusyResponse",
  ]),
  receptionPolicy: Object.freeze(Object.fromEntries([
    ...requestNames.map((name) => [`HostApi${name}Request`, "enforce: refused before an id is allocated, after the capability check"]),
    ...responseNames.map((name) => [`HostApi${name}Response`, "reader available; no new reply enforcement without a supported historical host corpus"]),
  ])),
})
