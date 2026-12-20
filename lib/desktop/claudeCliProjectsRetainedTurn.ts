import { createHash, randomUUID } from "node:crypto"
import { hashCodevalancheConversationHandoffSessionId } from "./chat/server/index.ts"
import type { ClaudeCliHarnessTurnStart, ClaudeCliNativeNoticePort } from "./claudeCliHarnessTurns.ts"
import type { ClaudeCliProjectsNativeTurnPersistencePort, ClaudeCliProjectsNativeTurnPersistenceStatus } from "./claudeCliProjectsNativeTurnPersistence.ts"
import type { ProjectsNativeTurnIdentity, ProjectsNativeTurnDiagnostic, ProjectsNativeTurnRecordedReceipt } from "../projects/codevalancheProjectsNativeTurnObligations.ts"
import { bindClaudeCliProjectsEffectiveSelection,
  type ClaudeCliProjectsLaunchSelection, type ClaudeCliProjectsSelectionBinding } from "./claudeCliProjectsEffectiveSelection.ts"
import type { CodevalancheProjectsOriginalOffer } from "./codevalancheDesktopProjectsInstalledOffer.ts"

const OPAQUE = Symbol("claude-projects-retained")
export type ClaudeCliProjectsRetainedAnchor = Readonly<{ [OPAQUE]: true }>
export type ClaudeCliProjectsRetainedObservation = Readonly<{ [OPAQUE]: true }>
export type ClaudeCliProjectsNativeTurnDiagnostic = Readonly<{ [OPAQUE]: true }>
export type ClaudeCliProjectsRetainedParking = Readonly<{ [OPAQUE]: true }>
type ClaudeCliProjectsRetainedAnchorInput = Readonly<{
  originalRunId: string; operationId: string; planHash: string; attemptRef: string; targetSnapshotRef: string
  contextManifestRef: string; contextManifestDigest: string; projectionDigest: string; projectionBytes: number
  offerRevision: string; configurationDigest: string; workspaceId: string; logicalConversationId: string; nativeConversationId: string
}>
type AnchorMetadata = Readonly<Omit<ClaudeCliProjectsRetainedAnchorInput, "nativeConversationId"> & { anchorRef: string; namespaceRef: string }>
type ClaudeCliProjectsRetainedObservedFact = Readonly<{
  observationRef: string; anchorRef: string; processIncarnationRef: string; turnIncarnationRef: string; drivingPredecessorRunId: string
  handoffSessionFingerprint: string; projectsSessionKeyRef: string
  notices: readonly Readonly<{ noticeId: string; incarnationId: string; originPreviousRunId: string }>[]
}>
type ClaudeCliProjectsRetainedAssignedFact = Readonly<{
  assignmentRef: string; observationRef: string; runId: string; processIncarnationRef: string
}>
export type ClaudeCliProjectsRetainedClaimFact = Readonly<ClaudeCliProjectsRetainedAssignedFact & {
  claimRef: string; drivingPredecessorRunId: string; anchorRef: string; namespaceRef: string
  handoffSessionFingerprint: string; projectsSessionKeyRef: string
}>
type ClaudeCliProjectsKeptWork = Readonly<{
  anchor: ClaudeCliProjectsRetainedAnchor; processIncarnationRef: string; drivingRunId: string
  nativeTaskCount: number | null; turnPhase: "idle" | "observed" | "assigned" | "claimed" | "unknown_cleanup"; cleanupUnknown: boolean
}>
type ClaudeCliProjectsRetainedSnapshot = {
  drivingRunId: string; nativeTaskCount: number | null; turnPhase: ClaudeCliProjectsKeptWork["turnPhase"]; cleanupUnknown: boolean
  turn?: object | null; assignedRunId?: string | null; claimedTurn?: object | null; parking?: object
}
type AnchorData = { metadata: AnchorMetadata; nativeConversationId: string }
type ChildData = { anchor: ClaudeCliProjectsRetainedAnchor; sessionId: string; incarnation: string; closed: boolean
  tasks?: () => number; producer?: Producer; selection?: ClaudeCliProjectsSelectionBinding
  persistence?: ClaudeCliProjectsNativeTurnPersistencePort; persistenceCaptured?: boolean; observed?: Set<ObservationData>
  offerCaptured?: boolean; readOriginalOffer?: () => CodevalancheProjectsOriginalOffer | null
  ownedClosed?: boolean; checkingOwnedClosure?: boolean; exitDrivingRunId?: string; exitCode?: number | null }
type ObservationData = { handle: ClaudeCliProjectsRetainedObservation; data: ChildData; producer: Producer; turn: object
  identity: ProjectsNativeTurnIdentity; fact?: ClaudeCliProjectsRetainedObservedFact; durable: boolean
  settled?: Promise<ClaudeCliProjectsNativeTurnPersistenceStatus>; diagnosticTail?: Promise<void>; diagnosticRefs?: Set<string>
  assignment?: ClaudeCliProjectsRetainedAssignedFact; claim?: ClaudeCliProjectsRetainedClaimFact }
type Producer = { data: ChildData; read(): ClaudeCliProjectsRetainedSnapshot | null; turns: WeakMap<object, ObservationData>
  assignedRuns: Set<string>; retireOwned?: (runId: string) => Promise<boolean>; retiring?: Promise<boolean>; ownedClosed?: boolean }
type WorkHint = Readonly<{ workspaceId: string; conversationId: string }>
type Registry = { anchors: WeakMap<object, AnchorData>; children: WeakMap<object, ChildData>
  observations: WeakMap<object, ObservationData>; handles: WeakMap<object, ObservationData>
  diagnostics?: WeakMap<object, { observation: ObservationData; fact: ProjectsNativeTurnDiagnostic }>
  parkings?: WeakMap<object, { data: ChildData; producer: Producer; token: object; drivingRunId: string }>
  rows: Map<Producer, ClaudeCliProjectsKeptWork>; listeners: Map<symbol, (hint: WorkHint) => void> }
const CELL = Symbol.for("codevalanche.desktop.claudeCli.projectsRetainedTurn.v1")
function registry(): Registry {
  const cells = globalThis as typeof globalThis & { [CELL]?: Registry }
  return cells[CELL] ??= { anchors: new WeakMap(), children: new WeakMap(), observations: new WeakMap(), handles: new WeakMap(), rows: new Map(), listeners: new Map() }
}
const hash = (value: unknown) => createHash("sha256").update(JSON.stringify(value)).digest("hex")
const ref = (domain: string, value: unknown) => `${domain}:${hash(value)}`
const object = (value: unknown): value is object => !!value && typeof value === "object"
const opaque = () => Object.freeze(Object.defineProperty(Object.create(null), OPAQUE, { value: true })) as ClaudeCliProjectsRetainedAnchor
const id = (value: unknown): value is string => typeof value === "string" && value === value.trim() && value.length > 0 && value.length <= 1024
function readClaudeCliProjectsRetainedAnchor(anchor: unknown): AnchorMetadata | null {
  return object(anchor) ? registry().anchors.get(anchor)?.metadata ?? null : null
}

/** Called on the actual child by its session link/release, never from model arguments. */
export function bindClaudeCliProjectsRetainedAnchor(child: object, anchor: ClaudeCliProjectsRetainedAnchor, sessionId: string, tasks?: (() => number) | null,
  launch?: ClaudeCliProjectsLaunchSelection & { fingerprint: string }): void {
  if (!registry().anchors.has(anchor) || !id(sessionId)) throw new Error("projects_retained_anchor_invalid")
  let data = registry().children.get(child)
  if (data && (data.anchor !== anchor || data.sessionId !== sessionId || data.closed)) throw new Error("projects_retained_anchor_conflict")
  if (!data) {
    data = { anchor, sessionId, incarnation: ref("projects-native-process", randomUUID()), closed: false }
    registry().children.set(child, data)
    const captured = data
    const metadata = registry().anchors.get(anchor)!.metadata
    captured.selection = bindClaudeCliProjectsEffectiveSelection({ child, current: () => registry().children.get(child) === captured && !captured.closed,
      anchorRef: metadata.anchorRef, processIncarnationRef: captured.incarnation, configurationDigest: metadata.configurationDigest,
      targetSnapshotRef: metadata.targetSnapshotRef, contextManifestRef: metadata.contextManifestRef, fingerprint: launch?.fingerprint ?? "", launch })
    ;(child as { on?: (event: string, listener: (code?: unknown) => void) => unknown }).on?.("exit", (code) => {
      try { captured.exitDrivingRunId = captured.producer?.read()?.drivingRunId } catch { /* Unknown cleanup still fences the original namespace. */ }
      captured.exitDrivingRunId ??= metadata.originalRunId
      captured.exitCode = typeof code === "number" ? code : null
      captured.closed = true
      captured.tasks = undefined
      for (const observed of captured.observed ?? []) persistDiagnostic(observed, "child_exited", typeof code === "number" ? code : null)
      queueMicrotask(() => { if (captured.producer) refresh(captured.producer) })
      checkOwnedClosure(child, captured)
    })
    ;(child as { on?: (event: string, listener: () => void) => unknown }).on?.("close", () => checkOwnedClosure(child, captured))
  }
  if (tasks !== undefined) data.tasks = tasks ?? undefined
}
export function readClaudeCliProjectsRetainedChildTaskCount(child: object): number | null | undefined {
  const reader = registry().children.get(child)?.tasks
  if (!reader) return undefined
  try { const count = reader(); return Number.isSafeInteger(count) && count >= 0 ? count : null } catch { return null }
}
/** Only actual native exit or confirmed owned closure can seal a process incarnation. */
export function confirmClaudeCliProjectsRetainedChildClosed(child: object, ownedClosureConfirmed = false): void {
  const data = registry().children.get(child)
  if (!data) return
  data.closed = true
  data.tasks = undefined
  if (ownedClosureConfirmed) {
    data.ownedClosed = true
    if (data.producer) data.producer.ownedClosed = true
    for (const observed of data.observed ?? []) persistDiagnostic(observed, "owned_closed")
  } else checkOwnedClosure(child, data)
  if (data.producer) refresh(data.producer)
}
function checkOwnedClosure(child: object, data: ChildData): void {
  const reader = (child as { waitOwnedClosed?: () => Promise<boolean> }).waitOwnedClosed
  if (!data.closed || data.ownedClosed || data.checkingOwnedClosure || typeof reader !== "function") return
  data.checkingOwnedClosure = true
  // The real native adapter resolves only after owned emptiness and delivered EOF. A generic close/exit is insufficient.
  void Promise.resolve().then(() => reader.call(child)).then(result => {
    if (result === true && registry().children.get(child) === data) confirmClaudeCliProjectsRetainedChildClosed(child, true)
  }, () => {}).finally(() => { data.checkingOwnedClosure = false })
}
function hint(producer: Producer) {
  const metadata = readClaudeCliProjectsRetainedAnchor(producer.data.anchor)!
  const value = Object.freeze({ workspaceId: metadata.workspaceId, conversationId: metadata.logicalConversationId })
  for (const [token, listener] of [...registry().listeners]) {
    if (registry().listeners.get(token) !== listener) continue
    try { void Promise.resolve(listener(value)).catch(() => {}) } catch { /* Mechanical observers cannot veto native lifecycle. */ }
  }
}
function refresh(producer: Producer): void {
  let snapshot: ClaudeCliProjectsRetainedSnapshot | null
  try { snapshot = producer.read() } catch {
    snapshot = { drivingRunId: readClaudeCliProjectsRetainedAnchor(producer.data.anchor)!.originalRunId,
      nativeTaskCount: null, turnPhase: "unknown_cleanup", cleanupUnknown: true }
  }
  if (producer.data.closed) snapshot = producer.data.ownedClosed ? null : {
    drivingRunId: producer.data.exitDrivingRunId ?? readClaudeCliProjectsRetainedAnchor(producer.data.anchor)!.originalRunId,
    nativeTaskCount: null, turnPhase: "unknown_cleanup", cleanupUnknown: true }
  const old = registry().rows.get(producer)
  if (!snapshot) {
    if (producer.data.closed) producer.read = () => null
    if (registry().rows.delete(producer)) hint(producer)
    return
  }
  const validCount = Number.isSafeInteger(snapshot.nativeTaskCount) && Number(snapshot.nativeTaskCount) >= 0
  const row: ClaudeCliProjectsKeptWork = Object.freeze({ anchor: producer.data.anchor, processIncarnationRef: producer.data.incarnation,
    drivingRunId: snapshot.drivingRunId, nativeTaskCount: validCount ? snapshot.nativeTaskCount : null,
    turnPhase: snapshot.turnPhase, cleanupUnknown: snapshot.cleanupUnknown || !validCount })
  registry().rows.set(producer, row)
  if (!old || JSON.stringify(old) !== JSON.stringify(row)) hint(producer)
}

function persistDiagnostic(observed: ObservationData, reason: ProjectsNativeTurnDiagnostic["reason"], exitCode?: number | null): void {
  const port = observed.data.persistence
  if (!port) return
  const body = { observationRef: observed.identity.observationRef, processIncarnationRef: observed.identity.processIncarnationRef,
    turnIncarnationRef: observed.identity.turnIncarnationRef, reason, ...(exitCode === undefined ? {} : { exitCode }) }
  const fact = Object.freeze({ ...body, diagnosticRef: ref("projects-native-turn-diagnostic", body) }), handle = opaque() as ClaudeCliProjectsNativeTurnDiagnostic
  if (observed.diagnosticRefs?.has(fact.diagnosticRef)) return
  ;(observed.diagnosticRefs ??= new Set()).add(fact.diagnosticRef)
  ;(registry().diagnostics ??= new WeakMap()).set(handle, { observation: observed, fact })
  const write = (): void | Promise<void> => {
    if (!observed.durable) return
    try {
      const result: unknown = port.recordDiagnostic(observed.handle, handle)
      if (result !== undefined) return Promise.resolve(result).then(value => {
        if (value !== undefined) throw new Error("projects_native_turn_diagnostic_invalid")
      }).catch(() => {})
    } catch { /* An unavailable journal is not successful native work. */ }
  }
  const result = observed.durable && !observed.diagnosticTail ? write()
    : Promise.resolve(observed.diagnosticTail ?? observed.settled).then(write)
  if (result) {
    const tail = Promise.resolve(result).catch(() => {})
    observed.diagnosticTail = tail
    void tail.then(() => { if (observed.diagnosticTail === tail) observed.diagnosticTail = undefined })
  }
}

/** Native lifecycle installs this closure over its actual entry, park and turn. */
export function createClaudeCliProjectsRetainedProducer(child: object, sessionId: string, read: Producer["read"], retireOwned?: Producer["retireOwned"]) {
  const data = registry().children.get(child)
  if (!data || data.closed || data.sessionId !== sessionId) return null
  const producer: Producer = { data, read, turns: new WeakMap(), assignedRuns: new Set(), retireOwned }
  data.producer = producer
  const current = (observation: ObservationData, runId: string, claimed: boolean) => {
    if (data.closed || data.producer !== producer) return false
    const value = read()
    return !!value && !value.cleanupUnknown && (claimed ? value.turnPhase === "claimed" && value.claimedTurn === observation.turn
      && value.drivingRunId === runId : value.turnPhase === "assigned" && value.turn === observation.turn && value.assignedRunId === runId)
  }
  const capture = (token: object, nativeSessionId: unknown, afterExit = false) => {
    const snapshot = afterExit ? null : read()
    if (nativeSessionId !== data.sessionId || (afterExit ? !data.closed || data.ownedClosed || !data.persistence || !data.exitDrivingRunId
      : data.closed || snapshot?.turn !== token || snapshot.turnPhase !== "observed")) return null
    const old = producer.turns.get(token)
    if (old) return old.handle
    const metadata = readClaudeCliProjectsRetainedAnchor(data.anchor)!
    const body = { anchorRef: metadata.anchorRef, processIncarnationRef: data.incarnation, drivingPredecessorRunId: afterExit ? data.exitDrivingRunId! : snapshot!.drivingRunId,
      handoffSessionFingerprint: hashCodevalancheConversationHandoffSessionId(data.sessionId), projectsSessionKeyRef: ref("projects-native-session", data.sessionId),
      turnIncarnationRef: ref("projects-native-turn", randomUUID()) }
    const handle = opaque(), identity = Object.freeze({ ...body, observationRef: ref("projects-retained-observed", body) })
    const observed: ObservationData = { handle, data, producer, turn: token, identity, durable: false }
    producer.turns.set(token, observed); registry().handles.set(handle, observed); (data.observed ??= new Set()).add(observed)
    const persisted = Promise.withResolvers<ClaudeCliProjectsNativeTurnPersistenceStatus>()
    observed.settled = persisted.promise
    if (data.persistence) {
      const complete = (value: unknown) => {
        const receipt = value as Partial<ProjectsNativeTurnRecordedReceipt> | null
        if (receipt && typeof receipt === "object" && receipt.observationRef === identity.observationRef && receipt.processIncarnationRef === identity.processIncarnationRef
          && receipt.turnIncarnationRef === identity.turnIncarnationRef && id(receipt.obligationRef) && id(receipt.receiptRef)
          && Object.keys(receipt).length === 5 && Object.keys(receipt).every(key => ["obligationRef", "receiptRef", "observationRef", "processIncarnationRef", "turnIncarnationRef"].includes(key))) {
          observed.durable = true; persisted.resolve("recorded")
        } else persisted.resolve("failed")
      }
      try {
        const receipt = data.persistence.recordObserved(handle)
        if (receipt && typeof receipt === "object" && "then" in receipt) {
          void Promise.resolve(receipt).then(complete).catch(() => persisted.resolve("failed"))
        } else complete(receipt)
      } catch { persisted.resolve("failed") }
    } else persisted.resolve("unqualified")
    if (afterExit) persistDiagnostic(observed, "child_exited", data.exitCode ?? null)
    return handle
  }
  const attachStart = (turn: ClaudeCliHarnessTurnStart, token: object) => {
    const observed = producer.turns.get(token), snapshot = read()
    if (!observed || data.closed || snapshot?.turn !== token || snapshot.turnPhase !== "observed") return
    const notices = turn.notices.map(notice => Object.freeze({ noticeId: notice.noticeId ?? "", incarnationId: notice.incarnationId ?? "",
      originPreviousRunId: notice.origin?.previousRunId ?? "" }))
    if (notices.some(notice => !id(notice.noticeId) || !id(notice.incarnationId) || !id(notice.originPreviousRunId))
      || turn.notices.some(notice => notice.origin?.sessionId !== data.sessionId)) return
    const fact = Object.freeze({ ...observed.identity, notices: Object.freeze(notices) })
    if (observed.fact && hash(observed.fact) !== hash(fact)) return
    observed.fact ??= fact
    registry().observations.set(turn, observed)
  }
  return {
    changed: () => refresh(producer),
    settleObserved(token: object): Promise<ClaudeCliProjectsNativeTurnPersistenceStatus> {
      return producer.turns.get(token)?.settled ?? Promise.resolve(data.persistence ? "failed" : "unqualified")
    },
    captureNoticeIngress(token: object): ClaudeCliNativeNoticePort | null {
      if (!data.persistence?.captureNoticeIngress || data.closed || data.producer !== producer) return null
      try {
        const snapshot = read()
        if (snapshot?.parking !== token || !id(snapshot.drivingRunId)) return null
        const handle = opaque() as ClaudeCliProjectsRetainedParking
        ;(registry().parkings ??= new WeakMap()).set(handle, { data, producer, token, drivingRunId: snapshot.drivingRunId })
        const port = data.persistence.captureNoticeIngress(handle)
        if (port === null) return null
        if (!port || typeof port.recordNotices !== "function" || typeof port.acknowledgeNotices !== "function") {
          void Promise.resolve(port).catch(() => {}); return null
        }
        return port
      } catch { return null }
    },
    capture: (token: object, nativeSessionId: unknown) => capture(token, nativeSessionId), attachStart,
    hasPersistence: () => !!data.persistence,
    captureExited: (token: object, nativeSessionId: unknown) => capture(token, nativeSessionId, true),
    diagnostic(token: object, reason: Exclude<ProjectsNativeTurnDiagnostic["reason"], "child_exited" | "owned_closed">) {
      const observed = producer.turns.get(token)
      if (observed) persistDiagnostic(observed, reason)
    },
    observe(turn: ClaudeCliHarnessTurnStart, token: object, nativeSessionId: unknown) {
      if (capture(token, nativeSessionId)) attachStart(turn, token)
    },
    assigned(token: object, runId: string) {
      const observed = producer.turns.get(token)
      if (!observed?.fact || !id(runId) || !current(observed, runId, false)) return
      const body = { observationRef: observed.fact.observationRef, runId, processIncarnationRef: data.incarnation }
      observed.assignment ??= Object.freeze({ ...body, assignmentRef: ref("projects-retained-assigned", body) })
      if (observed.assignment.runId === runId) producer.assignedRuns.add(runId)
      refresh(producer)
    },
    claimed(token: object, runId: string): ClaudeCliProjectsRetainedClaimFact | null {
      const observed = producer.turns.get(token)
      if (!observed?.fact || !observed.assignment || observed.assignment.runId !== runId || !current(observed, runId, true)) return null
      const metadata = readClaudeCliProjectsRetainedAnchor(data.anchor)!
      const body = { ...observed.assignment, drivingPredecessorRunId: observed.fact.drivingPredecessorRunId, anchorRef: metadata.anchorRef,
        namespaceRef: metadata.namespaceRef, handoffSessionFingerprint: observed.fact.handoffSessionFingerprint, projectsSessionKeyRef: observed.fact.projectsSessionKeyRef }
      observed.claim ??= Object.freeze({ ...body, claimRef: ref("projects-retained-claimed", body) })
      refresh(producer)
      return observed.claim
    },
  }
}
