import type { ChildProcess } from "node:child_process"
import { randomUUID } from "node:crypto"
import { promises as fs } from "node:fs"
import os from "node:os"
import path from "node:path"

import { classifyCodevalancheModelSelection } from "../codevalancheProviderContracts.ts"
import { createCodevalancheSubscriptionQuotaError } from "../subscriptionQuotaProviderPolicy.ts"
import {
  quotaResetIsoToUnixSeconds,
  writeCodevalancheDesktopProviderUsage,
} from "../../desktop/codevalancheDesktopUsageStore.ts"
import { spawnCodevalancheBackgroundProcess } from "../../desktop/platform/codevalancheBackgroundProcess.ts"
import {
  createTextModelProviderResponseError,
  requireTextModelProviderResponseText,
} from "../textModelProviderError.ts"
import type {
  TextModelInputPart,
  TextModelInvocationOptions,
  TextModelInvocationResult,
} from "../textModelTypes.ts"
import {
  isTextModelMessageArray,
  formatTextModelMessageForProvider,
} from "../textModelMessages.ts"
import { getCodevalancheZaiModelCapability } from "./zaiModelReasoningContract.ts"
import {
  buildCodevalancheZCodeSubscriptionRegistry,
  buildCodevalancheZCodeSubscriptionSafeEnv,
  CODEVALANCHE_ZCODE_CODING_PLAN_PROVIDER_ID,
  CODEVALANCHE_ZCODE_PROTOCOL_VERSION,
  resolveCodevalancheZCodeSubscriptionVariant,
  type CodevalancheZCodeProtocolClient,
  type CodevalancheZCodeSubscriptionInstallation,
} from "./zcodeSubscriptionContract.ts"
import {
  createCodevalancheZCodeProtocolClient,
  CodevalancheZCodeProtocolRequestError,
} from "./zcodeSubscriptionProtocolClient.ts"
import { isRecord } from "../../isRecord.ts"

export {
  buildCodevalancheZCodeSubscriptionRegistry,
  buildCodevalancheZCodeSubscriptionSafeEnv,
  CODEVALANCHE_ZCODE_CODING_PLAN_PROVIDER_ID,
  CODEVALANCHE_ZCODE_PROTOCOL_VERSION,
  resolveCodevalancheZCodeSubscriptionVariant,
  type CodevalancheZCodeProtocolClient,
  type CodevalancheZCodeSubscriptionInstallation,
  type CodevalancheZCodeSubscriptionRegistry,
} from "./zcodeSubscriptionContract.ts"
export { CodevalancheZCodeProtocolRequestError } from "./zcodeSubscriptionProtocolClient.ts"

type CodevalancheZCodeSubscriptionDependencies = {
  readonly resolveInstallation: () => Promise<CodevalancheZCodeSubscriptionInstallation>
  readonly createClient: (input: {
    installation: CodevalancheZCodeSubscriptionInstallation
    workspacePath: string
    signal?: AbortSignal
  }) => Promise<CodevalancheZCodeProtocolClient>
  readonly createWorkspace: () => Promise<string>
  readonly removeWorkspace: (workspacePath: string) => Promise<void>
  readonly resolveSubscriptionApiKey: (installation: CodevalancheZCodeSubscriptionInstallation) => Promise<string>
  readonly now: () => number
}

export type CodevalancheZCodeSubscriptionCatalogProbe = {
  readonly ready: boolean
  readonly providerCalls: 0
  readonly version: string
  readonly modelIds: readonly string[]
  readonly reasoningLevels: Readonly<Record<string, readonly string[]>>
  readonly reason?: string
}

const QUOTA_CODES = new Set([
  "insufficient_quota",
  "quota_exhausted",
  "quota_unavailable",
  "rate_limit_error",
  "subscription_quota_exhausted",
])

type ZCodeInstallationInspectionInput = {
  readonly env?: Record<string, string | undefined>
  readonly platform?: NodeJS.Platform
  readonly readFile?: (filePath: string) => Promise<string>
  readonly stat?: (filePath: string) => Promise<{ isFile(): boolean; size?: number; mtimeMs?: number }>
}

/**
 * Cheap and quiet: two file reads and no child process. Every general-purpose
 * surface calls this - the runtime provider catalogue, the permissions route,
 * the CLI qualification resolver - and the onboarding models card reads all
 * three while it is measuring its own stage. A ~700 ms version probe here
 * arrived after the stage had sized itself, grew it, raised a scrollbar and
 * re-wrapped the welcome card's privacy paragraph (release Playwright
 * complement, 2026-09-21). So the version is NOT read here: `version` carries
 * the adapter's historical label and `versionSource` says "assumed", exactly
 * as it did before the 0.16.9 migration, and no caller's text or timing moves.
 *
 * The launch path uses `inspectCodevalancheZCodeSubscriptionInstallationWithVersion`.
 */
export async function inspectCodevalancheZCodeSubscriptionInstallation(
  input: ZCodeInstallationInspectionInput = {},
): Promise<CodevalancheZCodeSubscriptionInstallation> {
  const env = input.env ?? process.env
  const platform = input.platform ?? process.platform
  const bundlePath = resolveZCodeBundlePath(env, platform)
  const providerConfigPath = resolveZCodeProviderConfigPath(env)
  const builtinProviderConfigPath = resolveZCodeBuiltinProviderConfigPath(env, bundlePath)
  const nodeExecutable = env.CODEVALANCHE_DESKTOP_NODE_EXECUTABLE?.trim() || process.execPath
  const readFile = input.readFile ?? ((filePath: string) => fs.readFile(/*turbopackIgnore: true*/ filePath, "utf8"))
  const stat = input.stat ?? fs.stat
  const paths = { bundlePath, providerConfigPath, builtinProviderConfigPath, nodeExecutable }

  try {
    if (!(await stat(/*turbopackIgnore: true*/ bundlePath)).isFile()) {
      return installation(false, paths, "bundle_missing")
    }
  } catch {
    return installation(false, paths, "bundle_missing")
  }

  let parsed: unknown
  try {
    parsed = JSON.parse(await readFile(/*turbopackIgnore: true*/ providerConfigPath))
  } catch (error) {
    // N33 (F1): only an ABSENT config means "no account bound" (a sign-in
    // prompt). A file that is there but could not be read or parsed just now
    // (locked by ZCode, caught mid-write) is no answer about the account.
    const code = (error as { code?: unknown } | null)?.code
    return installation(false, paths, code === "ENOENT" || code === "ENOTDIR" ? "provider_config_missing" : "provider_config_unreadable")
  }
  if (!readZCodeCodingPlanApiKey(parsed)) {
    return installation(false, paths, "provider_config_invalid")
  }
  return installation(true, paths)
}

/**
 * The launch path's inspection: everything above, plus the two facts that cost
 * something and that only a run about to start needs.
 *
 * - The CLI's own provider catalogue, which ZCode cannot find for itself in the
 *   installed desktop layout. Started without it the app-server exits during
 *   startup having answered nothing, so it is named here.
 * - The installed version, read by running the bundle (cached on the bundle's
 *   size and mtime). This is what decides `zcode_protocol_incompatible`, and it
 *   belongs to the run, not to a status card.
 */
export async function inspectCodevalancheZCodeSubscriptionInstallationWithVersion(
  input: ZCodeInstallationInspectionInput & {
    readonly readVersion?: (input: { nodeExecutable: string; bundlePath: string }) => Promise<string | null>
  } = {},
): Promise<CodevalancheZCodeSubscriptionInstallation> {
  const base = await inspectCodevalancheZCodeSubscriptionInstallation(input)
  if (!base.ready) return base
  const stat = input.stat ?? fs.stat
  const paths = {
    bundlePath: base.bundlePath,
    providerConfigPath: base.providerConfigPath,
    builtinProviderConfigPath: base.builtinProviderConfigPath,
    nodeExecutable: base.nodeExecutable,
  }
  let bundleStat: { isFile(): boolean; size?: number; mtimeMs?: number }
  try {
    bundleStat = await stat(/*turbopackIgnore: true*/ base.bundlePath)
  } catch {
    return installation(false, paths, "bundle_missing")
  }
  try {
    if (!(await stat(/*turbopackIgnore: true*/ base.builtinProviderConfigPath)).isFile()) {
      return installation(false, paths, "builtin_provider_config_missing")
    }
  } catch {
    return installation(false, paths, "builtin_provider_config_missing")
  }
  const version = await readZCodeBundleVersion({
    ...paths,
    stamp: `${bundleStat.size ?? -1}:${bundleStat.mtimeMs ?? -1}`,
    readVersion: input.readVersion,
  })
  return installation(true, paths, undefined, version)
}

type ZCodeInstallationPaths = {
  readonly bundlePath: string
  readonly providerConfigPath: string
  readonly builtinProviderConfigPath: string
  readonly nodeExecutable: string
}

const zcodeBundleVersionCache = new Map<string, string | null>()

/**
 * `zcode.cjs version` prints the CLI's own version and exits 0 in well under a
 * second. The qualification surface used to claim ZCode "exposes no version to
 * read", which is how a desktop auto-update from 0.15.2 to 0.16.9 landed
 * without anything noticing. Cached on the bundle's size and mtime, so an
 * update is picked up and an unchanged bundle is probed once.
 */
async function readZCodeBundleVersion(input: ZCodeInstallationPaths & {
  readonly stamp: string
  readonly readVersion?: (input: { nodeExecutable: string; bundlePath: string }) => Promise<string | null>
}): Promise<string | null> {
  const key = `${input.bundlePath}|${input.nodeExecutable}|${input.stamp}`
  const cached = zcodeBundleVersionCache.get(key)
  if (cached !== undefined) return cached
  const read = input.readVersion ?? spawnZCodeVersionProbe
  let version: string | null = null
  try {
    version = await read({ nodeExecutable: input.nodeExecutable, bundlePath: input.bundlePath })
  } catch {
    version = null
  }
  if (zcodeBundleVersionCache.size > 8) zcodeBundleVersionCache.clear()
  zcodeBundleVersionCache.set(key, version)
  return version
}

const ZCODE_VERSION_PROBE_TIMEOUT_MS = 10_000

function spawnZCodeVersionProbe(input: { nodeExecutable: string; bundlePath: string }): Promise<string | null> {
  return new Promise((resolve) => {
    let child: ChildProcess
    // The bundle is built for electron-node; the flag is what lets a plain Node
    // run it, and it is the same flag the turn's app-server gets. The probe
    // inherits the same narrow environment as a turn, not the parent's.
    const probeEnv = buildCodevalancheZCodeSubscriptionSafeEnv(process.env) as NodeJS.ProcessEnv
    probeEnv.ELECTRON_RUN_AS_NODE = "1"
    try {
      child = spawnCodevalancheBackgroundProcess(input.nodeExecutable, [input.bundlePath, "version"], {
        env: probeEnv,
        stdio: ["ignore", "pipe", "ignore"],
      })
    } catch {
      resolve(null)
      return
    }
    let stdout = ""
    let settled = false
    const finish = (value: string | null) => {
      if (settled) return
      settled = true
      clearTimeout(timer)
      try { child.kill() } catch { /* the probe's own child only */ }
      resolve(value)
    }
    const timer = setTimeout(() => finish(null), ZCODE_VERSION_PROBE_TIMEOUT_MS)
    timer.unref?.()
    child.stdout?.setEncoding("utf8")
    child.stdout?.on("data", (chunk: string) => { stdout = `${stdout}${chunk}`.slice(0, 256) })
    child.once("error", () => finish(null))
    child.once("close", (code) => {
      const value = stdout.trim().split(/\r?\n/u)[0]?.trim() ?? ""
      finish(code === 0 && /^\d+\.\d+\.\d+/u.test(value) ? value : null)
    })
  })
}

export async function invokeCodevalancheZCodeSubscriptionTextModel(
  options: TextModelInvocationOptions,
  overrides: Partial<CodevalancheZCodeSubscriptionDependencies> = {},
): Promise<TextModelInvocationResult> {
  // The subscription transport runs only ids that name the zai-plan driver
  // with a concrete model. The refusal is this runtime's own decision; the
  // parse is the shared classifier, so a model-less "zai-plan:" now fails
  // here (typed) instead of deeper in the capability lookup.
  const modelSelection = classifyCodevalancheModelSelection(options.modelId)
  if (modelSelection.kind !== "qualified" || modelSelection.driverId !== "zai-plan") {
    throw new Error(`zcode_subscription_model_unsupported:${options.modelId}`)
  }
  const variant = resolveCodevalancheZCodeSubscriptionVariant(options.modelId, options.reasoningEffort)
  const capability = getCodevalancheZaiModelCapability(options.modelId)
  if (!capability) throw new Error(`zcode_model_unsupported:${options.modelId}`)
  const dependencies = defaultDependencies(overrides)
  const installation = await dependencies.resolveInstallation()
  if (!installation.ready) throw new Error(`zcode_subscription_not_ready:${installation.reason ?? "unknown"}`)
  throwIfAborted(options.signal)

  const workspacePath = await dependencies.createWorkspace()
  let client: CodevalancheZCodeProtocolClient | null = null
  try {
    client = await dependencies.createClient({ installation, workspacePath, signal: options.signal })
    const workspace = buildProtocolWorkspace(workspacePath)
    const apiKey = await dependencies.resolveSubscriptionApiKey(installation)
    const registry = buildCodevalancheZCodeSubscriptionRegistry(apiKey, dependencies.now())
    await client.request("workspace/updateProviderRegistry", {
      workspace,
      registry,
      includeWorkspaceState: false,
    })
    throwIfAborted(options.signal)
    const result = await client.request("workspace/generateText", {
      workspace,
      modelRef: {
        providerId: CODEVALANCHE_ZCODE_CODING_PLAN_PROVIDER_ID,
        modelId: capability.modelId === "glm-5.2" ? "GLM-5.2" : "GLM-5-Turbo",
        variant,
      },
      messages: buildZCodeMessages(options),
      querySource: "codevalanche_text_model",
    })
    const text = readProtocolText(result)
    return {
      text,
      usage: {
        provider: "zai-plan",
        modelId: options.modelId,
        inputTokens: null,
        outputTokens: null,
        totalTokens: null,
        cacheReadInputTokens: null,
        cacheCreationInputTokens: null,
        reasoningOutputTokens: null,
        source: "unavailable",
      },
      diagnostics: {
        authRoute: "zai_coding_plan_subscription",
        protocol: "zcode-stdio-jsonl",
        zcodeCliVersion: installation.version,
        reasoningVariant: variant,
      },
    }
  } catch (error) {
    if (isAbortError(error) || options.signal?.aborted) throw asAbortError(options.signal, error)
    if (error instanceof CodevalancheZCodeProtocolRequestError && isStructuredQuotaError(error)) {
      // Record the rejection so the composer's standing limit surfaces
      // (banner, picker flags) describe the present between turns. The quota
      // code is a classification, not a provider-named window, so the store
      // records "window unreported". Telemetry only, never load-bearing.
      try {
        writeCodevalancheDesktopProviderUsage("zai-plan", {
          fiveHourStatus: "rejected",
          fiveHourResetsAt: quotaResetIsoToUnixSeconds(readResetAt(error.data)),
          rateLimitType: null,
          rateLimitObservedAt: Date.now(),
        })
      } catch {
        // Best-effort; the quota throw below is the outcome that matters.
      }
      throw createCodevalancheSubscriptionQuotaError({
        providerId: "zai-plan",
        modelId: options.modelId,
        resetAt: readResetAt(error.data),
        rateLimitType: readQuotaCode(error.data) ?? "zcode_subscription_quota",
        promptAccepted: false,
        partialOutput: false,
      })
    }
    throw error
  } finally {
    try {
      await client?.dispose()
    } finally {
      await dependencies.removeWorkspace(workspacePath).catch(() => {})
    }
  }
}

/**
 * Provider-free installed readiness proof. This starts ZCode app-server,
 * publishes only the ephemeral model registry, and reads the resulting local
 * catalog. It never calls workspace/generateText or any provider boundary.
 */
export async function probeCodevalancheZCodeSubscriptionCatalog(
  overrides: Partial<CodevalancheZCodeSubscriptionDependencies> = {},
): Promise<CodevalancheZCodeSubscriptionCatalogProbe> {
  const dependencies = defaultDependencies(overrides)
  const installation = await dependencies.resolveInstallation()
  if (!installation.ready) {
    return {
      ready: false,
      providerCalls: 0,
      version: installation.version,
      modelIds: [],
      reasoningLevels: {},
      reason: installation.reason ?? "installation_unavailable",
    }
  }
  const workspacePath = await dependencies.createWorkspace()
  let client: CodevalancheZCodeProtocolClient | null = null
  try {
    client = await dependencies.createClient({ installation, workspacePath })
    const apiKey = await dependencies.resolveSubscriptionApiKey(installation)
    const result = await client.request("workspace/updateProviderRegistry", {
      workspace: buildProtocolWorkspace(workspacePath),
      registry: buildCodevalancheZCodeSubscriptionRegistry(apiKey, dependencies.now()),
      includeWorkspaceState: true,
    })
    const catalog = readProtocolModelCatalog(result)
    const expected = ["GLM-5.2", "GLM-5-Turbo"]
    const modelIds = catalog.map((entry) => entry.modelId)
    if (JSON.stringify(modelIds) !== JSON.stringify(expected)) {
      return {
        ready: false,
        providerCalls: 0,
        version: installation.version,
        modelIds,
        reasoningLevels: Object.fromEntries(catalog.map((entry) => [entry.modelId, entry.levels])),
        reason: "model_catalog_mismatch",
      }
    }
    return {
      ready: true,
      providerCalls: 0,
      version: installation.version,
      modelIds,
      reasoningLevels: Object.fromEntries(catalog.map((entry) => [entry.modelId, entry.levels])),
    }
  } catch {
    return {
      ready: false,
      providerCalls: 0,
      version: installation.version,
      modelIds: [],
      reasoningLevels: {},
      reason: "protocol_probe_failed",
    }
  } finally {
    try {
      await client?.dispose()
    } finally {
      await dependencies.removeWorkspace(workspacePath).catch(() => {})
    }
  }
}

function defaultDependencies(
  overrides: Partial<CodevalancheZCodeSubscriptionDependencies>,
): CodevalancheZCodeSubscriptionDependencies {
  return {
    resolveInstallation: overrides.resolveInstallation ?? (() => inspectCodevalancheZCodeSubscriptionInstallation()),
    createClient: overrides.createClient ?? (async (input) => createCodevalancheZCodeProtocolClient(input)),
    createWorkspace: overrides.createWorkspace ?? (() => fs.mkdtemp(path.join(os.tmpdir(), "codevalanche-zcode-subscription-"))),
    removeWorkspace: overrides.removeWorkspace ?? ((workspacePath) => fs.rm(/*turbopackIgnore: true*/ workspacePath, { force: true, recursive: true })),
    resolveSubscriptionApiKey: overrides.resolveSubscriptionApiKey ?? ((installation) => (
      loadZCodeCodingPlanApiKey(installation.providerConfigPath)
    )),
    now: overrides.now ?? Date.now,
  }
}

function resolveZCodeBundlePath(
  env: Record<string, string | undefined>,
  platform: NodeJS.Platform,
): string {
  const configured = env.CODEVALANCHE_ZCODE_CLI_PATH?.trim()
  if (configured) return path.resolve(configured)
  if (platform === "win32") {
    const localAppData = env.LOCALAPPDATA?.trim() || path.join(env.USERPROFILE?.trim() || os.homedir(), "AppData", "Local")
    return path.join(localAppData, "Programs", "ZCode", "resources", "glm", "zcode.cjs")
  }
  if (platform === "darwin") {
    return path.join("/Applications", "ZCode.app", "Contents", "Resources", "glm", "zcode.cjs")
  }
  return path.join(env.HOME?.trim() || os.homedir(), ".local", "share", "zcode", "resources", "glm", "zcode.cjs")
}

function resolveZCodeProviderConfigPath(env: Record<string, string | undefined>): string {
  const configured = env.CODEVALANCHE_ZCODE_PROVIDER_CONFIG_PATH?.trim()
  if (configured) return path.resolve(configured)
  return path.join(env.USERPROFILE?.trim() || env.HOME?.trim() || os.homedir(), ".zcode", "v2", "config.json")
}

/**
 * Beside the bundle, not inside it: the installed desktop layout keeps the CLI
 * at `resources/glm/zcode.cjs` and its catalogue at
 * `resources/config/provider/zcode-builtin.json`.
 */
function resolveZCodeBuiltinProviderConfigPath(
  env: Record<string, string | undefined>,
  bundlePath: string,
): string {
  const configured = env.CODEVALANCHE_ZCODE_BUILTIN_PROVIDER_CONFIG_PATH?.trim()
  if (configured) return path.resolve(configured)
  return path.join(path.dirname(path.dirname(bundlePath)), "config", "provider", "zcode-builtin.json")
}

function installation(
  ready: boolean,
  paths: ZCodeInstallationPaths,
  reason?: CodevalancheZCodeSubscriptionInstallation["reason"],
  version?: string | null,
): CodevalancheZCodeSubscriptionInstallation {
  return {
    ready,
    bundlePath: paths.bundlePath,
    providerConfigPath: paths.providerConfigPath,
    builtinProviderConfigPath: paths.builtinProviderConfigPath,
    nodeExecutable: paths.nodeExecutable,
    // An unreadable version is reported as the adapter's historical label AND
    // flagged `assumed`, so no caller can mistake it for a reading.
    version: version || CODEVALANCHE_ZCODE_PROTOCOL_VERSION,
    versionSource: version ? "bundle" : "assumed",
    ...(reason ? { reason } : {}),
  }
}

function readZCodeCodingPlanApiKey(value: unknown): string | undefined {
  if (!isRecord(value) || !isRecord(value.provider)) return undefined
  const provider = value.provider[CODEVALANCHE_ZCODE_CODING_PLAN_PROVIDER_ID]
  if (!isRecord(provider) || provider.enabled !== true || provider.kind !== "anthropic" ||
    provider.source !== "custom" || !isRecord(provider.options) ||
    provider.options.baseURL !== "https://api.z.ai/api/anthropic" ||
    provider.options.apiKeyRequired !== true) return undefined
  const apiKey = provider.options.apiKey
  return typeof apiKey === "string" && apiKey.trim() ? apiKey.trim() : undefined
}

export async function loadZCodeCodingPlanApiKey(providerConfigPath: string): Promise<string> {
  let parsed: unknown
  try {
    parsed = JSON.parse(await fs.readFile(/*turbopackIgnore: true*/ providerConfigPath, "utf8"))
  } catch {
    throw new Error("zcode_subscription_provider_config_unreadable")
  }
  const apiKey = readZCodeCodingPlanApiKey(parsed)
  if (!apiKey) throw new Error("zcode_subscription_provider_config_invalid")
  return apiKey
}

/**
 * The installed ZCode workspace/generateText schema accepts native
 * system/user/assistant messages. Its runtime forwards these unchanged, while
 * the prompt shortcut trims and flattens. Continuation is the caller's actual
 * transcript, never a synthetic context prompt or a shared conversation cache.
 */
function buildZCodeMessages(options: TextModelInvocationOptions): Array<{ role: "system" | "user" | "assistant"; content: string }> {
  const messages: Array<{ role: "system" | "user" | "assistant"; content: string }> = []
  if (options.systemInstruction) messages.push({ role: "system", content: options.systemInstruction })
  if (typeof options.prompt === "string") {
    messages.push({ role: "user", content: options.prompt })
  } else if (isTextModelMessageArray(options.prompt)) {
    for (const message of options.prompt) {
      // Existing tool-evidence inputs have no native toolCallId. Preserve their
      // existing evidence envelope; never invent a native tool-call identity.
      messages.push(message.role === "tool"
        ? { role: "user", content: formatTextModelMessageForProvider(message) }
        : { role: message.role, content: message.content })
    }
  } else {
    const parts = options.prompt as TextModelInputPart[]
    if (parts.some((part) => part.type !== "text")) throw new Error("zcode_subscription_multipart_unsupported")
    messages.push({ role: "user", content: parts.map((part) => part.type === "text" ? part.text : "").join("\n") })
  }
  if (options.responseFormat === "json") {
    const sections: string[] = []
    sections.push("Return only valid JSON. Do not include markdown fences or commentary.")
    if (options.jsonSchema) sections.push(`<json-schema>\n${JSON.stringify(options.jsonSchema)}\n</json-schema>`)
    messages.push({ role: "system", content: sections.join("\n\n") })
  }
  if (messages.length === 0) throw new Error("zcode_subscription_messages_empty")
  return messages
}

function readProtocolText(value: unknown): string {
  if (!isRecord(value) || typeof value.text !== "string") {
    throw createTextModelProviderResponseError("zai-plan", "invalid_response")
  }
  return requireTextModelProviderResponseText("zai-plan", value.text)
}

function buildProtocolWorkspace(workspacePath: string): {
  workspacePath: string
  workspaceIdentity: string
  workspaceKey: string
} {
  const workspaceIdentity = `codevalanche-zcode-${randomUUID()}`
  return { workspacePath, workspaceIdentity, workspaceKey: workspaceIdentity }
}

function readProtocolModelCatalog(value: unknown): Array<{ modelId: string; levels: string[] }> {
  if (!isRecord(value) || !isRecord(value.workspaceState) ||
    !isRecord(value.workspaceState.modelCatalog) ||
    !Array.isArray(value.workspaceState.modelCatalog.available)) {
    throw new Error("zcode_protocol_catalog_invalid")
  }
  return value.workspaceState.modelCatalog.available.map((entry) => {
    if (!isRecord(entry) || !isRecord(entry.ref) || typeof entry.ref.modelId !== "string" ||
      !isRecord(entry.reasoning) || !Array.isArray(entry.reasoning.levels)) {
      throw new Error("zcode_protocol_catalog_model_invalid")
    }
    const levels = entry.reasoning.levels.map((level) => {
      if (!isRecord(level) || typeof level.value !== "string") {
        throw new Error("zcode_protocol_catalog_reasoning_invalid")
      }
      return level.value
    })
    return { modelId: entry.ref.modelId, levels }
  })
}

function isStructuredQuotaError(error: CodevalancheZCodeProtocolRequestError): boolean {
  return hasNumericStatus(error.data, 429) || readQuotaCode(error.data) !== null
}

function readQuotaCode(value: unknown, depth = 0): string | null {
  if (depth > 4 || !isRecord(value)) return null
  for (const key of ["code", "errorCode", "rateLimitType", "type"]) {
    const candidate = value[key]
    if (typeof candidate === "string" && QUOTA_CODES.has(candidate.trim().toLowerCase())) {
      return candidate.trim().toLowerCase()
    }
  }
  for (const candidate of Object.values(value)) {
    const nested = readQuotaCode(candidate, depth + 1)
    if (nested) return nested
  }
  return null
}

function hasNumericStatus(value: unknown, target: number, depth = 0): boolean {
  if (depth > 4 || !isRecord(value)) return false
  for (const key of ["status", "statusCode", "httpStatus"]) {
    if (Number(value[key]) === target) return true
  }
  return Object.values(value).some((candidate) => hasNumericStatus(candidate, target, depth + 1))
}

function readResetAt(value: unknown, depth = 0): string | null {
  if (depth > 4 || !isRecord(value)) return null
  for (const key of ["resetAt", "resetsAt"]) {
    const candidate = value[key]
    if (typeof candidate === "string" && Number.isFinite(Date.parse(candidate))) return new Date(candidate).toISOString()
    if (typeof candidate === "number" && Number.isFinite(candidate) && candidate > 0) {
      const milliseconds = candidate < 10_000_000_000 ? candidate * 1_000 : candidate
      const date = new Date(milliseconds)
      if (Number.isFinite(date.getTime())) return date.toISOString()
    }
  }
  for (const candidate of Object.values(value)) {
    const nested = readResetAt(candidate, depth + 1)
    if (nested) return nested
  }
  return null
}

function throwIfAborted(signal: AbortSignal | undefined): void {
  if (signal?.aborted) throw asAbortError(signal)
}

function isAbortError(error: unknown): boolean {
  return error instanceof Error && error.name === "AbortError"
}

function asAbortError(signal?: AbortSignal, fallback?: unknown): Error {
  const reason = signal?.reason
  if (isAbortError(reason)) return reason as Error
  if (isAbortError(fallback)) return fallback as Error
  const message = reason instanceof Error
    ? reason.message
    : typeof reason === "string" && reason
      ? reason
      : "codevalanche_desktop_cancelled_by_user"
  return new DOMException(message, "AbortError")
}

