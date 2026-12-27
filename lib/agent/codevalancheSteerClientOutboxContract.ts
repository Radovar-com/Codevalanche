/** Correlation only; the server derives authorization from its session/run. */
export type SteerClientIdentity = Readonly<{
  authorityKey: string; tenantId: string; userId: string; workspaceId: string; conversationId: string; intentId: string
  runId: string; turnId: string | null; harnessId: string; driverId: string
  accountKey: string; modelId: string
}>
export type SteerClientJson = null | boolean | number | string | readonly SteerClientJson[] | { readonly [key: string]: SteerClientJson }
/** bodyIdentity is Sol1's exact bodySha256, using its shared canonical encoder. The
 * client does not create a competing payload digest. Sol4 owns the snapshot. */
export type SteerClientDraft = Readonly<{
  identity: SteerClientIdentity; draftRevision: string; message: string
  bodyIdentity: string; materials: readonly SteerClientJson[]; attachmentSnapshot: SteerClientJson
}>
type SteerClientPhase = "prepared" | "inflight" | "unknown" | "accepted" | "refused" | "withdrawn" | "consumed"
export type SteerClientRecord = SteerClientDraft & Readonly<{
  version: 1; key: string; namespace: string; createdAt: string
  phase: SteerClientPhase; attemptId: string | null; receipt: SteerClientJson
  reason: string | null
}>
/** Atomic durable transaction. The synchronous updater runs exactly once;
 * resolution means transaction commit, not individual request success. */
export type SteerClientStorage = {
  change(key: string, update: (current: SteerClientRecord | null) => SteerClientRecord): Promise<SteerClientRecord>
  read(key: string): Promise<SteerClientRecord | null>
  page(namespace: string, after: string | null, limit: number): Promise<{ records: SteerClientRecord[]; next: string | null }>
  /** Optional pruning of a TERMINAL record (refused, withdrawn, consumed); the outbox never asks for another. */
  remove?(key: string): Promise<void>
}
/** Normalized view of Sol1's receipt; never a second wire ACK. inspect must
 * validate its schema, authorized scope, native binding and bodyIdentity. */
export type SteerClientAckView =
  | { kind: "accepted"; identity: SteerClientIdentity; bodyIdentity: string; receipt: SteerClientJson }
  | { kind: "refused"; identity: SteerClientIdentity; bodyIdentity: string; reason: string }
  | { kind: "unknown"; reason: string }
export type SteerClientAckPort = {
  send(record: SteerClientRecord): Promise<unknown>
  /** Read-only lookup. Recovery NEVER calls send again. */
  lookup(record: SteerClientRecord): Promise<unknown>
  inspect(raw: unknown, expected: SteerClientRecord): Promise<SteerClientAckView>
}
export type SteerClientResult =
  | { kind: "accepted"; record: SteerClientRecord; receipt: SteerClientJson; localReceipt: "saved" | "pending"; publicationAllowed: boolean }
  | { kind: "unknown" | "withdrawn"; record: SteerClientRecord; reason: string }
  /** `settledElsewhere`: the refusal was already saved, by whoever gives its words back. */
  | { kind: "refused"; record: SteerClientRecord; reason: string; settledElsewhere?: true }
