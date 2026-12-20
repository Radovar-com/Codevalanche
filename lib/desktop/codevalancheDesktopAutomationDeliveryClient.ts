import { getEnvironment } from '../config/environment.ts'
import { spawnCodevalancheBackgroundProcess } from "./platform/codevalancheBackgroundProcess.ts"
import { createHash, randomUUID } from "node:crypto"
import { access } from "node:fs/promises"
import path from "node:path"
import { codevalancheDesktopPlatform } from "./codevalancheDesktopPlatform.ts"

import {
  CODEVALANCHE_DESKTOP_AUTOMATION_DELIVERY_PROTOCOL_VERSION,
  readCodevalancheDesktopAutomationDeliveryResponse,
  type CodevalancheDesktopAutomationDeliveryLease,
  type CodevalancheDesktopAutomationDeliveryProjectionEvent,
  type CodevalancheDesktopAutomationDeliveryResult,
} from "./codevalancheDesktopAutomationDeliveryContract.ts"
import type { CodevalancheDesktopAutomation, CodevalancheDesktopAutomationRunDefinition } from "./codevalancheDesktopAutomationTypes.ts"

const CODEVALANCHE_DESKTOP_AUTOMATION_DELIVERY_HOST_BASENAME = "codevalanche-automation-delivery-host"
const CODEVALANCHE_DESKTOP_AUTOMATION_DELIVERY_STATE_DIRECTORY = "automation-delivery"
const CODEVALANCHE_DESKTOP_AUTOMATION_DELIVERY_MAX_FRAME_BYTES = 64 * 1024
const CODEVALANCHE_DESKTOP_AUTOMATION_DELIVERY_TIMEOUT_MS = 10_000

const CODEVALANCHE_DESKTOP_AUTOMATION_DELIVERY_CONFLICT_CODES = new Set([
  "active_lease_exists",
  "activation_required",
  "authority_disabled",
  "authority_identity_mismatch",
  "authority_not_found",
  "fingerprint_invalid",
  "legacy_reconciliation_required",
  "lease_expired",
  "projection_fingerprint_mismatch",
  "projection_not_found",
  "projection_regressed",
  "stale_fence",
])

export type CodevalancheDesktopAutomationDeliveryClientErrorKind = "conflict" | "unavailable"

export class CodevalancheDesktopAutomationDeliveryClientError extends Error {
  readonly kind: CodevalancheDesktopAutomationDeliveryClientErrorKind
  readonly code: string
  readonly detail: string
  /** clock_regressed only: when the authority accepts work again. */
  resumeAtMs: number | null = null

  constructor(kind: CodevalancheDesktopAutomationDeliveryClientErrorKind, code: string, detail = "") {
    super(detail
      ? `codevalanche_desktop_automation_delivery_${kind}:${code}:${detail}`
      : `codevalanche_desktop_automation_delivery_${kind}:${code}`)
    this.name = "CodevalancheDesktopAutomationDeliveryClientError"
    this.kind = kind
    this.code = code
    this.detail = detail
  }
}

export function asCodevalancheDesktopAutomationDeliveryClientError(
  error: unknown,
): CodevalancheDesktopAutomationDeliveryClientError | null {
  if (!(error instanceof Error) || error.name !== "CodevalancheDesktopAutomationDeliveryClientError") return null
  const candidate = error as Partial<CodevalancheDesktopAutomationDeliveryClientError>
  return (candidate.kind === "conflict" || candidate.kind === "unavailable")
    && typeof candidate.code === "string"
    ? error as CodevalancheDesktopAutomationDeliveryClientError
    : null
}

import type {
  ScheduleSpecV1 as CodevalancheDesktopAutomationDeliveryScheduleProjection,
  AuthorityProjectionV1 as CodevalancheDesktopAutomationDeliveryAuthorityProjection,
} from "../generated/contracts/automation-delivery/types.ts"
export type {
  ScheduleSpecV1 as CodevalancheDesktopAutomationDeliveryScheduleProjection,
  AuthorityProjectionV1 as CodevalancheDesktopAutomationDeliveryAuthorityProjection,
} from "../generated/contracts/automation-delivery/types.ts"

type AuthorityUpserted = Extract<CodevalancheDesktopAutomationDeliveryResult, { kind: "authority_upserted" }>
type AuthorityActivated = Extract<CodevalancheDesktopAutomationDeliveryResult, { kind: "authority_activated" }>
type DeliveryClaimed = Extract<CodevalancheDesktopAutomationDeliveryResult, { kind: "delivery_claimed" }>
type OccurrenceSkipped = Extract<CodevalancheDesktopAutomationDeliveryResult, { kind: "occurrence_skipped" }>
type NoDue = Extract<CodevalancheDesktopAutomationDeliveryResult, { kind: "no_due" }>
type HeartbeatAccepted = Extract<CodevalancheDesktopAutomationDeliveryResult, { kind: "heartbeat_accepted" }>
type DeliveryCompleted = Extract<CodevalancheDesktopAutomationDeliveryResult, { kind: "delivery_completed" }>
type Reconciled = Extract<CodevalancheDesktopAutomationDeliveryResult, { kind: "reconciled" }>
type ProjectionPeeked = Extract<CodevalancheDesktopAutomationDeliveryResult, { kind: "projection_peeked" }>
type ProjectionAcknowledged = Extract<CodevalancheDesktopAutomationDeliveryResult, { kind: "projection_acknowledged" }>
type CodevalancheDesktopAutomationDeliveryAuthorityRetired = Extract<CodevalancheDesktopAutomationDeliveryResult, { kind: "authority_retired" }>

export interface CodevalancheDesktopAutomationDeliveryClient {
  readonly clockDeadlines?: (input: { readonly authorityId: string }) => Promise<Extract<CodevalancheDesktopAutomationDeliveryResult, { kind: "clock_deadlines" }>>
  readonly runReferences?: (input: { readonly authorityId: string; readonly runIds: readonly string[] }) => Promise<Extract<CodevalancheDesktopAutomationDeliveryResult, { kind: "run_references" }>>
  readonly definitionReferences: (input: { readonly authorityId: string; readonly definitionFingerprints: readonly string[] }) => Promise<Extract<CodevalancheDesktopAutomationDeliveryResult, { kind: "definition_references" }>>
  readonly upsertAuthority: (input: {
    readonly projection: CodevalancheDesktopAutomationDeliveryAuthorityProjection
    readonly legacyRunningRunIds: readonly string[]
  }) => Promise<AuthorityUpserted>
  readonly activateAuthority: (input: {
    readonly authorityId: string
    readonly fingerprint: string
    readonly reconciledLegacyRunIds: readonly string[]
  }) => Promise<AuthorityActivated>
  readonly claimDue: (input: {
    readonly authorityId: string
    readonly fingerprint: string
    readonly leaseOwnerId: string
  }) => Promise<DeliveryClaimed | OccurrenceSkipped | NoDue>
  readonly claimManual: (input: {
    readonly authorityId: string
    readonly fingerprint: string
    readonly leaseOwnerId: string
    readonly manualOfRunId: string | null
  }) => Promise<DeliveryClaimed>
  readonly heartbeat: (input: {
    readonly authorityId: string
    readonly claimId: string
    readonly leaseOwnerId: string
  }) => Promise<HeartbeatAccepted>
  readonly complete: (input: {
    readonly authorityId: string
    readonly claimId: string
    readonly leaseOwnerId: string
    readonly outcome: "success" | "no_findings" | "waiting_review" | "failed" | "canceled"
  }) => Promise<DeliveryCompleted>
  readonly cancel: (input: {
    readonly authorityId: string
    readonly claimId: string
    readonly leaseOwnerId: string
  }) => Promise<DeliveryCompleted>
  readonly reconcile: () => Promise<Reconciled>
  readonly peek: (input?: { readonly workspaceRootDigests: readonly string[] }) => Promise<ProjectionPeeked>
  readonly ack: (input: { readonly projectionId: string }) => Promise<ProjectionAcknowledged>
  /**
   * Removes the entry of an automation whose definition is gone (#101). Optional:
   * a host built before the operation answers `frame_malformed`.
   */
  readonly retireAuthority?: (input: { readonly authorityId: string; readonly fingerprint: string }) => Promise<CodevalancheDesktopAutomationDeliveryAuthorityRetired>
}

export type CodevalancheDesktopAutomationDeliveryHost =
  | {
      readonly kind: "explicit"
      readonly executablePath: string
      /** Test/embedding seam; the native binary itself needs no leading arguments. */
      readonly arguments?: readonly string[]
    }
  | { readonly kind: "packaged"; readonly resourcesPath: string }
  | {
      readonly kind: "development"
      readonly repositoryRoot: string
      readonly profile?: "release" | "debug"
    }

export interface CodevalancheDesktopAutomationDeliveryClientOptions {
  readonly host: CodevalancheDesktopAutomationDeliveryHost
  readonly env?: Readonly<Record<string, string | undefined>>
  readonly timeoutMs?: number
}

type HostPlan = {
  readonly executablePath: string
  readonly arguments: readonly string[]
}

type DeliveryOperation =
  | { readonly type: "clock_deadlines"; readonly authorityId: string }
  | { readonly type: "run_references"; readonly authorityId: string; readonly runIds: readonly string[] }
  | { readonly type: "definition_references"; readonly authorityId: string; readonly definitionFingerprints: readonly string[] }
  | {
      readonly type: "upsert_authority"
      readonly mode: "disabled"
      readonly projection: CodevalancheDesktopAutomationDeliveryAuthorityProjection
      readonly legacyRunningRunIds: readonly string[]
    }
  | {
      readonly type: "activate_authority"
      readonly authorityId: string
      readonly fingerprint: string
      readonly reconciledLegacyRunIds: readonly string[]
    }
  | { readonly type: "claim_due"; readonly authorityId: string; readonly fingerprint: string; readonly leaseOwnerId: string }
  | {
      readonly type: "claim_manual"
      readonly authorityId: string
      readonly fingerprint: string
      readonly leaseOwnerId: string
      readonly manualOfRunId: string | null
    }
  | { readonly type: "heartbeat"; readonly authorityId: string; readonly claimId: string; readonly leaseOwnerId: string }
  | {
      readonly type: "complete"
      readonly authorityId: string
      readonly claimId: string
      readonly leaseOwnerId: string
      readonly outcome: "success" | "no_findings" | "waiting_review" | "failed" | "canceled"
    }
  | { readonly type: "cancel"; readonly authorityId: string; readonly claimId: string; readonly leaseOwnerId: string }
  | { readonly type: "reconcile_expired" }
  | { readonly type: "peek_projection"; readonly workspaceRootDigests?: readonly string[] }
  | { readonly type: "ack_projection"; readonly projectionId: string }
  | { readonly type: "retire_authority"; readonly authorityId: string; readonly fingerprint: string }

/**
 * One delivery authority per PC profile. Every app instance on this PC that
 * uses the same user-data directory shares this root; the native host
 * serializes them with an OS file lock (released when the process dies) and
 * a lease with owner and expiry, so one scheduled occurrence is delivered
 * once. Automations are per-PC: nothing syncs them through the account, and
 * this authority is never shared between PCs.
 */
export function resolveCodevalancheDesktopAutomationDeliveryStateRoot(
  env: Readonly<Record<string, string | undefined>> = getEnvironment(),
): string {
  const userDataDir = env.CODEVALANCHE_DESKTOP_USER_DATA_DIR?.trim() || ""
  if (!userDataDir || !path.isAbsolute(userDataDir)) {
    throw new CodevalancheDesktopAutomationDeliveryClientError(
      "unavailable",
      "state_root_unavailable",
      "CODEVALANCHE_DESKTOP_USER_DATA_DIR must be an absolute path",
    )
  }
  return path.join(/*turbopackIgnore: true*/ path.normalize(userDataDir), CODEVALANCHE_DESKTOP_AUTOMATION_DELIVERY_STATE_DIRECTORY)
}

export function resolveCodevalancheDesktopAutomationDeliveryHost(host: CodevalancheDesktopAutomationDeliveryHost, platform?: NodeJS.Platform): HostPlan {
  const binaryName = codevalancheDesktopPlatform(platform).executableName(CODEVALANCHE_DESKTOP_AUTOMATION_DELIVERY_HOST_BASENAME)
  switch (host.kind) {
    case "explicit":
      if (!path.isAbsolute(host.executablePath)) {
        throw new CodevalancheDesktopAutomationDeliveryClientError("unavailable", "host_unavailable", "host path is not absolute")
      }
      return { executablePath: path.normalize(host.executablePath), arguments: [...(host.arguments ?? [])] }
    case "packaged":
      if (!path.isAbsolute(host.resourcesPath)) {
        throw new CodevalancheDesktopAutomationDeliveryClientError("unavailable", "host_unavailable", "resources path is not absolute")
      }
      return {
        executablePath: path.join(/*turbopackIgnore: true*/ host.resourcesPath, "native", binaryName),
        arguments: [],
      }
    case "development":
      if (!path.isAbsolute(host.repositoryRoot)) {
        throw new CodevalancheDesktopAutomationDeliveryClientError("unavailable", "host_unavailable", "repository root is not absolute")
      }
      return {
        executablePath: path.join(/*turbopackIgnore: true*/ 
          host.repositoryRoot,
          "desktop",
          "native",
          "rust",
          "target",
          host.profile ?? "release",
          binaryName,
        ),
        arguments: [],
      }
  }
}

export type CodevalancheDesktopAutomationNativeDefinitionReferencesReader = CodevalancheDesktopAutomationDeliveryClient["definitionReferences"]
export type CodevalancheDesktopAutomationNativeRunReferencesReader = NonNullable<CodevalancheDesktopAutomationDeliveryClient["runReferences"]>

export function resolveCodevalancheDesktopAutomationDeliveryRuntimeHost(
  env: Readonly<Record<string, string | undefined>> = getEnvironment(),
  repositoryRoot = process.cwd(),
) {
  const resourcesPath = env.CODEVALANCHE_DESKTOP_AUTOMATION_DELIVERY_RESOURCES_PATH?.trim()
  return resourcesPath ? { kind: "packaged" as const, resourcesPath }
    : { kind: "development" as const, repositoryRoot }
}

export function buildCodevalancheDesktopAutomationDeliveryAuthorityProjection(input: {
  readonly automation: CodevalancheDesktopAutomation
  readonly timeZone: string
  readonly cooldownUntilMs?: number | null
  /** A manual Retry selects its immutable definition before native admission. */
  readonly definition?: CodevalancheDesktopAutomationRunDefinition
}): CodevalancheDesktopAutomationDeliveryAuthorityProjection {
  const workspaceRootDigest = codevalancheDesktopAutomationWorkspaceRootDigest(input.automation.workspaceRoot)
  const definition = input.definition
  if (definition && definition.automationId !== input.automation.id) throw new Error("automation_definition_identity_mismatch")
  const selected = definition ? {
    id: definition.automationId, revision: definition.revision, name: definition.name, instructions: definition.instructions,
    modelId: definition.modelId, connectionId: definition.connectionId ?? null, harnessId: definition.harnessId ?? null,
    reasoningEffort: definition.reasoningEffort ?? null, runMode: definition.runMode, trigger: definition.trigger,
    retryPolicy: definition.retryPolicy, misfirePolicy: definition.misfirePolicy,
  } : input.automation
  const definitionFingerprint = sha256(JSON.stringify({
    automationId: selected.id,
    revision: selected.revision,
    name: selected.name,
    instructions: selected.instructions,
    modelId: selected.modelId,
    connectionId: selected.connectionId,
    harnessId: selected.harnessId,
    reasoningEffort: selected.reasoningEffort,
    runMode: selected.runMode,
    trigger: selected.trigger,
    retryPolicy: selected.retryPolicy,
    misfirePolicy: selected.misfirePolicy,
  }))
  const withoutFingerprint = {
    authorityId: `adv1:${workspaceRootDigest}:${input.automation.id}`,
    automationId: input.automation.id,
    workspaceRootDigest,
    revision: input.automation.revision,
    createdAtMs: Date.parse(input.automation.createdAt),
    enabled: input.automation.enabled,
    timeZone: input.timeZone,
    schedule: buildScheduleProjection(input.automation),
    misfirePolicy: input.automation.misfirePolicy,
    retryPolicy: definition?.retryPolicy ?? input.automation.retryPolicy,
    cooldownUntilMs: input.cooldownUntilMs ?? null,
    definitionFingerprint,
  } as const
  return {
    ...withoutFingerprint,
    fingerprint: sha256(JSON.stringify(withoutFingerprint)),
  }
}

export function createCodevalancheDesktopAutomationDeliveryClient(
  options: CodevalancheDesktopAutomationDeliveryClientOptions,
): CodevalancheDesktopAutomationDeliveryClient {
  const env = options.env ?? getEnvironment()
  const host = resolveCodevalancheDesktopAutomationDeliveryHost(options.host)
  const timeoutMs = options.timeoutMs ?? CODEVALANCHE_DESKTOP_AUTOMATION_DELIVERY_TIMEOUT_MS

  const request = async <T extends CodevalancheDesktopAutomationDeliveryResult>(
    operation: DeliveryOperation,
    acceptedKinds: readonly T["kind"][],
  ): Promise<T> => {
    const requestId = `desktop-${randomUUID()}`
    const response = await runDeliveryRequest({
      host,
      stateRoot: resolveCodevalancheDesktopAutomationDeliveryStateRoot(env),
      env,
      timeoutMs,
      requestId,
      operation,
    })
    if (response.type === "refusal") {
      const refusal = new CodevalancheDesktopAutomationDeliveryClientError(
        CODEVALANCHE_DESKTOP_AUTOMATION_DELIVERY_CONFLICT_CODES.has(response.code) ? "conflict" : "unavailable",
        response.code,
      )
      refusal.resumeAtMs = response.resumeAtMs ?? null
      throw refusal
    }
    if (!(acceptedKinds as readonly string[]).includes(response.result.kind)) {
      throw new CodevalancheDesktopAutomationDeliveryClientError(
        "unavailable",
        "response_kind_unexpected",
        response.result.kind,
      )
    }
    return response.result as T
  }

  return {
    clockDeadlines: (input) => request<Extract<CodevalancheDesktopAutomationDeliveryResult, { kind: "clock_deadlines" }>>({ type: "clock_deadlines", ...input }, ["clock_deadlines"]),
    runReferences: (input) => request<Extract<CodevalancheDesktopAutomationDeliveryResult, { kind: "run_references" }>>({ type: "run_references", ...input }, ["run_references"]),
    definitionReferences: (input) => request<Extract<CodevalancheDesktopAutomationDeliveryResult, { kind: "definition_references" }>>({ type: "definition_references", ...input }, ["definition_references"]),
    upsertAuthority: (input) => request<AuthorityUpserted>({
      type: "upsert_authority",
      mode: "disabled",
      projection: input.projection,
      legacyRunningRunIds: [...input.legacyRunningRunIds],
    }, ["authority_upserted"]),
    activateAuthority: (input) => request<AuthorityActivated>({
      type: "activate_authority",
      authorityId: input.authorityId,
      fingerprint: input.fingerprint,
      reconciledLegacyRunIds: [...input.reconciledLegacyRunIds],
    }, ["authority_activated"]),
    claimDue: (input) => request<DeliveryClaimed | OccurrenceSkipped | NoDue>({
      type: "claim_due",
      ...input,
    }, ["delivery_claimed", "occurrence_skipped", "no_due"]),
    claimManual: (input) => request<DeliveryClaimed>({ type: "claim_manual", ...input }, ["delivery_claimed"]),
    heartbeat: (input) => request<HeartbeatAccepted>({ type: "heartbeat", ...input }, ["heartbeat_accepted"]),
    complete: (input) => request<DeliveryCompleted>({ type: "complete", ...input }, ["delivery_completed"]),
    cancel: (input) => request<DeliveryCompleted>({ type: "cancel", ...input }, ["delivery_completed"]),
    reconcile: () => request<Reconciled>({ type: "reconcile_expired" }, ["reconciled"]),
    peek: async (input) => {
      if (!input) return request<ProjectionPeeked>({ type: "peek_projection" }, ["projection_peeked"])
      try {
        return await request<ProjectionPeeked>({ type: "peek_projection", workspaceRootDigests: input.workspaceRootDigests }, ["projection_peeked"])
      } catch (error) {
        // Older native hosts keep their existing unscoped behavior until updated.
        if (asCodevalancheDesktopAutomationDeliveryClientError(error)?.code !== "frame_malformed") throw error
        return request<ProjectionPeeked>({ type: "peek_projection" }, ["projection_peeked"])
      }
    },
    ack: (input) => request<ProjectionAcknowledged>({ type: "ack_projection", ...input }, ["projection_acknowledged"]),
    retireAuthority: (input) => request<CodevalancheDesktopAutomationDeliveryAuthorityRetired>({
      type: "retire_authority",
      authorityId: input.authorityId,
      fingerprint: input.fingerprint,
    }, ["authority_retired"]),
  }
}

async function runDeliveryRequest(input: {
  readonly host: HostPlan
  readonly stateRoot: string
  readonly env: Readonly<Record<string, string | undefined>>
  readonly timeoutMs: number
  readonly requestId: string
  readonly operation: DeliveryOperation
}) {
  try {
    await access(/*turbopackIgnore: true*/ input.host.executablePath)
  } catch {
    throw new CodevalancheDesktopAutomationDeliveryClientError("unavailable", "host_unavailable", input.host.executablePath)
  }
  const frame = `${JSON.stringify({
    protocolVersion: CODEVALANCHE_DESKTOP_AUTOMATION_DELIVERY_PROTOCOL_VERSION,
    requestId: input.requestId,
    operation: input.operation,
  })}\n`
  if (Buffer.byteLength(frame, "utf8") > CODEVALANCHE_DESKTOP_AUTOMATION_DELIVERY_MAX_FRAME_BYTES) {
    throw new CodevalancheDesktopAutomationDeliveryClientError("unavailable", "request_frame_oversize")
  }

  return new Promise<NonNullable<ReturnType<typeof readCodevalancheDesktopAutomationDeliveryResponse>>>((resolve, reject) => {
    const child = spawnCodevalancheBackgroundProcess(
      input.host.executablePath,
      [...input.host.arguments, "--state-root", input.stateRoot],
      { env: input.env as NodeJS.ProcessEnv, stdio: ["pipe", "pipe", "pipe"] },
    )
    let settled = false
    let stdout = Buffer.alloc(0)
    let stderr = Buffer.alloc(0)
    const timer = setTimeout(() => {
      fail("host_timeout")
      child.kill()
    }, input.timeoutMs)

    function fail(code: string, detail = "") {
      if (settled) return
      settled = true
      stdout = Buffer.alloc(0)
      clearTimeout(timer)
      reject(new CodevalancheDesktopAutomationDeliveryClientError("unavailable", code, detail))
    }

    child.on("error", (error: NodeJS.ErrnoException) => {
      fail(error.code === "ENOENT" ? "host_unavailable" : "host_spawn_failed", error.message)
    })
    child.stdout.on("data", (chunk: Buffer) => {
      if (settled) return
      if (stdout.byteLength + chunk.byteLength > CODEVALANCHE_DESKTOP_AUTOMATION_DELIVERY_MAX_FRAME_BYTES) {
        fail("response_frame_oversize")
        child.kill()
        return
      }
      stdout = Buffer.concat([stdout, chunk])
    })
    child.stderr.on("data", (chunk: Buffer) => {
      if (stderr.byteLength < 4_096) stderr = Buffer.concat([stderr, chunk]).subarray(0, 4_096)
    })
    child.stdin.on("error", (error) => fail("host_write_failed", error.message))
    child.on("close", (exitCode) => {
      if (settled) return
      clearTimeout(timer)
      const source = stdout.toString("utf8")
      if (!source.endsWith("\n")) {
        fail("response_frame_malformed", stderr.toString("utf8").trim())
        return
      }
      const body = source.slice(0, -1)
      if (!body || body.includes("\n") || body.includes("\r")) {
        fail("response_frame_malformed")
        return
      }
      let raw: unknown
      try {
        raw = JSON.parse(body)
      } catch {
        fail("response_frame_malformed")
        return
      }
      const response = readCodevalancheDesktopAutomationDeliveryResponse(raw)
      if (!response) {
        fail("response_nonconforming")
        return
      }
      if (response.requestId !== input.requestId) {
        fail("response_request_mismatch")
        return
      }
      if (response.type === "result" && exitCode !== 0) {
        fail("host_exit_nonzero", String(exitCode))
        return
      }
      settled = true
      resolve(response)
    })
    child.stdin.end(frame)
  })
}

function buildScheduleProjection(
  automation: CodevalancheDesktopAutomation,
): CodevalancheDesktopAutomationDeliveryScheduleProjection | null {
  if (automation.trigger.type === "manual") return null
  const fallback = automation.trigger.preset === "hourly" ? { hour: 0, minute: 0 } : { hour: 9, minute: 0 }
  const match = /^(\d{1,2})(?::(\d{2}))?$/.exec(automation.trigger.time?.trim() || "")
  const parsed = match
    ? { hour: Number(match[1]), minute: Number(match[2] ?? "0") }
    : fallback
  return {
    preset: automation.trigger.preset,
    hour: automation.trigger.preset === "hourly" ? 0 : parsed.hour,
    minute: parsed.minute,
    weekday: automation.trigger.preset === "weekly" ? automation.trigger.weekday ?? 1 : null,
  }
}

export function codevalancheDesktopAutomationWorkspaceRootDigest(workspaceRoot: string): string {
  return sha256(normalizeWorkspaceRoot(workspaceRoot))
}

function normalizeWorkspaceRoot(workspaceRoot: string) {
  const normalized = path.resolve(/*turbopackIgnore: true*/ workspaceRoot).replace(/\\/g, "/")
  return process.platform === "win32"
    ? normalized.replace(/^([A-Z]):/u, (_, drive: string) => `${drive.toLowerCase()}:`)
    : normalized
}

function sha256(value: string) {
  return createHash("sha256").update(value).digest("hex")
}

export type {
  CodevalancheDesktopAutomationDeliveryLease,
  CodevalancheDesktopAutomationDeliveryProjectionEvent,
}
