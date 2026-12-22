import type { DesktopLocalModelOption } from "./codevalancheDesktopModelPickerBridge.ts"
import { CODEVALANCHE_HARNESS_DEFAULT_MODEL_ID } from "../ai/codevalancheHarnessDefaultModel.ts"
import { findCodevalancheRemoteModelCatalogEntry } from "../ai/codevalancheRemoteModelCatalog.ts"
import {
  CODEVALANCHE_CLAUDE_CODE_ULTRACODE_EFFORT,
  readCodevalancheDesktopClaudeCliLiveModel,
} from "./codevalancheDesktopClaudeCliLiveModels.ts"

/** Provider id for the subscription/CLI path (distinct from API-key `anthropic`). */
export const CODEVALANCHE_DESKTOP_CLAUDE_CLI_PROVIDER_ID = "anthropic-cli"

/**
 * Claude Code's own name for its Default item (`initialize` models, `value:
 * "default"`). Owner, 12 Oct 2026: no list offers it any more; it names a
 * saved selection only until Claude Code says which model its Default is.
 */
const CODEVALANCHE_CLAUDE_CLI_DEFAULT_MODEL_LABEL = "Default (recommended)"

export type CodevalancheDesktopClaudeCliReasoningEffort = string

export type CodevalancheDesktopClaudeCliModelCapability = {
  qualifiedModelId: string
  cliModelId: string
  label: string
  supportedReasoningEfforts: readonly CodevalancheDesktopClaudeCliReasoningEffort[]
  defaultReasoningEffort: CodevalancheDesktopClaudeCliReasoningEffort | null
}

/**
 * Static fallback only, used until the installed CLI has answered `initialize`
 * (codevalancheDesktopClaudeCliLiveModels.ts). These are the `--effort` levels
 * Claude Code 2.1.x accepts. Ultracode is deliberately absent here: Claude Code
 * offers it only while its own `get_settings` reports `ultracodeAvailable`, so
 * it appears once that live answer exists, never from this table.
 */
const CLAUDE_FULL_REASONING_EFFORTS = [
  "low",
  "medium",
  "high",
  "xhigh",
  "max",
] as const satisfies readonly CodevalancheDesktopClaudeCliReasoningEffort[]

/** Official Haiku 5.5 API effort contract, separate from CLI workflow settings. */
const CODEVALANCHE_CLAUDE_HAIKU_55_API_REASONING_EFFORTS = ["low", "medium", "high", "xhigh", "max"] as const

/**
 * Single source of truth for selectable Claude Code models and their STATIC
 * fallback effort capability (what the CLI declares wins once observed, see
 * `getCodevalancheDesktopClaudeCliModelCapability`). Haiku 4.5 has no effort
 * surface or CLI flag. Concrete models only (owner, 12 Oct 2026): the
 * harness's Default is not a row here, see below.
 *
 * `defaultReasoningEffort` is null on every row on purpose: Claude Code owns its
 * default (and the user's own `effortLevel` setting). Codevalanche shows
 * "Default" and sends no `--effort` until the user picks a level.
 */
export const CODEVALANCHE_DESKTOP_CLAUDE_CLI_MODEL_CAPABILITIES:
readonly CodevalancheDesktopClaudeCliModelCapability[] = [
  {
    qualifiedModelId: "claude:claude-haiku-4-5-20251001",
    cliModelId: "claude-haiku-4-5-20251001",
    label: "Haiku 4.5",
    supportedReasoningEfforts: [],
    defaultReasoningEffort: null,
  },
  {
    qualifiedModelId: "claude:claude-fable-5-2",
    cliModelId: "claude-fable-5-2",
    label: "Fable 5.2",
    supportedReasoningEfforts: CLAUDE_FULL_REASONING_EFFORTS,
    defaultReasoningEffort: null,
  },
  {
    qualifiedModelId: "claude:claude-fable-5-1",
    cliModelId: "claude-fable-5-1",
    label: "Fable 5.1",
    supportedReasoningEfforts: CLAUDE_FULL_REASONING_EFFORTS,
    defaultReasoningEffort: null,
  },
  {
    qualifiedModelId: "claude:claude-opus-5",
    cliModelId: "claude-opus-5",
    label: "Opus 5",
    supportedReasoningEfforts: CLAUDE_FULL_REASONING_EFFORTS,
    defaultReasoningEffort: null,
  },
  {
    qualifiedModelId: "claude:claude-fable-5",
    cliModelId: "claude-fable-5",
    label: "Fable 5",
    supportedReasoningEfforts: CLAUDE_FULL_REASONING_EFFORTS,
    defaultReasoningEffort: null,
  },
  {
    qualifiedModelId: "claude:claude-opus-4-8",
    cliModelId: "claude-opus-4-8",
    label: "Opus 4.8",
    supportedReasoningEfforts: CLAUDE_FULL_REASONING_EFFORTS,
    defaultReasoningEffort: null,
  },
  {
    qualifiedModelId: "claude:claude-sonnet-5",
    cliModelId: "claude-sonnet-5",
    label: "Sonnet 5",
    supportedReasoningEfforts: CLAUDE_FULL_REASONING_EFFORTS,
    defaultReasoningEffort: null,
  },
  {
    qualifiedModelId: "claude:claude-opus-4-7",
    cliModelId: "claude-opus-4-7",
    label: "Opus 4.7",
    supportedReasoningEfforts: CLAUDE_FULL_REASONING_EFFORTS,
    defaultReasoningEffort: null,
  },
  // New documented rows extend the catalog without changing its legacy order.
  {
    qualifiedModelId: "claude:claude-opus-5-6",
    cliModelId: "claude-opus-5-6",
    label: "Opus 5.6",
    supportedReasoningEfforts: CLAUDE_FULL_REASONING_EFFORTS,
    defaultReasoningEffort: null,
  },
  {
    qualifiedModelId: "claude:claude-opus-5-5",
    cliModelId: "claude-opus-5-5",
    label: "Opus 5.5",
    supportedReasoningEfforts: CLAUDE_FULL_REASONING_EFFORTS,
    defaultReasoningEffort: null,
  },
  {
    qualifiedModelId: "claude:claude-sonnet-5-6",
    cliModelId: "claude-sonnet-5-6",
    label: "Sonnet 5.6",
    supportedReasoningEfforts: CLAUDE_FULL_REASONING_EFFORTS,
    defaultReasoningEffort: null,
  },
  {
    qualifiedModelId: "claude:claude-sonnet-5-5",
    cliModelId: "claude-sonnet-5-5",
    label: "Sonnet 5.5",
    supportedReasoningEfforts: CLAUDE_FULL_REASONING_EFFORTS,
    defaultReasoningEffort: null,
  },
  {
    qualifiedModelId: "claude:claude-haiku-5-5",
    cliModelId: "claude-haiku-5-5",
    label: "Haiku 5.5",
    supportedReasoningEfforts: CODEVALANCHE_CLAUDE_HAIKU_55_API_REASONING_EFFORTS,
    defaultReasoningEffort: null,
  },
]

/**
 * The effort capability of one Claude model: what the installed Claude Code
 * declared for it in its `initialize` answer when that has been observed
 * (optionally for one connection), otherwise the static row above. A model the
 * CLI declares without effort support gets an empty list, which means no
 * effort control and no `--effort` flag.
 *
 * Where the same probe's `get_settings` reported Ultracode available for the
 * model, Claude Code's own `--effort ultracode` token follows Max, as Claude's
 * own effort menu adds its Ultracode stop after Max.
 */
export function getCodevalancheDesktopClaudeCliModelCapability(
  modelId: string | null | undefined,
  options: { readonly connectionId?: string | null; readonly staticOnly?: boolean } = {},
): CodevalancheDesktopClaudeCliModelCapability | null {
  const normalized = modelId?.trim().toLowerCase()
  if (!normalized) return null
  const unqualified = normalized.startsWith("claude:")
    ? normalized.slice("claude:".length)
    : normalized
  const builtin = [...CODEVALANCHE_DESKTOP_CLAUDE_CLI_MODEL_CAPABILITIES, CODEVALANCHE_DESKTOP_CLAUDE_CLI_HARNESS_DEFAULT_CAPABILITY].find((capability) => (
    capability.qualifiedModelId.toLowerCase() === normalized
    || capability.cliModelId.toLowerCase() === unqualified
  )) ?? null
  // W7-MODELS: the signed model catalog names a model (or its levels) this
  // build's table does not; its row wins over the built-in one, and the CLI's
  // own declaration below still wins over both.
  const pinned = options.staticOnly ? builtin : readClaudeCatalogCapability(unqualified, builtin)
  const live = options.staticOnly ? null : readCodevalancheDesktopClaudeCliLiveModel(unqualified, options.connectionId)
  if (!live) return pinned
  return {
    qualifiedModelId: pinned?.qualifiedModelId ?? `claude:${live.modelId}`,
    cliModelId: pinned?.cliModelId ?? live.modelId,
    label: pinned?.label ?? live.displayName ?? live.modelId,
    supportedReasoningEfforts: live.ultracodeAvailable === true && live.supportedEffortLevels.length > 0
      ? [...live.supportedEffortLevels, CODEVALANCHE_CLAUDE_CODE_ULTRACODE_EFFORT]
      : live.supportedEffortLevels,
    defaultReasoningEffort: null,
  }
}

function readClaudeCatalogCapability(
  unqualified: string,
  builtin: CodevalancheDesktopClaudeCliModelCapability | null,
): CodevalancheDesktopClaudeCliModelCapability | null {
  if (unqualified === "default" || unqualified === CODEVALANCHE_HARNESS_DEFAULT_MODEL_ID) return builtin
  const entry = findCodevalancheRemoteModelCatalogEntry(`claude:${builtin?.cliModelId ?? unqualified}`)
  if (!entry || entry.provider !== CODEVALANCHE_DESKTOP_CLAUDE_CLI_PROVIDER_ID) return builtin
  const cliModelId = builtin?.cliModelId ?? entry.id.slice(entry.id.indexOf(":") + 1)
  return {
    qualifiedModelId: builtin?.qualifiedModelId ?? `claude:${cliModelId}`,
    cliModelId,
    label: entry.label,
    supportedReasoningEfforts: entry.reasoningEfforts ?? builtin?.supportedReasoningEfforts ?? [],
    // Claude Code owns its default level; see the table above.
    defaultReasoningEffort: null,
  }
}

/**
 * The selectable Claude models exposed through the subscription/CLI path.
 * Ids are `claude:<alias>` so the agent router can dispatch on the prefix and
 * the provider can pass the alias straight to `claude --model`.
 */
export const CODEVALANCHE_DESKTOP_CLAUDE_CLI_MODELS: readonly DesktopLocalModelOption[] =
  CODEVALANCHE_DESKTOP_CLAUDE_CLI_MODEL_CAPABILITIES.map(toModelOption)

function toModelOption(capability: CodevalancheDesktopClaudeCliModelCapability): DesktopLocalModelOption {
  return {
    id: capability.qualifiedModelId,
    label: capability.label,
    providerId: CODEVALANCHE_DESKTOP_CLAUDE_CLI_PROVIDER_ID,
    requiresApiKey: false,
    isLocalOfflineCapable: false,
    isStaticPlaceholder: false,
  }
}

/**
 * Owner, 12 Oct 2026 (what "Default" means is not clear): Claude's Default
 * (#120) is no longer a row of any list, the same as Codex's. A conversation,
 * automation or app default that already holds it still resolves through the
 * stored-only row below and launches with no `--model`, so Claude Code
 * resolves its own default; the models answer names the row after the model
 * Claude Code declares for it (codevalancheDesktopClaudeCliModelDeclarations.ts).
 * Its capability stays readable so a saved run keeps its levels.
 */
const CODEVALANCHE_DESKTOP_CLAUDE_CLI_HARNESS_DEFAULT_CAPABILITY: CodevalancheDesktopClaudeCliModelCapability = {
  qualifiedModelId: `claude:${CODEVALANCHE_HARNESS_DEFAULT_MODEL_ID}`,
  cliModelId: CODEVALANCHE_HARNESS_DEFAULT_MODEL_ID,
  label: CODEVALANCHE_CLAUDE_CLI_DEFAULT_MODEL_LABEL,
  supportedReasoningEfforts: CLAUDE_FULL_REASONING_EFFORTS,
  defaultReasoningEffort: null,
}
