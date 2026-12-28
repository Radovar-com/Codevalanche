import {
  resolveCodevalancheProviderDriverAlias,
  type CodevalancheProviderDriverId,
} from "./providerIdentity.ts"
import type { CodevalancheHarnessId } from "./codevalancheHarnessIds.ts"
import type { ModelChoice } from "../generated/contracts/agent-message/run-notices.ts"

/**
 * Minimal contracts for naming a provider connection and a model selection.
 *
 * Deliberately absent, because each already has an owner elsewhere: this module
 * grants no authority, selects no executor, owns no process or session, decides
 * no cost, and reads no credential. It only says which account and which model a
 * caller is talking about.
 */

export const CODEVALANCHE_AUTO_MODEL_SENTINELS = ["auto", "codevalanche-auto"] as const

/** The two spellings that mean "let Codevalanche choose" rather than naming a model. */
export type CodevalancheAutoModelSentinel = (typeof CODEVALANCHE_AUTO_MODEL_SENTINELS)[number]

export function isCodevalancheAutoModelSentinel(value: string): value is CodevalancheAutoModelSentinel {
  return (CODEVALANCHE_AUTO_MODEL_SENTINELS as readonly string[]).includes(value.trim().toLowerCase())
}

/**
 * Every shape a stored or requested model id can take.
 *
 * A tagged union rather than a nullable driver id: the repository already
 * carries four incompatible readings of "this id names no provider" — null, a
 * typed throw, the string "unknown", and a union of its own — and each of those
 * is derivable from this one while the reverse is not. `unqualified` in
 * particular is a legitimate shape, because ledger rows persist denamespaced
 * model ids next to a separate provider column.
 */
export type CodevalancheModelSelection =
  | {
      readonly kind: "qualified"
      readonly driverId: CodevalancheProviderDriverId
      readonly modelId: string
      readonly qualifiedId: string
    }
  | { readonly kind: "auto"; readonly sentinel: CodevalancheAutoModelSentinel }
  | { readonly kind: "unqualified"; readonly raw: string }
  | { readonly kind: "unknown-prefix"; readonly prefix: string; readonly raw: string }
  | { readonly kind: "empty-model"; readonly driverId: CodevalancheProviderDriverId; readonly raw: string }

/**
 * Classify a model id without inventing a provider for it.
 *
 * Splits at the first colon and keeps the suffix byte-for-byte: local runtimes
 * treat model ids as case-sensitive and their tags carry colons of their own,
 * so `creator-local:qwen2.5:0.5b` selects `creator-local` and the model
 * `qwen2.5:0.5b`. Total over every input, including empty and colon-only.
 */
export function classifyCodevalancheModelSelection(value: string): CodevalancheModelSelection {
  const trimmed = value.trim()
  const lowered = trimmed.toLowerCase()
  if ((CODEVALANCHE_AUTO_MODEL_SENTINELS as readonly string[]).includes(lowered)) {
    return { kind: "auto", sentinel: lowered as CodevalancheAutoModelSentinel }
  }

  const separatorIndex = trimmed.indexOf(":")
  if (separatorIndex < 0) return { kind: "unqualified", raw: trimmed }

  const prefix = trimmed.slice(0, separatorIndex)
  const driverId = resolveCodevalancheProviderDriverAlias(prefix)
  if (!driverId) return { kind: "unknown-prefix", prefix, raw: trimmed }

  const modelId = trimmed.slice(separatorIndex + 1)
  if (modelId.length === 0) return { kind: "empty-model", driverId, raw: trimmed }

  return { kind: "qualified", driverId, modelId, qualifiedId: `${driverId}:${modelId}` }
}

/**
 * Do two stored ids name the same model, however their driver is spelled?
 *
 * DEFECT THIS PREVENTS (live register #52, 10 Oct 2026): a run records its
 * selection as `claude:claude-opus-5-5` while its choice rebuilds the id from
 * the driver, `anthropic-cli:claude-opus-5-5`. A plain string comparison said
 * "different model", so the handoff dropped Claude's observed window. Both
 * sides go through the one alias resolver above; an id that names no single
 * model (auto, unqualified, unknown prefix) never equals anything.
 */
export function isSameCodevalancheModelSelection(left: string | null | undefined, right: string | null | undefined): boolean {
  if (typeof left !== "string" || typeof right !== "string") return false
  const a = classifyCodevalancheModelSelection(left)
  const b = classifyCodevalancheModelSelection(right)
  return a.kind === "qualified" && b.kind === "qualified" && a.qualifiedId === b.qualifiedId
}

/** The driver a selection names, or null when it names none. */
export function readCodevalancheModelSelectionDriverId(
  selection: CodevalancheModelSelection,
): CodevalancheProviderDriverId | null {
  return selection.kind === "qualified" ? selection.driverId : null
}

/**
 * An opaque handle for one configured account or endpoint on one driver.
 *
 * Opaque on purpose: an id that can be split back into a driver becomes a
 * registry that picks the executor. The driver and non-secret binding travel
 * beside the id, never inside it.
 */
export type CodevalancheProviderInstanceId = string & {
  readonly __codevalancheProviderInstanceId: "codevalanche-provider-instance-id"
}

/** @deprecated Wire-compatible name retained while connectionId fields migrate. */
export type CodevalancheConnectionId = CodevalancheProviderInstanceId

// ---------------------------------------------------------------------------
// The operational choice: connection + model + options.
// ---------------------------------------------------------------------------

/**
 * The run input a caller resolved: which connection, which model, which
 * per-run options. It NAMES that input and nothing else — it grants no
 * authority, owns no session or process, and serializes no secret. Every
 * field is plain JSON data; `options` is absent rather than undefined so the
 * choice survives a JSON round-trip byte-for-byte (Mobile reads it over the
 * wire).
 *
 * The keys and their types are Rust's; here plain text becomes this app's
 * closed names. `connectionId` is a legacy wire key: its value is the canonical
 * provider-instance id. `modelId` is the driver-local id, byte-for-byte (the
 * qualified id's suffix).
 *
 * `harnessId` is the EXPLICIT harness family this run executes through (owner
 * decision 2026-08-17: selection is `connection × model × harness`, exact, no
 * alias, no silent fallback). Rust always has one; it is absent on legacy
 * choices, which keep today's driver-derived routing. A present value must name
 * one registered harness (`CODEVALANCHE_HARNESS_IDS`) and is validated at the
 * runtime boundary, never coerced.
 *
 * `harnessConnectionId` is the harness's OWN connection when it differs from
 * the model connection: two distinct authorities (a local model can run through
 * a separately authenticated Claude Code). Absent means the harness runs on its
 * default installed identity. `options` are opaque per-run options named by the
 * caller; never interpreted here.
 */
export type CodevalancheModelChoice = Omit<NamedChoice, "harnessId"> & Partial<Pick<NamedChoice, "harnessId">>

type ModelChoiceNames = {
  connectionId: CodevalancheProviderInstanceId
  driverId: CodevalancheProviderDriverId
  harnessId: CodevalancheHarnessId
  harnessConnectionId: CodevalancheProviderInstanceId
}
type NamedChoice = {
  [K in keyof ModelChoice]: K extends keyof ModelChoiceNames ? ModelChoiceNames[K] | Exclude<ModelChoice[K], string> : ModelChoice[K]
}

/** Stable native default intent. Configuration evidence is captured privately at admission. */
export type CodevalancheAgentDefaultChoice = {
  readonly kind: "agent_default"
  readonly connectionId: CodevalancheProviderInstanceId
  readonly driverId: CodevalancheProviderDriverId
  readonly harnessId: NonNullable<CodevalancheModelChoice["harnessId"]>
  /** A native default uses its own connection; separate harness billing is forbidden. */
  readonly harnessConnectionId?: never
  readonly options?: Readonly<Record<string, unknown>>
  readonly modelId?: never
  readonly selectedModelId?: never
}

/** Descriptive persisted selection; each executor qualifies its supported arm. */
export type CodevalancheRunModelChoice = CodevalancheModelChoice | CodevalancheAgentDefaultChoice

/** Discriminator only. A tag does not validate the default tuple or grant execution. */
export function isCodevalancheAgentDefaultRunChoice(value: unknown): value is CodevalancheAgentDefaultChoice {
  return Boolean(value && typeof value === "object" && "kind" in value && value.kind === "agent_default")
}
