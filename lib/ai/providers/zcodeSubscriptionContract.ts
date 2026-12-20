import type { TextModelReasoningEffort } from "../textModelTypes.ts"
import { getCodevalancheZaiModelCapability } from "./zaiModelReasoningContract.ts"
import { createCodevalancheHarnessEnvironment } from "../../desktop/codevalancheHarnessEnvironmentPolicy.ts"

/**
 * The last CLI this adapter was written against black-box. It is NOT the
 * installed version and is never reported as one: `installation.version` is
 * read from the bundle itself. Kept only so the legacy `workspace/*` runtime
 * probe in zcodeSubscriptionRuntime.ts keeps its historical label.
 */
export const CODEVALANCHE_ZCODE_PROTOCOL_VERSION = "0.15.2"
/**
 * The CLI line whose agent protocol this adapter has been verified against, by
 * running it (2026-09-21, ZCode 0.16.9). ZCode ships inside a desktop app that
 * auto-updates without asking, and 0.15.2 -> 0.16.9 silently removed the first
 * request this adapter used to send. So the version is read before every
 * session and anything outside this line is refused by name instead of failing
 * somewhere deeper with an anonymous protocol error.
 */
export const CODEVALANCHE_ZCODE_SUPPORTED_CLI_RANGE = {
  min: "0.16.0",
  maxExclusive: "0.17.0",
  label: "0.16.x",
} as const
export { CODEVALANCHE_ZCODE_NATIVE_MODES } from "./zcodeNativeModeContract.ts"
/**
 * The provider id inside the OWNER's ZCode config that holds the Coding Plan
 * credential. This is a read-only lookup key for their file; it is not the id
 * this adapter declares for its own runs (see the native provider id below).
 */
export const CODEVALANCHE_ZCODE_CODING_PLAN_PROVIDER_ID = "builtin:zai-coding-plan"
/**
 * The provider id this adapter declares in its OWN personal provider config.
 * It must not start with `account:` (ZCode reserves that namespace for
 * providers whose access only its built-in config may declare) and it must not
 * reuse `builtin:zai-coding-plan`, which 0.16.9 treats as legacy data to be
 * migrated one-way onto an account provider that asks the host for per-request
 * credentials - a request this adapter cannot answer.
 */
export const CODEVALANCHE_ZCODE_NATIVE_PROVIDER_ID = "codevalanche-zai-coding-plan"

const ZCODE_PROVIDER_REVISION = "codevalanche-zai-coding-plan-v1"

type ZCodeReasoningLevel = {
  value: string
  label: string
  description?: string
}

type ZCodeRegistryModel = {
  modelId: string
  label: string
  contextWindow: number
  maxOutputTokens: number
  supportsTools: boolean
  reasoning: {
    enabled: true
    defaultLevel: string
    levels: readonly ZCodeReasoningLevel[]
    providerOptionsByLevel: Readonly<Record<string, unknown>>
  }
}

export type CodevalancheZCodeSubscriptionRegistry = {
  revision: string
  generatedAt: number
  providers: readonly [{
    providerId: typeof CODEVALANCHE_ZCODE_CODING_PLAN_PROVIDER_ID
    kind: "anthropic"
    apiFormat: "anthropic-messages"
    label: "Z.ai Coding Plan"
    source: "ephemeral"
    baseURL: "https://api.z.ai/api/anthropic"
    apiKey: { source: "inline"; value: string }
    apiKeyRequired: true
    models: readonly ZCodeRegistryModel[]
  }]
}

export type CodevalancheZCodeSubscriptionInstallation = {
  readonly ready: boolean
  readonly bundlePath: string
  readonly providerConfigPath: string
  /**
   * The CLI's OWN built-in provider catalogue, shipped beside the bundle. In
   * the installed desktop layout the CLI cannot find it by itself - its two
   * candidates resolve to `<bundleDir>/provider/...` and, five levels up from
   * `resources/glm`, `%USERPROFILE%\AppData\config\...` - so ZCode's own host
   * passes the path explicitly and so must this adapter. Without it the
   * app-server exits during startup, before answering any request.
   */
  readonly builtinProviderConfigPath: string
  readonly nodeExecutable: string
  /** Read from the bundle, not assumed. `versionSource` says how. */
  readonly version: string
  readonly versionSource?: "bundle" | "assumed"
  readonly reason?:
    | "bundle_missing"
    | "provider_config_missing"
    | "provider_config_invalid"
    /** N33: present but not readable or parseable just now; no answer about the account. */
    | "provider_config_unreadable"
    | "builtin_provider_config_missing"
}

/** Personal provider config file (ZCODE_PERSONAL_PROVIDER_CONFIG_FILE) schema v1. */
export type CodevalancheZCodePersonalProviderConfig = {
  schemaVersion: 1
  config: {
    providerOrder: readonly string[]
    providerConfigRules: { providerRules: readonly unknown[] }
    modelConfigRules: {
      providerModelRules: readonly unknown[]
      manualProviderModelRules: readonly unknown[]
    }
  }
}

export type CodevalancheZCodeProtocolClient = {
  request(method: string, params: unknown): Promise<unknown>
  dispose(): Promise<void>
}

export function buildCodevalancheZCodeSubscriptionRegistry(
  apiKey: string,
  generatedAt = Date.now(),
): CodevalancheZCodeSubscriptionRegistry {
  return {
    revision: ZCODE_PROVIDER_REVISION,
    generatedAt,
    providers: [{
      providerId: CODEVALANCHE_ZCODE_CODING_PLAN_PROVIDER_ID,
      kind: "anthropic",
      apiFormat: "anthropic-messages",
      label: "Z.ai Coding Plan",
      source: "ephemeral",
      baseURL: "https://api.z.ai/api/anthropic",
      apiKey: { source: "inline", value: apiKey },
      apiKeyRequired: true,
      models: [
        {
          modelId: "GLM-5.2",
          label: "GLM-5.2",
          contextWindow: 1_000_000,
          maxOutputTokens: 64_000,
          supportsTools: true,
          reasoning: {
            enabled: true,
            defaultLevel: "max",
            levels: [
              { value: "max", label: "Max" },
              { value: "high", label: "High" },
              { value: "nothink", label: "No thinking" },
            ],
            providerOptionsByLevel: {
              max: {
                anthropic: {
                  effort: "max",
                  thinking: { type: "enabled", budgetTokens: 32_000 },
                },
              },
              high: {
                anthropic: {
                  effort: "high",
                  thinking: { type: "enabled", budgetTokens: 16_000 },
                },
              },
              nothink: { anthropic: { thinking: { type: "disabled" } } },
            },
          },
        },
        {
          modelId: "GLM-5-Turbo",
          label: "GLM-5-Turbo",
          contextWindow: 200_000,
          maxOutputTokens: 64_000,
          supportsTools: true,
          reasoning: {
            enabled: true,
            defaultLevel: "high",
            levels: [
              { value: "high", label: "On" },
              { value: "nothink", label: "Off" },
            ],
            providerOptionsByLevel: {
              high: { anthropic: { thinking: { type: "enabled" } } },
              nothink: { anthropic: { thinking: { type: "disabled" } } },
            },
          },
        },
      ],
    }],
  }
}

export function resolveCodevalancheZCodeSubscriptionVariant(
  modelId: string,
  effort: TextModelReasoningEffort | undefined,
): "max" | "high" | "nothink" {
  const capability = getCodevalancheZaiModelCapability(modelId)
  if (!capability) throw new Error(`zcode_model_unsupported:${modelId}`)
  const resolved = effort ?? capability.defaultReasoningEffort
  if (!capability.supportedReasoningEfforts.includes(resolved as never)) {
    throw new Error(`zcode_reasoning_effort_unsupported:${capability.modelId}:${resolved}`)
  }
  if (resolved === "low") return "nothink"
  if (resolved === "extra_high") return "max"
  return "high"
}

/**
 * The product's thought level, spelled the way ZCode 0.16.9's model selection
 * spells it. `model.options.reasoningLevel` is REQUIRED for any model that
 * declares reasoning levels; the sibling `thoughtLevel` session setting is not
 * a substitute and a request without it is refused
 * `-32603 invalid_model_request "Reasoning level is required for <p>/<m>"`.
 *
 * The values are not free: ZCode's own built-in rule for `anthropic-messages`
 * maps `"disabled"` to `{thinking:{type:"disabled"}}` and any other value to
 * `{thinking:{type:"adaptive"}, output_config:{effort:<value>}}`, so "high" and
 * "max" reach Z.ai as the efforts the previous inline registry sent explicitly.
 */
const CODEVALANCHE_ZCODE_REASONING_LEVEL_BY_VARIANT = {
  nothink: "disabled",
  high: "high",
  max: "max",
} as const satisfies Record<CodevalancheZCodeSubscriptionVariant, string>

export type CodevalancheZCodeSubscriptionVariant = "max" | "high" | "nothink"

export function resolveCodevalancheZCodeReasoningLevel(
  variant: CodevalancheZCodeSubscriptionVariant,
): string {
  return CODEVALANCHE_ZCODE_REASONING_LEVEL_BY_VARIANT[variant]
}

/** Levels ordered low -> high, the order ZCode's option spec expects. */
const ZCODE_NATIVE_MODELS = [
  {
    modelId: "GLM-5.2",
    contextWindow: 1_000_000,
    maxOutputTokens: 64_000,
    reasoningLevels: ["disabled", "high", "max"],
  },
  {
    modelId: "GLM-5-Turbo",
    contextWindow: 200_000,
    maxOutputTokens: 64_000,
    reasoningLevels: ["disabled", "high"],
  },
] as const

/**
 * #52 (owner, 11 Oct 2026): ZCode's own answer for the model a session runs.
 * `session/create` (and a session snapshot) carries `settings.model.available[]`
 * with `contextWindow` and `maxOutputTokens` per model, as ZCode resolved them
 * (0.16.9, `tests/codevalanche-desktop-zcode-native-e2e.test.mts`). Null when
 * the snapshot names no window for that model.
 */
export function readCodevalancheZCodeAvailableModelWindow(
  snapshot: unknown,
  modelRef: { readonly providerId: string; readonly modelId: string },
): { readonly windowTokens: number; readonly maxOutputTokens: number | null } | null {
  const record = (value: unknown) => value && typeof value === "object" && !Array.isArray(value) ? value as Record<string, unknown> : {}
  const positive = (value: unknown) => Number.isSafeInteger(value) && (value as number) > 0 ? value as number : null
  const available = record(record(record(snapshot).settings).model).available
  if (!Array.isArray(available)) return null
  const row = available.map(record).find(item => {
    const ref = record(item.ref)
    return ref.modelId === modelRef.modelId && (typeof ref.providerId !== "string" || ref.providerId === modelRef.providerId)
  })
  const windowTokens = positive(row?.contextWindow)
  return windowTokens === null ? null : { windowTokens, maxOutputTokens: positive(row?.maxOutputTokens) }
}

/**
 * ZCode 0.16.9 loads providers from two files at startup and no longer accepts
 * an inline registry over the wire (`workspace/updateProviderRegistry` answers
 * `-32601 Method not found`). This is the PERSONAL half, written into the
 * task's own owned home so the run never sees, and never edits, the owner's
 * real `~/.zcode/v2/provider_config.json`.
 *
 * Only `providerModelRules` is used, not `manualProviderModelRules`: the sparse
 * overlay keeps ZCode's own baseline for everything we do not have an opinion
 * about, while the manual form would freeze a full copy of a schema that is
 * theirs to change.
 */
export function buildCodevalancheZCodePersonalProviderConfig(
  apiKey: string,
): CodevalancheZCodePersonalProviderConfig {
  return {
    schemaVersion: 1,
    config: {
      providerOrder: [CODEVALANCHE_ZCODE_NATIVE_PROVIDER_ID],
      providerConfigRules: {
        providerRules: [{
          providerId: CODEVALANCHE_ZCODE_NATIVE_PROVIDER_ID,
          templateId: null,
          providerName: CODEVALANCHE_ZCODE_NATIVE_PROVIDER_ID,
          enabled: true,
          config: {
            group: "standard-personal",
            visibility: "visible",
            access: { type: "zhipu-coding-plan-api-key", apiKey },
            api: { type: "anthropic-messages", baseUrl: "https://api.z.ai/api/anthropic" },
            personalModelIds: ZCODE_NATIVE_MODELS.map((model) => model.modelId),
            modelOrder: ZCODE_NATIVE_MODELS.map((model) => model.modelId),
          },
        }],
      },
      modelConfigRules: {
        providerModelRules: ZCODE_NATIVE_MODELS.map((model) => ({
          providerId: CODEVALANCHE_ZCODE_NATIVE_PROVIDER_ID,
          modelId: model.modelId,
          config: {
            enabled: true,
            properties: {
              contextWindow: model.contextWindow,
              supportsToolCall: true,
            },
            optionSpecs: {
              reasoningLevel: { values: [...model.reasoningLevels] },
              maxOutputTokens: { max: model.maxOutputTokens },
            },
          },
        })),
        manualProviderModelRules: [],
      },
    },
  }
}

function parseCliVersion(value: string): readonly number[] | null {
  const match = /^(\d+)\.(\d+)\.(\d+)/u.exec(value.trim())
  return match ? [Number(match[1]), Number(match[2]), Number(match[3])] : null
}

function compareCliVersions(left: readonly number[], right: readonly number[]): number {
  for (let index = 0; index < 3; index += 1) {
    const difference = (left[index] ?? 0) - (right[index] ?? 0)
    if (difference !== 0) return difference
  }
  return 0
}

export function isCodevalancheZCodeCliVersionSupported(version: string): boolean {
  const parsed = parseCliVersion(version)
  if (!parsed) return false
  const min = parseCliVersion(CODEVALANCHE_ZCODE_SUPPORTED_CLI_RANGE.min)!
  const maxExclusive = parseCliVersion(CODEVALANCHE_ZCODE_SUPPORTED_CLI_RANGE.maxExclusive)!
  return compareCliVersions(parsed, min) >= 0 && compareCliVersions(parsed, maxExclusive) < 0
}

/**
 * The sentence the owner reads. It names the installed version and the range,
 * because the failure it replaces - an app that updated itself overnight and
 * broke every run with `zcode_protocol_process_closed` - told them nothing.
 */
export function describeCodevalancheZCodeCliVersionRefusal(input: {
  version: string
  versionSource?: "bundle" | "assumed"
}): string {
  const range = CODEVALANCHE_ZCODE_SUPPORTED_CLI_RANGE.label
  if (input.versionSource !== "bundle") {
    return `Codevalanche could not read the installed ZCode version, and it only runs ZCode ${range}. Reinstall or repair ZCode, or keep this task on another harness.`
  }
  return `Codevalanche runs ZCode ${range}. The installed ZCode is ${input.version}, whose agent protocol Codevalanche has not been verified against. Update Codevalanche, or keep this task on another harness.`
}

export function buildCodevalancheZCodeSubscriptionSafeEnv(
  source: Record<string, string | undefined>,
): Record<string, string> {
  const safe = createCodevalancheHarnessEnvironment({ harness: "zcode", source })
  safe.ELECTRON_RUN_AS_NODE = "1"
  safe.NO_COLOR = "1"
  return safe
}
