import {
  resolveCodevalancheProviderDriverAlias,
  type CodevalancheProviderDriverId,
} from "./providerIdentity.ts"
import type { CodevalancheHarnessId } from "./codevalancheHarnessIds.ts"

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

export type CodevalancheProviderInstanceBinding =
  | { readonly kind: "account"; readonly accountRef: string | null }
  | { readonly kind: "endpoint"; readonly endpointRef: string }

/** Stable identity input only. It carries no credential, scope or authority. */
export type CodevalancheProviderInstanceIdentity = {
  readonly driverId: CodevalancheProviderDriverId
  readonly binding: CodevalancheProviderInstanceBinding
}

export type CodevalancheProviderInstance = {
  readonly providerInstanceId: CodevalancheProviderInstanceId
  readonly driverId: CodevalancheProviderDriverId
  readonly binding: CodevalancheProviderInstanceBinding
}

export type CodevalancheProviderInstanceRefusal =
  | "binding_kind_invalid"
  | "account_ref_invalid"
  | "endpoint_ref_invalid"
  | "endpoint_ref_empty"

export class CodevalancheProviderInstanceError extends Error {
  readonly code: CodevalancheProviderInstanceRefusal

  constructor(code: CodevalancheProviderInstanceRefusal, detail: string) {
    super(`codevalanche_provider_instance_${code}: ${detail}`)
    this.name = "CodevalancheProviderInstanceError"
    this.code = code
  }
}

/**
 * Which account, and whether its credential has since changed.
 *
 * Carries no token, no refresh token and no secret path. `credentialScope` is an
 * opaque digest supplied by whoever already computes one — it answers "must this
 * be re-verified", never "what is the credential".
 */
export type CodevalancheAccountIdentity = {
  /** The driver this account belongs to. */
  readonly driverId: CodevalancheProviderDriverId
  /** A stable name for the account, or null when the driver cannot name one. */
  readonly accountRef: string | null
  /** Changes whenever the credential rotates. Not an identity, and not a secret. */
  readonly credentialScope: string
}

export type CodevalancheProviderConnection = {
  readonly connectionId: CodevalancheConnectionId
  readonly driverId: CodevalancheProviderDriverId
  readonly account: CodevalancheAccountIdentity
}

// deriveCodevalancheProviderConnection lives in codevalancheProviderConnectionDerivation.ts:
// it is the one crypto consumer in this family, and this module is imported by
// client components, whose bundler must never be handed a node builtin.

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
 */
export type CodevalancheModelChoice = {
  /** Legacy wire key; its value is the canonical provider-instance id. */
  readonly connectionId: CodevalancheProviderInstanceId
  readonly driverId: CodevalancheProviderDriverId
  /** The driver-local model id, byte-for-byte (the qualified id's suffix). */
  readonly modelId: string
  /**
   * The EXPLICIT harness family this run executes through (owner decision
   * 2026-08-17: selection is `connection × model × harness`, exact, no alias,
   * no silent fallback). Absent on legacy choices, which keep today's
   * driver-derived routing; a present value must name one registered harness
   * (`CODEVALANCHE_HARNESS_IDS`) and is validated at the runtime boundary, never coerced.
   */
  readonly harnessId?: CodevalancheHarnessId
  /**
   * The harness's OWN connection when it differs from the model connection —
   * the two are distinct authorities (a local model can run through a
   * separately authenticated Claude Code). Absent means the harness runs on
   * its default installed identity.
   */
  readonly harnessConnectionId?: CodevalancheProviderInstanceId
  /** Opaque per-run options named by the caller; never interpreted here. */
  readonly options?: Readonly<Record<string, unknown>>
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

export type CodevalancheModelChoiceRefusal =
  | "selection_not_qualified"
  | "driver_mismatch"
  | "target_ambiguous"
  | "target_missing"

export class CodevalancheModelChoiceError extends Error {
  readonly code: CodevalancheModelChoiceRefusal
  constructor(code: CodevalancheModelChoiceRefusal, detail: string) {
    super(`codevalanche_model_choice_${code}: ${detail}`)
    this.name = "CodevalancheModelChoiceError"
    this.code = code
  }
}

/**
 * Bind one provider instance to a qualified model selection.
 *
 * Refuses rather than repairs: a selection that names no single model
 * (auto, unqualified, unknown prefix, empty model) cannot become a run input,
 * and a selection naming a different driver than the connection would bind a
 * run to an executor its account does not belong to. Both are typed throws so
 * no caller can read a refusal as a permissive default.
 *
 * Accepts exactly one identity target: a canonical `providerInstance` carrying
 * `providerInstanceId` + `driverId`, or a legacy `connection` carrying
 * `connectionId` + `driverId`. The output remains the legacy wire choice, so
 * callers never have to carry binding or account material just to name a run.
 */
export type CodevalancheModelChoiceTarget =
  | {
      readonly providerInstance: Pick<
        CodevalancheProviderInstance,
        "providerInstanceId" | "driverId"
      >
      readonly connection?: never
    }
  | {
      readonly providerInstance?: never
      readonly connection: Pick<CodevalancheProviderConnection, "connectionId" | "driverId">
    }

export function buildCodevalancheModelChoice(input: {
  readonly selection: CodevalancheModelSelection
  readonly options?: Readonly<Record<string, unknown>>
  readonly harnessId?: CodevalancheModelChoice["harnessId"]
  readonly harnessConnectionId?: CodevalancheModelChoice["harnessConnectionId"]
} & CodevalancheModelChoiceTarget): CodevalancheModelChoice {
  const hasProviderInstance = input.providerInstance != null
  const hasConnection = input.connection != null
  if (hasProviderInstance && hasConnection) {
    throw new CodevalancheModelChoiceError(
      "target_ambiguous",
      "A model choice must name exactly one provider instance or legacy connection, not both.",
    )
  }
  if (!hasProviderInstance && !hasConnection) {
    throw new CodevalancheModelChoiceError(
      "target_missing",
      "A model choice must name one provider instance or legacy connection.",
    )
  }

  const target = hasProviderInstance
    ? input.providerInstance!
    : {
        providerInstanceId: input.connection!.connectionId,
        driverId: input.connection!.driverId,
      }
  const { selection } = input
  if (selection.kind !== "qualified") {
    throw new CodevalancheModelChoiceError(
      "selection_not_qualified",
      `A "${selection.kind}" selection names no single model, so it cannot name a run input.`,
    )
  }
  if (selection.driverId !== target.driverId) {
    throw new CodevalancheModelChoiceError(
      "driver_mismatch",
      `The selection names driver "${selection.driverId}" but the provider instance belongs to "${target.driverId}".`,
    )
  }
  return {
    connectionId: target.providerInstanceId,
    driverId: selection.driverId,
    modelId: selection.modelId,
    ...(input.harnessId !== undefined ? { harnessId: input.harnessId } : {}),
    ...(input.harnessConnectionId !== undefined
      ? { harnessConnectionId: input.harnessConnectionId }
      : {}),
    ...(input.options !== undefined ? { options: input.options } : {}),
  }
}
