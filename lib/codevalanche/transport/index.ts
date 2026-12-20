/**
 * Codevalanche transport core — the protocol a remote or mobile client needs.
 *
 * Pure, portable, testable logic only: no server, no UI, no React, no node
 * builtins.
 *
 *   fence.ts          T5     snapshot / high-water / live, with typed gaps
 *   serverIdentity.ts V-166  server instance identity, epoch, transport frames
 */

export {
  CODEVALANCHE_TRANSPORT_CONTRACT_VERSION,
  CODEVALANCHE_TRANSPORT_ERROR_CODES,
  CodevalancheTransportError,
  assertCodevalancheTransportCapacity,
  assertCodevalancheTransportEpoch,
  assertCodevalancheTransportRevision,
  assertCodevalancheTransportServerInstanceId,
  isCodevalancheTransportEpoch,
  isCodevalancheTransportError,
  isCodevalancheTransportIdentity,
  isCodevalancheTransportRevision,
  isPlainCodevalancheTransportRecord,
  type CodevalancheTransportErrorCode,
  type CodevalancheTransportErrorDetail,
} from "./contracts.ts"

export {
  admitCodevalancheTransportRevision,
  assertNoCodevalancheTransportGap,
  createCodevalancheTransportHighWaterFence,
  projectCodevalancheTransportLiveWindow,
  resnapshotCodevalancheTransportFence,
  type CodevalancheTransportFenceOutcome,
  type CodevalancheTransportFenceState,
  type CodevalancheTransportFenceStep,
  type CodevalancheTransportGap,
  type CodevalancheTransportLiveWindow,
} from "./fence.ts"

export {
  CODEVALANCHE_TRANSPORT_FRAME_TYPES,
  advanceCodevalancheTransportEpoch,
  encodeCodevalancheTransportDegradedFrame,
  encodeCodevalancheTransportGapFrame,
  getCodevalancheTransportProcessServerInstanceId,
  isCodevalancheTransportFrameType,
  mintCodevalancheTransportServerInstanceId,
  parseCodevalancheTransportDegradedFrameData,
  parseCodevalancheTransportGapFrameData,
  planCodevalancheTransportBacklogPage,
  type CodevalancheTransportDegraded,
  type CodevalancheTransportFrameType,
} from "./serverIdentity.ts"
