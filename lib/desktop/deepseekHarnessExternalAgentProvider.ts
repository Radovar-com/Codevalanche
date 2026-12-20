import { readGithubTaskModelPrompt } from "../codevalanche/workspace/git/githubTaskInput.ts"
import { formatCodevalancheAgentExecutionRefusal as connectionExecutionMessage } from "../agent/codevalancheAgentErrorPresentation.ts"
import { readCodevalancheConversationHandoffPrompt, markCodevalancheConversationHandoffAccepted } from "./chat/codevalancheConversationHandoff.ts"
import { createCodevalancheHarnessEnvironment, overlayCodevalancheHarnessEnvironment } from "./codevalancheHarnessEnvironmentPolicy.ts"
import { captureCodevalancheDesktopManagedConnectionRunGuard } from "./codevalancheDesktopManagedConnectionConfigurationRunGuard.ts"
/**
 * deepseekHarnessExternalAgentProvider.ts
 *
 * Codevalanche Desktop external-agent executor for the PINNED DeepSeek Harness
 * (`dsh`, developer preview dsh-v0.1.0-rc.7, commit
 * 99f6f02fecdb7dff40c3fbc9470f5907c29f74ca), hosted through its
 * Agent Client Protocol server — JSON-RPC over the child's stdio.
 *
 * WHY ACP AND NOT A CLI FLAG. rc.7 ships a Web UI app and an automation-only
 * ACP server; it has no headless one-shot CLI turn. The ACP contract
 * (`initialize` → `session/new` → `session/prompt`, with `session/update`
 * carrying committed assistant messages and `session/request_permission`
 * carrying the harness's own tool-approval questions) is the ONLY documented
 * programmatic entry, so it is the one Codevalanche drives. Proven live against
 * Codevalanche's loopback facade on 2026-08-18: `end_turn` plus a tool-call round
 * trip that read a workspace file through the harness's own tools.
 *
 * PARITY-OR-COPY. Codevalanche hosts; it does not re-implement. The harness owns
 * its loop, its tools, its prompts and its permission questions. Codevalanche owns
 * exactly four things: WHICH model route the harness may use (a hand-declared
 * pi-ai profile pointed at the loopback facade), WHICH workspace the session
 * runs in, WHICH permission mode is projected onto the harness's own sandbox
 * policy, and WHETHER a permission request is answered allow/reject — the
 * authority boundary, never a behavioral filter over the harness.
 *
 * ZERO EGRESS BY CONSTRUCTION. The composed route names Codevalanche's loopback
 * base URL; the credential travels as an env REFERENCE the harness resolves
 * per request, never written into the composition file.
 */

import path from "node:path"
import { existsSync, readFileSync } from "node:fs"
import { homedir } from "node:os"
import { createHash, randomUUID } from "node:crypto"
import { execFileSync } from "node:child_process"
import { StringDecoder } from "node:string_decoder"
import { createExternalAgentDiagnosticTail, redactExternalAgentDiagnosticText } from "../agent/codevalancheAgentExternalAgentRunHelpers.ts"
import { watchCodevalancheAgentRunAnsweredAtStop } from "../../compat/motor-node/retained-claude/lib/agent/codevalancheAgentAnsweredStop.ts"

import { waitForCodevalancheDesktopNativeApproval } from "./codevalancheDesktopNativeApprovalBridge.ts"
import { projectCodevalancheHarnessSemanticEvent } from "./codevalancheDesktopHarnessSemanticEvent.ts"
import type { CodevalancheCodexCliAbortControllerRegistrar } from "./codexCliProviderContracts.ts"
import {
  normalizeCodevalancheAgentExternalAgentInput,
  redactExternalAgentText,
  type CodevalancheAgentExternalAgentCapabilityManifest,
  type CodevalancheAgentExternalAgentChildProcessLike,
  type CodevalancheAgentExternalAgentRunOutput,
} from "../agent/codevalancheAgentExternalAgentRun.ts"
import type { CodevalancheAgentProviderRequest } from "../agent/codevalancheAgentPlatformKernel.ts"
import type {
  CodevalancheAgentProviderExecutor,
  CodevalancheAgentRunOwnerStreamEmitter,
} from "../agent/codevalancheAgentRunOwner.ts"
import { enforceCodevalancheDesktopExternalSecretAuthority } from "./codevalancheDesktopExternalSecretAuthority.ts"
import { findCodevalancheHarness } from "../ai/codevalancheHarnessRegistry.ts"
import {
  acquireCodevalancheLocalEngineModel,
  type CodevalancheLocalEngineModelReadyWaitDependencies,
} from "./local-models/codevalancheDesktopLocalEngineModelReadyWait.ts"
import { resolveCodevalancheLocalRuntimeModel } from "./codevalancheDesktopLocalRuntimeModelResolution.ts"

const CODEVALANCHE_DESKTOP_DEEPSEEK_HARNESS_PROVIDER_ID = "deepseek-harness"

/** Credential REFERENCE the composition names; the value rides the child env. */
export const DEEPSEEK_HARNESS_ENGINE_TOKEN_ENV = "DSH_MODEL_API_KEY"

type DeepseekHarnessSpawn = (
  command: string,
  args: readonly string[],
  options: { cwd: string; env: Record<string, string> },
) => CodevalancheAgentExternalAgentChildProcessLike

type DeepseekHarnessLocalEngineLaunch =
  | { readonly ok: true; readonly baseUrl: string; readonly token: string }
  | { readonly ok: false; readonly code: string; readonly message: string }

/**
 * Where the pinned harness lives and how to boot its ACP server. Absent or
 * unbuilt ⇒ a typed refusal; nothing is guessed and no other harness is
 * silently started instead.
 */
export type CodevalancheDesktopDeepseekHarnessEntry = {
  readonly harnessRoot: string
  readonly acpBinPath: string
  readonly loaderPath: string
  readonly compositionPath: string
  readonly closureManifestPath: string
}

export const CODEVALANCHE_DEEPSEEK_HARNESS_CLOSURE_SCHEMA = "codevalanche.deepseek-harness.executable-closure@1"
const CODEVALANCHE_DEEPSEEK_HARNESS_CLOSURE_MANIFEST = "codevalanche-deepseek-harness-executable-closure.json"
/** Reviewed source trust root. No macOS/Windows closure is pinned on this Mac. */
export const CODEVALANCHE_DEEPSEEK_HARNESS_CLOSURE_MANIFEST_SHA256: Readonly<Partial<Record<NodeJS.Platform, string>>> = {
  darwin: undefined,
  win32: undefined,
}

function sha256Hex(bytes: Uint8Array): string {
  return createHash("sha256").update(bytes).digest("hex")
}

export function verifyCodevalancheDesktopDeepseekHarnessExecutableClosure(input: {
  readonly entry: Pick<CodevalancheDesktopDeepseekHarnessEntry, "harnessRoot" | "loaderPath" | "closureManifestPath">
  readonly expectedCommit: string
  readonly expectedManifestSha256: string | null
}): boolean {
  try {
    const manifestBytes = readFileSync(input.entry.closureManifestPath)
    if (!input.expectedManifestSha256 || sha256Hex(manifestBytes) !== input.expectedManifestSha256) return false
    const manifest = JSON.parse(manifestBytes.toString("utf8")) as {
      schema?: unknown; commit?: unknown; files?: unknown
    }
    const files = manifest.files
    if (!files || typeof files !== "object" || Array.isArray(files)) return false
    const loaderRelative = path.relative(input.entry.harnessRoot, input.entry.loaderPath).split(path.sep).join("/")
    const declared = (files as Record<string, unknown>)[loaderRelative]
    if (manifest.schema !== CODEVALANCHE_DEEPSEEK_HARNESS_CLOSURE_SCHEMA || manifest.commit !== input.expectedCommit) return false
    if (typeof declared !== "string" || !/^[0-9a-f]{64}$/u.test(declared)) return false
    if (Object.keys(files).length !== 1) return false
    return sha256Hex(readFileSync(input.entry.loaderPath)) === declared
  } catch {
    return false
  }
}

export type CodevalancheDesktopDeepseekHarnessCheckoutAttestation = {
  readonly commit: string
  readonly clean: boolean
}

export function inspectCodevalancheDesktopDeepseekHarnessCheckout(
  harnessRoot: string,
): CodevalancheDesktopDeepseekHarnessCheckoutAttestation | null {
  try {
    const readCheckout = (args: readonly string[]) => execFileSync("git", ["-C", harnessRoot, ...args], {
      encoding: "utf8",
      stdio: ["ignore", "pipe", "ignore"],
    })
    const commit = readCheckout(["rev-parse", "HEAD"]).trim()
    // Provisioning writes this metadata beside the checkout. Its bytes are
    // verified against the reviewed digest separately; it is not upstream
    // source, and must not make every freshly provisioned checkout dirty.
    const status = readCheckout(["status", "--porcelain", "--untracked-files=all", "--", ".",
      `:(top,exclude)${CODEVALANCHE_DEEPSEEK_HARNESS_CLOSURE_MANIFEST}`])
    return commit.length > 0 ? { commit, clean: status.trim().length === 0 } : null
  } catch {
    return null
  }
}

export function resolveCodevalancheDesktopDeepseekHarnessEntry(input: {
  readonly repoRoot: string
  readonly exists?: (candidate: string) => boolean
  /** Injectable so the exact checkout identity can be tested without spawning Git. */
  readonly inspectCheckout?: (
    harnessRoot: string,
  ) => CodevalancheDesktopDeepseekHarnessCheckoutAttestation | null
  readonly verifyClosure?: (
    entry: Pick<CodevalancheDesktopDeepseekHarnessEntry, "harnessRoot" | "loaderPath" | "closureManifestPath">,
    expectedCommit: string,
  ) => boolean
}): CodevalancheDesktopDeepseekHarnessEntry | null {
  const fileExists = input.exists ?? existsSync
  const harnessRoot = path.join(/*turbopackIgnore: true*/ input.repoRoot, "desktop", "harnesses", "deepseek-harness")
  const acpBinPath = path.join(/*turbopackIgnore: true*/ harnessRoot, "packages", "examples", "acp-demo", "src", "bin.ts")
  const loaderPath = path.join(/*turbopackIgnore: true*/ harnessRoot, "node_modules", "tsx", "dist", "loader.mjs")
  const compositionPath = path.join(/*turbopackIgnore: true*/ 
    input.repoRoot, "desktop", "harnesses", "codevalanche-deepseek-acp.cordis.yml",
  )
  const closureManifestPath = path.join(/*turbopackIgnore: true*/ harnessRoot, CODEVALANCHE_DEEPSEEK_HARNESS_CLOSURE_MANIFEST)
  if (!fileExists(acpBinPath) || !fileExists(loaderPath) || !fileExists(compositionPath)) return null
  const expectedCommit = findCodevalancheHarness("deepseek-harness")?.upstreamPin?.commit
  if (!expectedCommit) return null
  const attestation = (input.inspectCheckout ?? inspectCodevalancheDesktopDeepseekHarnessCheckout)(harnessRoot)
  // The ACP source is tracked by the exact upstream Git commit, and `clean`
  // rejects a moved or locally modified checkout. A path-shaped directory with
  // the right filenames is not the pinned harness Codevalanche agreed to host.
  if (!attestation || attestation.clean !== true || attestation.commit !== expectedCommit) return null
  const entry = { harnessRoot, acpBinPath, loaderPath, compositionPath, closureManifestPath }
  if (!(input.verifyClosure ?? ((candidate, commit) =>
    verifyCodevalancheDesktopDeepseekHarnessExecutableClosure({ entry: candidate, expectedCommit: commit,
      expectedManifestSha256: CODEVALANCHE_DEEPSEEK_HARNESS_CLOSURE_MANIFEST_SHA256[process.platform] ?? null })))(entry, expectedCommit)) {
    return null
  }
  return entry
}

/**
 * The DRIVER-LOCAL model tag for a Codevalanche-SERVED selection, byte-for-byte.
 * Only ids the loopback facade actually serves resolve; a cloud or foreign
 * local id names a different server than the composition points at and is
 * refused rather than rerouted.
 */
export function resolveDeepseekHarnessLocalModelTag(selectedModelId: string | undefined): string | null {
  const trimmed = (selectedModelId || "").trim()
  for (const prefix of ["creator-local:", "grok-build:"]) {
    if (trimmed.startsWith(prefix)) {
      const tag = trimmed.slice(prefix.length).trim()
      return tag.length > 0 ? tag : null
    }
  }
  return null
}

/**
 * The child environment: OS basics plus the four values Codevalanche owns. The
 * FULL parent environment is never spread into a hosted harness.
 */
export function createSafeCodevalancheDesktopDeepseekHarnessChildEnv(input: {
  readonly env: Record<string, string | undefined>
  readonly workspaceRoot: string
  readonly sessionsRoot: string
  readonly engineBaseUrl: string
  readonly engineToken: string
  readonly engineModelTag: string
  readonly permissionMode: string
  readonly platform?: NodeJS.Platform
}): Record<string, string> {
  const platform = input.platform ?? process.platform
  const passthrough = createCodevalancheHarnessEnvironment({ harness: "deepseek-harness", source: input.env, platform })
  // The values the app owns replace any ambient case alias (Windows names are
  // case-insensitive), so the child never sees two spellings of one name.
  return overlayCodevalancheHarnessEnvironment(passthrough, {
    [DEEPSEEK_HARNESS_ENGINE_TOKEN_ENV]: input.engineToken,
    DSH_MODEL_BASE_URL: input.engineBaseUrl,
    DSH_MODEL_ID: input.engineModelTag,
    DSH_WORKSPACE_ROOT: input.workspaceRoot,
    DSH_SESSIONS_ROOT: input.sessionsRoot,
    DSH_PERMISSION_MODE: input.permissionMode,
  }, platform) as Record<string, string>
}

/**
 * Codevalanche's permission mode → the harness's own sandbox-policy vocabulary.
 * `danger-full-access` is reached ONLY by an authorized Full request; every
 * other mode contains the harness to the session workspace.
 */
export function projectDeepseekHarnessPermissionMode(mode: string | undefined): {
  readonly dshPermissionMode: "read-only" | "workspace-write" | "danger-full-access"
} {
  // NO `answerPermissionRequests`. The retired provider returned a static
  // "allow"/"reject" here and answered `session/request_permission` from it, so
  // an edit-mode run auto-approved every tool call the harness raised — on the
  // one path where the model is untrusted local weights. That field survived
  // the restore as a vestige consumed by nothing. Removing it is the point:
  // the mode selects the harness's own SANDBOX POLICY, and it never decides a
  // permission question. Questions go to the user through the native approval
  // contract, one at a time.
  if (mode === "full") return { dshPermissionMode: "danger-full-access" }
  if (mode === "edit" || mode === "auto") return { dshPermissionMode: "workspace-write" }
  return { dshPermissionMode: "read-only" }
}

type JsonRpcFrame = {
  id?: number | string
  method?: string
  params?: Record<string, unknown>
  result?: unknown
  error?: { code?: number; message?: string }
}

/**
 * Minimal ACP client over the child's stdio. Newline-delimited JSON-RPC:
 * stdout carries protocol frames only (the composition mounts no stdout
 * logger), so a non-JSON line is diagnostics and is ignored rather than
 * parsed as protocol.
 */
export type DeepseekHarnessPermissionQuestion = {
  /** The harness's own tool-call title, verbatim. Codevalanche never rewrites it. */
  readonly title: string
  readonly method: string
  readonly scope: "fs.write" | "terminal.exec" | "remote.execute"
  /** The harness's own tool input, redacted, so the approval shows the act. */
  readonly commandPreview?: string
}

/** What Codevalanche may answer. Deliberately the native decision vocabulary. */
export type DeepseekHarnessPermissionDecision = "allow_once" | "allow_session" | "deny"

export function createDeepseekHarnessAcpClient(input: {
  readonly write: (line: string) => void
  readonly onAssistantText: (text: string) => void
  /**
   * 11 Oct 2026: the harness's own tool calls (`session/update` `tool_call` and
   * `tool_call_update`), verbatim, so the run's steps can show them.
   */
  readonly onToolCall?: (params: Record<string, unknown>) => void
  /**
   * Answers ONE of the harness's own permission questions.
   *
   * This replaces a static "allow" / "reject" derived from the permission mode.
   * That older shape meant the user was never asked: an edit-mode run
   * auto-approved every tool call the harness raised, on the one path where the
   * model is untrusted local weights. The mode still sets the harness's sandbox
   * policy — it just no longer pre-answers the questions that policy raises.
   */
  readonly resolvePermission: (
    question: DeepseekHarnessPermissionQuestion,
  ) => Promise<DeepseekHarnessPermissionDecision>
}) {
  const pending = new Map<number, {
    resolve: (value: unknown) => void
    reject: (error: Error) => void
    timer: ReturnType<typeof setTimeout> | null
  }>()
  let nextId = 1
  let buffer = ""
  const assistantText: string[] = []
  let permissionRequests = 0

  const send = (frame: Record<string, unknown>) => input.write(`${JSON.stringify(frame)}\n`)

  // Lot G — G2 (REL-25): a call may carry its own deadline. An unanswered
  // call used to wait for the child's "exit", which the owned-process wrapper
  // does not always emit.
  const call = (method: string, params: Record<string, unknown>, options: { timeoutMs?: number } = {}) =>
    new Promise<unknown>((resolve, reject) => {
      const id = nextId++
      const timer = options.timeoutMs && options.timeoutMs > 0
        ? setTimeout(() => {
          if (!pending.delete(id)) return
          reject(new Error(`deepseek_harness_rpc_timeout:${method}`))
        }, options.timeoutMs)
        : null
      pending.set(id, { resolve, reject, timer })
      send({ jsonrpc: "2.0", id, method, params })
    })

  const acceptChunk = (chunk: string) => {
    buffer += chunk
    let index: number
    while ((index = buffer.indexOf("\n")) >= 0) {
      const line = buffer.slice(0, index).trim()
      buffer = buffer.slice(index + 1)
      if (!line) continue
      let frame: JsonRpcFrame
      try {
        frame = JSON.parse(line) as JsonRpcFrame
      } catch {
        continue
      }
      if (typeof frame.id === "number" && (frame.result !== undefined || frame.error !== undefined)) {
        const entry = pending.get(frame.id)
        if (!entry) continue
        pending.delete(frame.id)
        if (entry.timer) clearTimeout(entry.timer) // Lot G — G2 (REL-25)
        if (frame.error) entry.reject(new Error(redactExternalAgentDiagnosticText(`${frame.error.message ?? "acp_error"}`)))
        else entry.resolve(frame.result)
        continue
      }
      if (frame.method === "session/update") {
        const update = (frame.params?.update ?? null) as { sessionUpdate?: unknown; content?: { text?: string } } | null
        if (update?.sessionUpdate === "tool_call" || update?.sessionUpdate === "tool_call_update") {
          input.onToolCall?.(frame.params as Record<string, unknown>)
          continue
        }
        const text = typeof update?.content?.text === "string" ? update.content.text : ""
        if (text) {
          assistantText.push(text)
          input.onAssistantText(text)
        }
        continue
      }
      if (frame.method === "session/request_permission" && frame.id !== undefined) {
        // Codevalanche answers the harness's OWN question. It never rewrites the
        // question and never injects behavior — but the answer comes from a real
        // decision now, not from the permission mode.
        permissionRequests += 1
        const frameId = frame.id
        const options = (frame.params?.options ?? []) as Array<{ optionId?: string; kind?: string }>
        const toolCall = (frame.params?.toolCall ?? null) as
          | { title?: unknown; kind?: unknown; rawInput?: unknown; locations?: unknown }
          | null
        const commandPreview = readDeepseekHarnessCommandPreview(toolCall)
        const question: DeepseekHarnessPermissionQuestion = {
          title: typeof toolCall?.title === "string" ? toolCall.title : "Use a tool",
          method: typeof toolCall?.kind === "string" ? toolCall.kind : "unknown",
          scope: resolveDeepseekHarnessPermissionScope(toolCall?.kind),
          // What the user is actually approving. A dialog that says only "Use a
          // tool" is a rubber stamp, not a decision — ACP carries the concrete
          // input and the paths, so they are relayed rather than summarised.
          ...(commandPreview ? { commandPreview } : {}),
        }
        // Deliberately not awaited inline: the ACP reader must keep draining
        // stdout while the user decides, or a harness that streams anything
        // during the prompt would deadlock behind its own approval.
        void (async () => {
          let decision: DeepseekHarnessPermissionDecision
          try {
            decision = await input.resolvePermission(question)
          } catch {
            // A cancelled or failed approval is a refusal, never an allow, and
            // the harness must be told rather than left waiting on a frame that
            // never comes.
            decision = "deny"
          }
          send({
            jsonrpc: "2.0",
            id: frameId,
            result: buildDeepseekHarnessPermissionOutcome(decision, options),
          })
        })()
      }
    }
  }

  const failAll = (error: Error) => {
    for (const [, entry] of pending) {
      if (entry.timer) clearTimeout(entry.timer) // Lot G — G2 (REL-25)
      entry.reject(error)
    }
    pending.clear()
  }

  return {
    acceptChunk,
    failAll,
    call,
    getAssistantText: () => assistantText.join(""),
    getPermissionRequestCount: () => permissionRequests,
  }
}

/**
 * The harness names its tool kinds; Codevalanche maps them onto the closed approval
 * scope set the native contract uses. An unrecognised kind maps to the most
 * restrictive scope Codevalanche has for "the harness wants to act", never to none.
 */
function resolveDeepseekHarnessPermissionScope(
  kind: unknown,
): DeepseekHarnessPermissionQuestion["scope"] {
  const name = typeof kind === "string" ? kind.toLowerCase() : ""
  if (name === "edit" || name === "write" || name === "delete" || name === "move") return "fs.write"
  if (name === "execute" || name === "bash" || name === "shell" || name === "terminal") return "terminal.exec"
  return "remote.execute"
}

/**
 * Turn one decision into the harness's OWN option id.
 *
 * `allow_session` degrades to a single allow on purpose. A standing grant is not
 * Codevalanche's to hand a harness mid-run from this path: the question was asked once
 * and answered once. Selecting an `allow_always` option here would convert one
 * decision into a policy the user never made.
 *
 * #56 (owner, 11 Oct 2026): "allow always" is a harness's OWN always-answer,
 * where it offers one (Claude Code, Codex, ZCode). The pinned DeepSeek Harness
 * offers none: its ACP bridge asks with `allow-once` / `reject-once` only and
 * "never infers a durable grant" (desktop/harnesses/deepseek-harness/packages/
 * acp/acp/src/index.ts). So its card has no third answer, and a phone's
 * allow-always is the single allow this harness can honour.
 */
function buildDeepseekHarnessPermissionOutcome(
  decision: DeepseekHarnessPermissionDecision,
  options: ReadonlyArray<{ optionId?: string; kind?: string }>,
): Record<string, unknown> {
  const match = (pattern: RegExp) =>
    options.find((option) => pattern.test(`${option.optionId ?? ""} ${option.kind ?? ""}`))

  if (decision === "deny") {
    // Prefer a one-time refusal; a standing refusal is still a refusal, so
    // falling back to it is safe in a way the allow side is not.
    const rejected = match(/reject[_-]?once|deny[_-]?once/i) ?? match(/reject|deny/i)
    return rejected?.optionId
      ? { outcome: { outcome: "selected", optionId: rejected.optionId } }
      : { outcome: { outcome: "cancelled" } }
  }

  // ONE-TIME ONLY, and deliberately with no fallback to a broader option.
  //
  // ACP offers `allow_always` alongside `allow_once`. Matching loosely on
  // /allow/ would select `allow_always` whenever a harness omitted the one-time
  // option — turning a single Allow once into a standing grant for the rest of
  // the session, from a decision the user never made. There is no safe widening
  // here, so when the harness offers no one-time allow, Codevalanche answers
  // `cancelled`: the harness keeps its own default, and nothing was granted.
  const allowedOnce = match(/allow[_-]?once/i) ?? match(/^\s*allow\s*$/i)
  return allowedOnce?.optionId
    ? { outcome: { outcome: "selected", optionId: allowedOnce.optionId } }
    : { outcome: { outcome: "cancelled" } }
}

/**
 * Where dsh session state lives. Same precedence the codex thread store uses:
 * an explicit override, else Electron userData, else the platform data dir.
 */
function resolveDeepseekHarnessSessionsRoot(env: Record<string, string | undefined>): string {
  const explicit = env.CODEVALANCHE_DESKTOP_DEEPSEEK_HARNESS_SESSIONS_PATH?.trim()
  if (explicit) return path.resolve(explicit)
  const userData = env.CODEVALANCHE_DESKTOP_USER_DATA_DIR?.trim()
  if (userData) return path.join(path.resolve(userData), "dsh-sessions")
  const localAppData = env.LOCALAPPDATA?.trim() || env.APPDATA?.trim()
  if (localAppData) return path.join(path.resolve(localAppData), "CodevalancheDesktop", "dsh-sessions")
  const home = env.HOME?.trim() || env.USERPROFILE?.trim() || homedir()
  return path.join(path.resolve(home), ".creator-desktop", "dsh-sessions")
}

/**
 * The concrete thing the harness wants to do, taken from the ACP tool call.
 *
 * `rawInput` carries the tool's arguments and `locations` the paths it will
 * touch; both are the harness's own words. They are redacted like every other
 * external-agent text before they can reach a UI, and truncated so one enormous
 * argument cannot push the actual decision off the screen. The bound is the one
 * the Claude Code and ZCode approval cards use (2,000 characters).
 */
const DEEPSEEK_HARNESS_COMMAND_PREVIEW_LIMIT = 2_000
function readDeepseekHarnessCommandPreview(
  toolCall: { rawInput?: unknown; locations?: unknown } | null,
): string | undefined {
  if (!toolCall) return undefined
  const parts: string[] = []
  const rawInput = toolCall.rawInput
  if (typeof rawInput === "string" && rawInput.trim()) {
    parts.push(rawInput.trim())
  } else if (rawInput && typeof rawInput === "object") {
    try {
      parts.push(JSON.stringify(rawInput))
    } catch {
      // A cyclic or unserialisable input tells the user nothing; the title and
      // the locations still do.
    }
  }
  if (Array.isArray(toolCall.locations)) {
    const paths = toolCall.locations
      .map((entry) => (entry && typeof entry === "object" ? (entry as { path?: unknown }).path : entry))
      .filter((value): value is string => typeof value === "string" && value.trim().length > 0)
    if (paths.length > 0) parts.push(paths.join(", "))
  }
  if (parts.length === 0) return undefined
  const preview = redactExternalAgentText(parts.join(" — "))
  return preview.slice(0, DEEPSEEK_HARNESS_COMMAND_PREVIEW_LIMIT)
}

export type CodevalancheDesktopDeepseekHarnessProviderInput = {
  readonly id: string
  readonly transport: CodevalancheAgentProviderExecutor["transport"]
  readonly env: Record<string, string | undefined>
  readonly repoRoot: string
  readonly nodeExecutable?: string
  readonly timeoutMs?: number
  readonly directSpawn?: DeepseekHarnessSpawn
  readonly createOwnedProcess?: import("./codevalancheDesktopCodexCliAppServerProcess.ts").CodevalancheOwnedCliProcessFactory
  readonly resolveLocalEngineLaunch: () => Promise<DeepseekHarnessLocalEngineLaunch>
  /**
   * The ONE local-model acquisition (H06). The launch above proves only that
   * the control plane answers and hands out a token; it says nothing about
   * whether this model's weights are loaded. Spawning against a model still
   * mid-load is the 20260903 "Run failed 0s" defect, which the Claude and Codex
   * loopback routes fixed and this one did not — and re-checking readiness here
   * would have been a fourth acquisition, which is the split H06 names. So this
   * route joins the same operation: one load, one progress channel, and
   * abandoning this run's wait never stops a load another run depends on.
   */
  readonly acquireLocalEngineModel?: typeof acquireCodevalancheLocalEngineModel
  readonly localEngineModelReadyWaitDeps?: CodevalancheLocalEngineModelReadyWaitDependencies
  readonly resolveEntry?: typeof resolveCodevalancheDesktopDeepseekHarnessEntry
  /**
   * Registers this run's cancel controller, exactly as the Codex provider does.
   * Without it Stop could not reach a harness that is blocked waiting for an
   * approval decision — the run would report cancelled while the child lived on.
   */
  readonly registerAbortController?: CodevalancheCodexCliAbortControllerRegistrar
  /** Whether the person's Stop is recorded for the run (the answered-at-Stop rule, `codevalancheAgentAnsweredStop.ts`). */
  readonly isRunStopRequested?: (runId: string) => boolean
  /**
   * Lot G — G2 (REL-25): the deadline for each handshake call (initialize,
   * session/new). The turn itself (session/prompt) has none: a local model may
   * legitimately take many minutes, and Stop now ends it.
   */
  readonly acpHandshakeTimeoutMs?: number
}

const DEEPSEEK_HARNESS_ACP_HANDSHAKE_TIMEOUT_MS = 120_000

export function createCodevalancheDesktopDeepseekHarnessExternalAgentProvider(
  input: CodevalancheDesktopDeepseekHarnessProviderInput,
): CodevalancheAgentProviderExecutor {
  async function executeStreaming(
    request: CodevalancheAgentProviderRequest,
    emit: CodevalancheAgentRunOwnerStreamEmitter,
    options?: { readonly approvalsReachAHuman?: boolean },
  ) {
    // Whether an approval this run raises can actually be SEEN. The streaming
    // path surfaces `approvalRequested` to the UI and the companion; the
    // non-streaming `execute()` path has nowhere to put it.
    const approvalsReachAHuman = options?.approvalsReachAHuman !== false
    const runInput = normalizeCodevalancheAgentExternalAgentInput(request.input)
    let flushDiagnosticStderr = () => {}
    const fail = (code: string, message: string, started = false) => {
      flushDiagnosticStderr()
      if (started) emit.exited(1)
      return { ok: false as const, error: { code: redactExternalAgentDiagnosticText(code), message: redactExternalAgentDiagnosticText(message) } }
    }

    const secretAuthorityFailure = enforceCodevalancheDesktopExternalSecretAuthority(input.env as Record<string, string>)
    if (secretAuthorityFailure) return secretAuthorityFailure

    const modelTag = resolveDeepseekHarnessLocalModelTag(runInput.selectedModelId)
    if (!modelTag) {
      return fail(
        "local_harness_engine_only",
        "The DeepSeek Harness executes only Codevalanche-served local models (creator-local / grok-build ids), byte-for-byte.",
      )
    }
    const managedGuard = captureCodevalancheDesktopManagedConnectionRunGuard(input.env, "creator-local")
    if (!managedGuard.canDispatchNewPrompt()) return fail("managed_connection_new_run_unavailable", connectionExecutionMessage("managed_connection_new_run_unavailable"))
    // Added folders (the composer's Add folder). ACP's one native field for
    // them, `session/new` `additionalDirectories`, is refused by the pinned
    // harness ("additionalDirectories is not supported",
    // packages/acp/acp/src/index.ts), so the task is refused here, visibly, as
    // ZCode refuses it, instead of running without the folders it was given.
    if (runInput.executionContext?.additionalFolderPaths.length) {
      return fail(
        "deepseek_harness_execution_context_unsupported",
        "The pinned DeepSeek Harness refuses extra workspace directories (ACP additionalDirectories), so a task with added folders cannot run on it.",
      )
    }

    const entry = (input.resolveEntry ?? resolveCodevalancheDesktopDeepseekHarnessEntry)({ repoRoot: input.repoRoot })
    if (!entry) {
      return fail(
        "deepseek_harness_unavailable",
        "The pinned DeepSeek Harness is not present or not built in this installation; the run is refused rather than rerouted to another harness.",
      )
    }
    const expectedCommit = findCodevalancheHarness("deepseek-harness")?.upstreamPin?.commit
    if (entry.closureManifestPath && (!expectedCommit || !verifyCodevalancheDesktopDeepseekHarnessExecutableClosure({ entry, expectedCommit,
      expectedManifestSha256: CODEVALANCHE_DEEPSEEK_HARNESS_CLOSURE_MANIFEST_SHA256[process.platform] ?? null }))) {
      return fail(
        "deepseek_harness_unavailable",
        "The pinned DeepSeek Harness executable closure no longer matches its provisioned manifest; the run is refused rather than executing altered dependency bytes.",
      )
    }

    const permission = projectDeepseekHarnessPermissionMode(request.policyContext?.permissionMode)

    const launch = await input.resolveLocalEngineLaunch()
    if (!launch.ok) return fail(launch.code, launch.message)

    const runId = request.runId ?? ""
    const runController = new AbortController()
    const unregisterRunController = runId
      ? input.registerAbortController?.(runId, runController)
      : undefined
    const releaseRunController = () => {
      if (typeof unregisterRunController === "function") unregisterRunController()
    }
    // #53, the same rule as every harness: a person's Stop that lands after
    // the `session/prompt` answer (this ACP turn's terminal event) keeps it,
    // and the run owner is told so in the abort's own tick.
    let answerComplete = false
    watchCodevalancheAgentRunAnsweredAtStop({ runId, signal: runController.signal, hasAnswer: () => answerComplete,
      isStopRequested: () => Boolean(runId) && input.isRunStopRequested?.(runId) === true })

    // H06 — the weights, through the one acquisition. Registered for Stop
    // FIRST, so a load this run is waiting on can be abandoned by the user
    // exactly like any other part of the turn; abandoning it never stops the
    // load, which may be shared with another run.
    //
    // The bare engine tag is what the catalog and the imported-model registry
    // both answer to, so a `grok-build:` id resolves here the same way a
    // `creator-local:` one does.
    const runtimeModel = resolveCodevalancheLocalRuntimeModel(modelTag)?.model ?? null
    const acquired = await (input.acquireLocalEngineModel ?? acquireCodevalancheLocalEngineModel)(
      {
        modelId: runtimeModel?.modelId ?? runInput.selectedModelId ?? modelTag,
        modelTag,
        modelLabel: runtimeModel?.label ?? modelTag,
        signal: runController.signal,
      },
      input.localEngineModelReadyWaitDeps,
    ).catch((error: unknown) => ({
      outcome: {
        ok: false as const,
        code: "local_engine_model_start_failed",
        message: redactExternalAgentDiagnosticText(error instanceof Error ? error.message : String(error)),
      },
    }))
    // Stop can arrive in the microtask gap after acquisition settled. It must
    // still win before this run creates a child with workspace write access.
    if (runController.signal.aborted) {
      releaseRunController()
      return fail("local_engine_model_wait_aborted", "The run was cancelled while the local model was loading.")
    }
    if (!acquired.outcome.ok) {
      releaseRunController()
      return fail(acquired.outcome.code, acquired.outcome.message)
    }

    const workspaceRoot = path.resolve(runInput.workspaceRoot)
    // The run input no longer carries a sandbox root. Sessions live where every
    // other desktop runtime record lives — under Electron userData, else the
    // platform data dir — so a session outlives one run without leaking into
    // the workspace the harness is editing.
    const sessionsRoot = resolveDeepseekHarnessSessionsRoot(input.env)
    const childEnv = createSafeCodevalancheDesktopDeepseekHarnessChildEnv({
      env: input.env,
      workspaceRoot,
      sessionsRoot,
      engineBaseUrl: launch.baseUrl,
      engineToken: launch.token,
      engineModelTag: modelTag,
      permissionMode: permission.dshPermissionMode,
    })

    let child: CodevalancheAgentExternalAgentChildProcessLike
    const spawnChild = input.directSpawn
    if (!spawnChild && !input.createOwnedProcess) {
      releaseRunController()
      return fail(
        "deepseek_harness_spawn_unavailable",
        "This build wired no process launcher for the DeepSeek Harness.",
      )
    }
    try {
      child = input.createOwnedProcess ? await input.createOwnedProcess({ executablePath: input.nodeExecutable || process.execPath,
        args: ["--import", pathToFileUrl(entry.loaderPath), entry.acpBinPath, "--config", entry.compositionPath],
        cwd: entry.harnessRoot, env: childEnv, signal: runController.signal }) : spawnChild!(
        input.nodeExecutable || process.execPath,
        ["--import", pathToFileUrl(entry.loaderPath), entry.acpBinPath, "--config", entry.compositionPath],
        { cwd: entry.harnessRoot, env: childEnv },
      )
    } catch (error) {
      releaseRunController()
      return fail(
        "deepseek_harness_spawn_failed",
        redactExternalAgentDiagnosticText(error instanceof Error ? error.message : String(error)),
      )
    }
    emit.started()

    // Cancelling the run rejects any pending approval AND takes the child down.
    // A harness left alive after Stop keeps its workspace write access.
    runController.signal.addEventListener("abort", () => {
      try {
        child.kill?.()
      } catch {
        // Already gone; nothing to reap.
      }
    }, { once: true })
    const client = createDeepseekHarnessAcpClient({
      write: (line) => writeToChild(child, line),
      onAssistantText: (text) => emit.stdout(`${JSON.stringify({
        format: "codevalanche.assistant_delta.v1", source: "deepseek_harness", itemId: request.runId ?? null,
        text: redactExternalAgentText(text), done: false,
      })}\n`),
      // 11 Oct 2026: its tool calls in the harness semantic envelope Codex's items
      // use, journaled (redacted) for the run's steps; nothing is rewritten.
      onToolCall: (params) => emit.evidence({
        kind: "stream_json",
        content: redactExternalAgentText(JSON.stringify(projectCodevalancheHarnessSemanticEvent({ harnessId: "deepseek-harness", raw: { type: "session/update", ...params } }))),
      }),
      // The harness's own question, surfaced through the SAME native contract
      // Claude Code and Codex use, and answered by the same Allow once / Deny.
      // The permission mode above still sets the harness's sandbox policy; it no
      // longer decides on the user's behalf.
      resolvePermission: async (question) => {
        // Fail closed rather than ask nobody: an approval with no run to belong
        // to cannot be routed to a UI or to a phone, and a question that reaches
        // no one must not become an allow.
        if (!runId) return "deny"
        // Same rule, second cause. `execute()` supplies a no-op
        // `approvalRequested`, so the question is emitted into nothing while
        // `waitForCodevalancheDesktopNativeApproval` parks in a module-global map
        // that only a UI answer or an abort can settle — an indefinite hang on
        // a path with no UI. A question nobody can see is a denial, now.
        if (!approvalsReachAHuman) return "deny"
        const approvalId = `native_dsh_${runId}_${randomUUID()}`
        emit.approvalRequested({
          approvalId,
          scope: question.scope,
          nativeRequest: {
            harnessId: CODEVALANCHE_DESKTOP_DEEPSEEK_HARNESS_PROVIDER_ID,
            method: question.method,
            title: question.title,
            ...(question.commandPreview ? { commandPreview: question.commandPreview } : {}),
            cwd: workspaceRoot,
          },
        })
        return await waitForCodevalancheDesktopNativeApproval({
          runId,
          approvalId,
          harnessId: "deepseek-harness",
          method: question.method,
          scope: question.scope,
          signal: runController.signal,
        })
      },
    })
    // Lot G — G2 (REL-04): one decoder per stream, so a character cut by a
    // chunk boundary is completed by the next chunk instead of becoming "�".
    const stdoutDecoder = new StringDecoder("utf8")
    const stderrDecoder = new StringDecoder("utf8")
    const stderrDiagnostic = createExternalAgentDiagnosticTail()
    flushDiagnosticStderr = () => {
      const text = stderrDiagnostic.append(stderrDecoder.end()) + stderrDiagnostic.finish()
      if (text) emit.stderr(text)
    }
    const decode = (decoder: StringDecoder, chunk: unknown) =>
      chunk instanceof Uint8Array ? decoder.write(chunk as Buffer) : String(chunk)
    child.stdout?.on("data", (chunk: unknown) => {
      const text = decode(stdoutDecoder, chunk)
      if (text) client.acceptChunk(text)
    })
    child.stderr?.on("data", (chunk: unknown) => {
      const text = decode(stderrDecoder, chunk)
      if (text) {
        const safe = stderrDiagnostic.append(text)
        if (safe) emit.stderr(safe)
      }
    })
    child.on("exit", () => client.failAll(new Error("deepseek_harness_child_exited")))
    // Lot G — G2 (REL-25): the owned-process wrapper reports a failed output
    // poll as "error" and emits neither "exit" nor "close" after it, and Stop
    // only asks that wrapper to kill. Each of these now ends the pending calls,
    // so the run settles instead of waiting forever on session/prompt.
    child.on("error", () => client.failAll(new Error("deepseek_harness_child_failed")))
    child.on("close", () => client.failAll(new Error("deepseek_harness_child_exited")))
    runController.signal.addEventListener("abort", () => {
      client.failAll(new Error("deepseek_harness_cancelled"))
    }, { once: true })
    const handshakeTimeoutMs = input.acpHandshakeTimeoutMs ?? DEEPSEEK_HARNESS_ACP_HANDSHAKE_TIMEOUT_MS

    try {
      await client.call("initialize", {
        protocolVersion: 1,
        clientCapabilities: { fs: { readTextFile: false, writeTextFile: false } },
      }, { timeoutMs: handshakeTimeoutMs })
      const session = (await client.call("session/new", {
        cwd: workspaceRoot,
        mcpServers: [],
      }, { timeoutMs: handshakeTimeoutMs })) as { sessionId?: string }
      if (!session?.sessionId) {
        return fail("deepseek_harness_session_failed", "The DeepSeek Harness did not open a session.", true)
      }
      // #52 (owner, 11 Oct 2026): the window the engine actually loaded for this
      // model, as the Claude and Codex local routes already budget against.
      const loadedWindowTokens = acquired.outcome.ok ? acquired.outcome.contextWindowTokens : undefined
      const prompt = readCodevalancheConversationHandoffPrompt(request, readGithubTaskModelPrompt(request.input) ?? readDeepseekHarnessDisplayPrompt(request.input) ?? runInput.prompt?.trim() ?? "",
        { nativeSessionId: session.sessionId, freshSession: true, activeContextTokens: 0, ...(loadedWindowTokens ? { windowTokens: loadedWindowTokens } : {}) })
      if (!prompt) {
        return fail("deepseek_harness_prompt_required", "The run carries no model-facing turn.", true)
      }
      const answer = (await managedGuard.send(() => client.call("session/prompt", {
        sessionId: session.sessionId,
        prompt: [{ type: "text", text: prompt }],
      }))) as { stopReason?: string }
      markCodevalancheConversationHandoffAccepted(request, undefined, emit.evidence)

      const assistantMessage = client.getAssistantText().trim()
      if (!assistantMessage) {
        return fail(
          "deepseek_harness_empty_result",
          "The DeepSeek Harness completed without any assistant text; Codevalanche refuses to publish an empty result as success.",
          true,
        )
      }
      if (answer?.stopReason === "cancelled") {
        return fail("deepseek_harness_cancelled", "The DeepSeek Harness turn was cancelled.", true)
      }

      const capabilityManifest: CodevalancheAgentExternalAgentCapabilityManifest = {
        format: "codevalanche.external_agent.capability_manifest.v1",
        providerId: CODEVALANCHE_DESKTOP_DEEPSEEK_HARNESS_PROVIDER_ID,
        modelId: modelTag,
        selectedModelId: runInput.selectedModelId || null,
        executedModelId: modelTag,
      }

      const output = {
        worktreePath: workspaceRoot,
        exitCode: 0,
        diffArtifact: {
          artifactId: `deepseek-harness:${request.runId ?? "run"}`,
          format: "unified_diff" as const,
          content: "",
        },
        evidenceCount: client.getPermissionRequestCount(),
        assistantMessage,
        capabilityManifest,
      } satisfies CodevalancheAgentExternalAgentRunOutput
      answerComplete = true
      // N24 (13 Oct 2026): the answer's text chunks made durable off the event loop
      // first; `exited` would write them all on it. A Stop now keeps the answer (#53).
      await emit.settleOutput?.()
      emit.exited(0)
      return { ok: true as const, output }
    } catch (error) {
      return fail(
        "deepseek_harness_failed",
        redactExternalAgentDiagnosticText(error instanceof Error ? error.message : String(error)),
        true,
      )
    } finally {
      flushDiagnosticStderr()
      let ownedCleanupFailed = false
      if (child.stopOwned) {
        try { ownedCleanupFailed = !await child.stopOwned() || await child.waitOwnedClosed?.() !== true } catch { ownedCleanupFailed = true }
      }
      // Settle every approval this run parked BEFORE anything else. Without
      // this, a run that ends abnormally leaves its question in
      // `__codevalancheDesktopNativeApprovals` forever — and still answerable, so a
      // late UI frame could decide for a run that is already over.
      runController.abort()
      // Release the cancel registration before reaping, so a Stop arriving
      // during teardown cannot be handed a controller for a run that is over.
      if (typeof unregisterRunController === "function") unregisterRunController()
      try {
        child.kill?.()
      } catch {
        // The child is already gone; nothing to reap.
      }
      // eslint-disable-next-line no-unsafe-finally -- unconfirmed ownership cannot become a successful durable result
      if (ownedCleanupFailed) throw new Error("deepseek_harness_owned_cleanup_unconfirmed")
    }
  }

  return {
    id: input.id,
    ...(input.createOwnedProcess ? { nativeProcessOwned: true as const } : {}),
    transport: input.transport,
    async execute(request) {
      return executeStreaming(request, {
        started() {},
        stdout() {},
        stderr() {},
        evidence() {},
        // Non-streaming execution has nowhere to surface an approval. The
        // previous comment here claimed the decision still happened "either
        // way"; it did not — it was asked of nobody and blocked forever.
        approvalRequested() {},
        exited() {},
      }, { approvalsReachAHuman: false })
    },
    executeStreaming,
  }
}

function pathToFileUrl(absolutePath: string): string {
  return `file:///${absolutePath.split("\\").join("/")}`
}

/**
 * The child contract this codebase shares across hosted harnesses does not
 * declare stdin (no other harness writes to one). ACP does, so the writer is
 * narrowed HERE rather than widening the shared contract for one provider.
 */
/** The raw model-facing turn the run carries; the harness gets it verbatim. */
function readDeepseekHarnessDisplayPrompt(input: unknown): string | null {
  if (!input || typeof input !== "object" || Array.isArray(input)) return null
  const value = (input as Record<string, unknown>).displayPrompt
  return typeof value === "string" && value.trim() ? value : null
}

function writeToChild(child: CodevalancheAgentExternalAgentChildProcessLike, line: string): void {
  const stdin = (child as { stdin?: { write?: (chunk: string) => unknown } }).stdin
  if (typeof stdin?.write !== "function") {
    throw new Error("deepseek_harness_stdin_unavailable")
  }
  stdin.write(line)
}
