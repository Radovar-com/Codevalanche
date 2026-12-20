import { ApplicationError } from "../../errors/applicationError.ts"
import { getEnvironment } from '../../config/environment.ts'
/**
 * The managed local engine's binding to the EngineLoadPlan contract.
 *
 * Codevalanche spawns its inference engine as a child process, and until now the
 * environment of that child WAS the tuning: the spawn copied a handful of
 * `CODEVALANCHE_MANAGED_ENGINE_*` variables through an allowlist, and the child read
 * them back one at a time wherever it happened to need them. Nothing in that
 * arrangement could be versioned, refused, reviewed or reproduced — a load plan
 * had no representation, so it had no test either.
 *
 * This module is that representation's only door in and out of the environment.
 * It does two things and nothing else:
 *
 *   1. READS the environment into a versioned `EngineLoadPlan` (plus one plan
 *      overlay per per-model GPU-layer override, which is what the prefixed
 *      variables have always been).
 *   2. DERIVES the child's tuning environment back FROM those plans, after
 *      checking that this engine can honour every field they state.
 *
 * The environment therefore stops being the configuration and becomes the wire
 * format of the plan. There is no second channel: the spawn no longer copies a
 * tuning variable through, and the runtime no longer reads one directly.
 *
 * BEHAVIOR NOTES, stated because "byte-identical" is a claim and claims need
 * their edges written down:
 *   - For the DEFAULT plan (no tuning variable set at all) the derived
 *     environment is exactly what the old allowlist produced, key for key.
 *   - The derivation emits the plan, not the spelling that produced it. The
 *     engine has always read `cpu`, `false`, `off`, `none` and `0` as the same
 *     CPU request, and an explicit `auto` as the same request as no variable at
 *     all; the derived environment states the one canonical form. What the child
 *     resolves is unchanged — the alias channel is what disappears.
 *   - A value the plan cannot read is now REFUSED instead of forwarded. It used
 *     to travel to the child and quietly resolve to `auto` there, which is a
 *     silent drop: the user asked for a placement and got a different one with
 *     nothing said. Refusing before the spawn is the fail-closed direction.
 *
 * THE HARDWARE SEAM (owner directive step 6, groundwork). A caller MAY supply a
 * hardware-fingerprint document, and the read then derives `gpuBackend` and
 * `gpuLayers` from what was MEASURED instead of leaving them at the contract
 * defaults. Three laws, in order:
 *
 *   1. PRECEDENCE: the environment, when it states a field, WINS — the derived
 *      value fills only fields the environment says nothing about. An operator
 *      who typed a placement is never silently contradicted by a probe; and
 *      because the environment wins, its refusals win too (a malformed tuning
 *      variable still refuses the read even when a fingerprint is supplied).
 *   2. NOTHING SUPPLIED, NOTHING CHANGED: without a supplied document this
 *      function is byte-identical to what it was before the seam existed.
 *   3. FAIL CLOSED: the document is UNTRUSTED and passes
 *      `readCodevalancheDesktopHardwareFingerprintDocument` — the same wire door the
 *      Rust satellite is graded by — or the read refuses. A fingerprint nobody
 *      can validate never becomes a placement decision.
 */

import {
  ENGINE_LOAD_PLAN_DEFAULT,
  assertEngineLoadPlanHonoured,
  describeEngineLoadPlanRefusal,
  readEngineLoadPlan,
  type EngineLoadPlan,
  type EngineLoadPlanGpuLayers,
  type EngineLoadPlanOutcome,
} from "../../ai/engineLoadPlan.ts"
import {
  readCodevalancheDesktopHardwareFingerprintDocument,
  type CodevalancheDesktopHardwareFingerprint,
  type CodevalancheDesktopLocalModelAutotuneReceipt,
} from "../codevalancheDesktopHardwareFingerprint.ts"
import {
  runCodevalancheRustHardwareAutotune,
  runCodevalancheRustHardwareDiscovery,
  type CodevalancheRustHardwareHostOptions,
} from "../codevalancheDesktopRustHardwareClient.ts"
import {
  CODEVALANCHE_MANAGED_ENGINE_GPU_ENV,
  CODEVALANCHE_MANAGED_ENGINE_GPU_LAYERS_ENV,
  CODEVALANCHE_MANAGED_ENGINE_GPU_LAYERS_PREFIX,
  CODEVALANCHE_MANAGED_ENGINE_REQUIRE_GPU_ENV,
} from "./codevalancheDesktopManagedLocalEngineConfig.ts"
import type {
  CodevalancheManagedEngineGpuLayersRequest,
  CodevalancheManagedEngineGpuRequest,
  CodevalancheManagedEngineRuntimeDiagnostics,
} from "../codevalancheDesktopManagedLocalEngineTypes.ts"
import type { CodevalancheDesktopLocalAiCatalogModelKvHeader } from "../codevalancheDesktopLocalAiCatalogKvHeaderContract.ts"

/**
 * The plan fields this engine's spawn seam can actually act on today.
 *
 * Everything the contract can express and this list omits — model revision,
 * quantization, tensor split, context, batch, microbatch, KV cache type, slots,
 * memory budget — is not reachable through the child's environment in this
 * build. A plan that states one of them at a non-default value is refused by
 * name rather than spawned with the field dropped. Widening this list means
 * teaching the engine to honour the field first; it is not a knob.
 */
export const CODEVALANCHE_MANAGED_ENGINE_SPAWN_HONOURED_LOAD_PLAN_FIELDS = [
  "engine",
  "gpuBackend",
  "gpuLayers",
  "requireGpuBackend",
] as const

/** The spellings the engine has always accepted as "put nothing on the GPU". */
const CODEVALANCHE_MANAGED_ENGINE_CPU_BACKEND_SPELLINGS = ["cpu", "false", "off", "none", "0"] as const

/** `<min>-<max>`, either bound optional — the layer-range grammar the engine already accepted. */
const CODEVALANCHE_MANAGED_ENGINE_GPU_LAYER_RANGE = /^(\d+)?\s*-\s*(\d+)?$/

type CodevalancheManagedEngineModelLoadPlanOverride = {
  /** The sanitized model key the prefixed variable named, e.g. `QWEN3_CODER_30B`. */
  readonly modelEnvKeySuffix: string
  readonly plan: EngineLoadPlan
}

/**
 * Everything the environment states about loading, as plans. The base plan
 * applies to every model; an override applies to exactly the model whose
 * sanitized tag it names, and shadows the base plan's layer request for it.
 */
export type CodevalancheManagedEngineLoadPlanSet = {
  readonly base: EngineLoadPlan
  readonly perModel: readonly CodevalancheManagedEngineModelLoadPlanOverride[]
  /**
   * Provenance, present ONLY when a hardware fingerprint was supplied to the
   * read: the plan fields the DERIVATION decided because the environment said
   * nothing about them. A field the environment stated never appears here —
   * that is the precedence rule made auditable. Absent (not `[]`) when no
   * fingerprint was supplied, so the no-hardware read stays byte-identical.
   */
  readonly hardwareDerivedFields?: readonly CodevalancheManagedEngineHardwareDerivedField[]
}

/** The only plan fields the hardware derivation may decide. `requireGpuBackend` stays a human choice. */
type CodevalancheManagedEngineHardwareDerivedField = "gpuBackend" | "gpuLayers"

/**
 * A supplied hardware authority: an UNTRUSTED fingerprint document from the
 * Rust hardware host that the read validates before deriving anything from it.
 */
export type CodevalancheManagedEngineHardwareAuthority = {
  readonly fingerprintDocument: unknown
}

/**
 * The derivation: measured hardware to load tuning, mirroring the admission
 * judge's own ladder discipline — only OBSERVED evidence produces a positive
 * decision, and `"unknown"` never does.
 *
 *   1. VRAM was READ on some adapter -> the GPU path is proven present: keep
 *      the backend at `auto` (the engine picks cuda/vulkan/metal itself) and
 *      ask for as many layers as FIT (`policy: "max"`). No layer COUNT is ever
 *      derived from bytes: the engine measures the fit, so the number is never
 *      invented here. The saturated-UINT32 defect cannot reach this rung — a
 *      plateau reading is `"unknown"`, not a measurement (the RX 7800 XT case).
 *   2. The probe OBSERVED the adapter list and it is EMPTY -> there is no GPU
 *      to offload to; CPU placement with zero offloaded layers is the truthful
 *      plan, not a fallback.
 *   3. Anything needed is `"unknown"` (unread VRAM, failed or never-run probe)
 *      -> the contract defaults. Unknown never yields a confident answer in
 *      either direction: not a GPU promise, and not a CPU demotion.
 */
export function deriveCodevalancheManagedLocalEngineHardwareTuning(
  fingerprint: CodevalancheDesktopHardwareFingerprint,
): { readonly gpuBackend: EngineLoadPlan["gpuBackend"]; readonly gpuLayers: EngineLoadPlanGpuLayers } {
  if (typeof fingerprint.maxVramBytes === "number") {
    return { gpuBackend: ENGINE_LOAD_PLAN_DEFAULT.gpuBackend, gpuLayers: { kind: "policy", policy: "max" } }
  }
  if (fingerprint.gpuProbeStatus === "observed" && fingerprint.gpus.length === 0) {
    return { gpuBackend: "cpu", gpuLayers: { kind: "count", count: 0 } }
  }
  return { gpuBackend: ENGINE_LOAD_PLAN_DEFAULT.gpuBackend, gpuLayers: ENGINE_LOAD_PLAN_DEFAULT.gpuLayers }
}

/**
 * The model-tag-to-environment-key rule. It lives here because the prefixed
 * variables are per-model plan overlays, so both the reader and the runtime
 * lookup must agree on the same spelling or an override silently misses.
 */
export function sanitizeCodevalancheManagedEngineModelEnvKey(modelTag: string): string {
  return modelTag.toUpperCase().replace(/[^A-Z0-9]+/g, "_").replace(/^_+|_+$/g, "")
}

/**
 * The environment, read as plans. Fail-closed: an unreadable tuning value is a
 * typed refusal, never a default quietly substituted for what was asked.
 *
 * A blank value counts as "not stated" — an emptied variable is how a shell
 * unsets one, and reading "" as a request would make unsetting indistinguishable
 * from asking for something unparseable.
 */
export function readCodevalancheManagedLocalEngineLoadPlanSet(
  sourceEnv: NodeJS.ProcessEnv = getEnvironment(),
  hardware?: CodevalancheManagedEngineHardwareAuthority,
): EngineLoadPlanOutcome<CodevalancheManagedEngineLoadPlanSet> {
  // The supplied document is validated FIRST, so a malformed fingerprint can
  // never be narrowed to "irrelevant because the env stated everything" — a
  // caller holding garbage learns so unconditionally.
  let hardwareFingerprint: CodevalancheDesktopHardwareFingerprint | null = null
  if (hardware !== undefined) {
    hardwareFingerprint = readCodevalancheDesktopHardwareFingerprintDocument(hardware.fingerprintDocument)
    if (hardwareFingerprint === null) {
      return {
        ok: false,
        code: "malformed_plan_field",
        field: "hardwareFingerprint",
        reason:
          "The supplied hardware fingerprint did not pass readCodevalancheDesktopHardwareFingerprintDocument, "
          + "so no tuning may be derived from it. The read is refused rather than quietly falling back to "
          + "the defaults a valid document might have overridden.",
      }
    }
  }

  const gpuBackend = readCodevalancheManagedLocalEngineGpuBackendText(sourceEnv[CODEVALANCHE_MANAGED_ENGINE_GPU_ENV])
  if (gpuBackend === null) {
    return {
      ok: false,
      code: "malformed_plan_field",
      field: "gpuBackend",
      reason: `${CODEVALANCHE_MANAGED_ENGINE_GPU_ENV}="${String(sourceEnv[CODEVALANCHE_MANAGED_ENGINE_GPU_ENV])}" names no backend this engine knows.`,
    }
  }
  const requireGpuBackend = readCodevalancheManagedLocalEngineRequireGpuText(sourceEnv[CODEVALANCHE_MANAGED_ENGINE_REQUIRE_GPU_ENV])
  if (requireGpuBackend === null) {
    return {
      ok: false,
      code: "malformed_plan_field",
      field: "requireGpuBackend",
      reason: `${CODEVALANCHE_MANAGED_ENGINE_REQUIRE_GPU_ENV}="${String(sourceEnv[CODEVALANCHE_MANAGED_ENGINE_REQUIRE_GPU_ENV])}" is neither 1 nor 0.`,
    }
  }
  const baseLayers = readCodevalancheManagedLocalEngineGpuLayersText(sourceEnv[CODEVALANCHE_MANAGED_ENGINE_GPU_LAYERS_ENV])
  if (baseLayers === null) {
    return {
      ok: false,
      code: "malformed_plan_field",
      field: "gpuLayers",
      reason: `${CODEVALANCHE_MANAGED_ENGINE_GPU_LAYERS_ENV}="${String(sourceEnv[CODEVALANCHE_MANAGED_ENGINE_GPU_LAYERS_ENV])}" is not a layer count, range or policy.`,
    }
  }

  // PRECEDENCE, applied field by field: the environment, when it STATES a
  // field (non-blank — a blank variable is how a shell unsets one), wins over
  // the hardware derivation. The derivation fills only the silence. Fields it
  // filled are recorded, so "the probe chose this" is a checkable claim.
  const hardwareDerivedFields: CodevalancheManagedEngineHardwareDerivedField[] = []
  let effectiveGpuBackend = gpuBackend
  let effectiveBaseLayers = baseLayers
  if (hardwareFingerprint !== null) {
    const derived = deriveCodevalancheManagedLocalEngineHardwareTuning(hardwareFingerprint)
    if (!isCodevalancheManagedEngineEnvStated(sourceEnv[CODEVALANCHE_MANAGED_ENGINE_GPU_ENV])) {
      effectiveGpuBackend = derived.gpuBackend
      hardwareDerivedFields.push("gpuBackend")
    }
    if (!isCodevalancheManagedEngineEnvStated(sourceEnv[CODEVALANCHE_MANAGED_ENGINE_GPU_LAYERS_ENV])) {
      effectiveBaseLayers = derived.gpuLayers
      hardwareDerivedFields.push("gpuLayers")
    }
  }

  // Every plan goes through the contract's own reader, so the schema version is
  // settled by the same code path a plan from any other writer would take.
  const base = readEngineLoadPlan({
    ...ENGINE_LOAD_PLAN_DEFAULT,
    engine: "node-llama-cpp",
    gpuBackend: effectiveGpuBackend,
    gpuLayers: effectiveBaseLayers ?? ENGINE_LOAD_PLAN_DEFAULT.gpuLayers,
    requireGpuBackend,
  })
  if (!base.ok) return base

  const perModel: CodevalancheManagedEngineModelLoadPlanOverride[] = []
  for (const key of Object.keys(sourceEnv)) {
    if (!key.startsWith(CODEVALANCHE_MANAGED_ENGINE_GPU_LAYERS_PREFIX)) continue
    const modelEnvKeySuffix = key.slice(CODEVALANCHE_MANAGED_ENGINE_GPU_LAYERS_PREFIX.length)
    const layers = readCodevalancheManagedLocalEngineGpuLayersText(sourceEnv[key])
    if (layers === null) {
      return {
        ok: false,
        code: "malformed_plan_field",
        field: "gpuLayers",
        reason: `${key}="${String(sourceEnv[key])}" is not a layer count, range or policy.`,
      }
    }
    if (!layers) continue
    if (!modelEnvKeySuffix) {
      return {
        ok: false,
        code: "malformed_plan_field",
        field: "gpuLayers",
        reason: `${key} states a layer request for no model, so which load it applies to is unknowable.`,
      }
    }
    const overridePlan = readEngineLoadPlan({ ...base.value, gpuLayers: layers })
    if (!overridePlan.ok) return overridePlan
    perModel.push({ modelEnvKeySuffix, plan: overridePlan.value })
  }

  return {
    ok: true,
    value: {
      base: base.value,
      perModel,
      // Present only when a fingerprint was supplied — rule 2 of the seam: the
      // no-hardware read returns the exact object shape it always has.
      ...(hardwareFingerprint !== null ? { hardwareDerivedFields } : {}),
    },
  }
}

/**
 * The child's tuning environment, derived from the plans. Every plan is checked
 * against what this engine can honour BEFORE a variable is written, so an
 * unhonourable field is a refusal rather than an environment that omits it.
 *
 * A field at its default emits nothing: the plan and the absent variable request
 * the same load, and writing a redundant variable would make the derived
 * environment differ from today's for no change in meaning.
 */
export function buildCodevalancheManagedLocalEngineLoadPlanEnv(
  plans: CodevalancheManagedEngineLoadPlanSet,
): EngineLoadPlanOutcome<Record<string, string>> {
  const honouredBase = assertEngineLoadPlanHonoured(plans.base, CODEVALANCHE_MANAGED_ENGINE_SPAWN_HONOURED_LOAD_PLAN_FIELDS)
  if (!honouredBase.ok) return honouredBase

  const env: Record<string, string> = {}
  if (plans.base.gpuBackend !== ENGINE_LOAD_PLAN_DEFAULT.gpuBackend) {
    env[CODEVALANCHE_MANAGED_ENGINE_GPU_ENV] = plans.base.gpuBackend
  }
  const baseLayers = spellCodevalancheManagedLocalEngineGpuLayers(plans.base.gpuLayers)
  if (baseLayers !== null) env[CODEVALANCHE_MANAGED_ENGINE_GPU_LAYERS_ENV] = baseLayers
  if (plans.base.requireGpuBackend) env[CODEVALANCHE_MANAGED_ENGINE_REQUIRE_GPU_ENV] = "1"

  for (const override of plans.perModel) {
    const honoured = assertEngineLoadPlanHonoured(override.plan, CODEVALANCHE_MANAGED_ENGINE_SPAWN_HONOURED_LOAD_PLAN_FIELDS)
    if (!honoured.ok) return honoured
    const layers = spellCodevalancheManagedLocalEngineGpuLayers(override.plan.gpuLayers)
    if (layers === null) continue
    env[`${CODEVALANCHE_MANAGED_ENGINE_GPU_LAYERS_PREFIX}${override.modelEnvKeySuffix}`] = layers
  }
  return { ok: true, value: env }
}

/**
 * Reads the plans or throws. Used where the caller has no refusal channel of
 * its own — the throw is the fail-closed outcome, and it names the field, so a
 * bad plan stops the load instead of silently becoming a different one.
 */
function resolveCodevalancheManagedLocalEngineLoadPlanSet(
  sourceEnv: NodeJS.ProcessEnv = getEnvironment(),
  hardware?: CodevalancheManagedEngineHardwareAuthority,
): CodevalancheManagedEngineLoadPlanSet {
  const plans = readCodevalancheManagedLocalEngineLoadPlanSet(sourceEnv, hardware)
  if (!plans.ok) throw new Error(describeEngineLoadPlanRefusal(plans))
  return plans.value
}

/**
 * Raised when the Rust hardware authority — the only one — could not produce a
 * fingerprint. Typed, and deliberately not recoverable into another
 * implementation: none exists, and inventing one would report a measurement
 * that never happened (the no-silent-fallback law).
 */
class CodevalancheManagedEngineHardwareAuthorityError extends ApplicationError {
  constructor(outcome: string, detail: string) {
    super({ code: "codevalanche_managed_engine_hardware_authority_failed", area: "local-models", messageKey: "errors.localModels.unavailable", retryable: true,
      diagnosticMessage: `The "rust" hardware-admission authority did not produce a fingerprint (${outcome}: ${detail}). `
      + "Refused rather than silently substituting another implementation." })
  }
}

export type CodevalancheManagedEngineHardwareFingerprintResolution = {
  /** Which implementation actually supplied the document. Rust is the only authority. */
  readonly authority: "rust"
  /** Untrusted until it passes the wire door inside the load-plan read. */
  readonly fingerprintDocument: unknown
  /**
   * The Rust authority's own `fingerprint_id` for this computer — the value
   * engine-control compares with a reviewed launch profile at start (lot C ·
   * C2). Absent when a caller supplies only the document.
   */
  readonly fingerprintId?: string
}

export type CodevalancheManagedLocalModelAutotuneResolution = {
  readonly authority: "rust"
  readonly receipt: CodevalancheDesktopLocalModelAutotuneReceipt
}

/**
 * Resolve one bounded plan through the sole Rust hardware authority.
 */
export async function resolveCodevalancheManagedLocalModelAutotune(deps: {
  readonly modelLabel: string
  readonly modelSizeBytes: number | null
  readonly contextCeiling: number | null
  readonly gpuLayerCount: number | null
  /**
   * The model's own GGUF header figures. Forwarded so the host prices a context
   * token from the weights; absent keeps its conservative flat reserve, and the
   * receipt says which of the two answered.
   */
  readonly kvFacts?: CodevalancheDesktopLocalAiCatalogModelKvHeader | null
  readonly env?: Readonly<Record<string, string | undefined>>
  readonly rustHost?: CodevalancheRustHardwareHostOptions
}): Promise<CodevalancheManagedLocalModelAutotuneResolution> {
  const env = deps.env ?? getEnvironment()
  const outcome = await runCodevalancheRustHardwareAutotune(
    {
      modelLabel: deps.modelLabel,
      modelSizeBytes: deps.modelSizeBytes,
      contextCeiling: deps.contextCeiling,
      gpuLayerCount: deps.gpuLayerCount,
      kvFacts: deps.kvFacts ?? null,
    },
    { env, ...deps.rustHost },
  )
  if (outcome.kind !== "tuned") {
    const detail = "detail" in outcome ? outcome.detail : ""
    throw new CodevalancheManagedEngineHardwareAuthorityError(outcome.kind, detail)
  }
  return { authority: "rust", receipt: outcome.receipt }
}

/**
 * Resolves a hardware fingerprint through `codevalanche-hardware-host` — the sole
 * hardware authority (the former selection env was retired 2026-08-18).
 * Nothing calls this on
 * the default load path — supplying hardware to the plan read stays an explicit
 * caller decision, which is what keeps this pass selectable-not-default.
 */
export async function resolveCodevalancheManagedLocalEngineHardwareFingerprint(deps: {
  readonly env?: Readonly<Record<string, string | undefined>>
  /** Forwarded to the Rust client (exe injection, resolution roots, timeout). */
  readonly rustHost?: CodevalancheRustHardwareHostOptions
} = {}): Promise<CodevalancheManagedEngineHardwareFingerprintResolution> {
  const env = deps.env ?? getEnvironment()
  const outcome = await runCodevalancheRustHardwareDiscovery({ env, ...deps.rustHost })
  if (outcome.kind !== "discovered") {
    const detail = "detail" in outcome ? outcome.detail : ""
    throw new CodevalancheManagedEngineHardwareAuthorityError(outcome.kind, detail)
  }
  return {
    authority: "rust",
    fingerprintDocument: outcome.fingerprint,
    fingerprintId: outcome.hardwareReceipt.fingerprintId,
  }
}

/** The plan that governs one model: its own overlay when it has one, else the base. */
export function resolveCodevalancheManagedLocalEngineModelLoadPlan(
  plans: CodevalancheManagedEngineLoadPlanSet,
  modelTag: string,
): EngineLoadPlan {
  const modelEnvKeySuffix = sanitizeCodevalancheManagedEngineModelEnvKey(modelTag)
  const override = plans.perModel.find((entry) => entry.modelEnvKeySuffix === modelEnvKeySuffix)
  return override ? override.plan : plans.base
}

/** The plan's placement request, in the shape the loaded runtime takes. */
export function projectCodevalancheManagedLocalEngineGpuRequest(plan: EngineLoadPlan): CodevalancheManagedEngineGpuRequest {
  if (plan.gpuBackend === "cpu") return false
  return plan.gpuBackend
}

/** The plan's layer request, in the shape the loaded runtime takes. */
export function projectCodevalancheManagedLocalEngineGpuLayersRequest(
  plan: EngineLoadPlan,
  contextSize: number,
): CodevalancheManagedEngineGpuLayersRequest {
  const layers = plan.gpuLayers
  if (layers.kind === "policy") return layers.policy
  if (layers.kind === "count") return layers.count
  return {
    min: layers.min ?? undefined,
    max: layers.max ?? undefined,
    fitContext: { contextSize },
  }
}

/** Compatibility projection for plan consumers that still need the runtime-shaped value. */
export function resolveCodevalancheManagedLocalEngineGpu(
  env: NodeJS.ProcessEnv = getEnvironment(),
): CodevalancheManagedEngineGpuRequest {
  return projectCodevalancheManagedLocalEngineGpuRequest(resolveCodevalancheManagedLocalEngineLoadPlanSet(env).base)
}

/** The per-model layer request, derived from the same admitted plan as the native host. */
export function resolveCodevalancheManagedLocalEngineGpuLayers(
  model: { readonly tag: string },
  contextSize: number,
  env: NodeJS.ProcessEnv = getEnvironment(),
): CodevalancheManagedEngineGpuLayersRequest {
  const plans = resolveCodevalancheManagedLocalEngineLoadPlanSet(env)
  return projectCodevalancheManagedLocalEngineGpuLayersRequest(
    resolveCodevalancheManagedLocalEngineModelLoadPlan(plans, model.tag),
    contextSize,
  )
}

/**
 * Fail closed when a caller can prove that a required GPU placement fell back
 * to CPU. This is policy validation, not lifecycle ownership, so it stays next
 * to the one load-plan authority instead of reviving the retired Node runtime.
 */
export function assertCodevalancheManagedLocalEngineGpuBackend(
  diagnostics: CodevalancheManagedEngineRuntimeDiagnostics,
  env: NodeJS.ProcessEnv = getEnvironment(),
): void {
  if (!resolveCodevalancheManagedLocalEngineLoadPlanSet(env).base.requireGpuBackend) return
  if (diagnostics.requestedGpu === false) return
  const actualGpu = typeof diagnostics.actualGpu === "string"
    ? diagnostics.actualGpu.toLowerCase()
    : ""
  if (actualGpu && actualGpu !== "cpu" && actualGpu !== "false") return
  throw new Error(
    `Codevalanche local engine loaded a CPU backend (actualGpu=${diagnostics.actualGpu ?? "null"}) `
    + `though a GPU backend was requested (requestedGpu=${diagnostics.requestedGpu}); `
    + `set CODEVALANCHE_MANAGED_ENGINE_REQUIRE_GPU=0 or install the Vulkan build to proceed.`,
  )
}

// ---------------------------------------------------------------------------
// Environment grammar. `null` means "refused"; `undefined` means "not stated".
// ---------------------------------------------------------------------------

/**
 * Whether the environment STATES a field. The same blank-is-unset rule the
 * readers apply, named once so precedence and parsing can never disagree on
 * what "the operator said something" means.
 */
function isCodevalancheManagedEngineEnvStated(value: string | undefined): boolean {
  return typeof value === "string" && value.trim().length > 0
}

function readCodevalancheManagedLocalEngineGpuBackendText(value: string | undefined): EngineLoadPlan["gpuBackend"] | null {
  const raw = value?.trim().toLowerCase()
  if (!raw) return ENGINE_LOAD_PLAN_DEFAULT.gpuBackend
  if ((CODEVALANCHE_MANAGED_ENGINE_CPU_BACKEND_SPELLINGS as readonly string[]).includes(raw)) return "cpu"
  if (raw === "auto" || raw === "metal" || raw === "cuda" || raw === "vulkan") return raw
  return null
}

function readCodevalancheManagedLocalEngineRequireGpuText(value: string | undefined): boolean | null {
  const raw = value?.trim()
  if (!raw) return false
  if (raw === "1") return true
  if (raw === "0") return false
  return null
}

function readCodevalancheManagedLocalEngineGpuLayersText(
  value: string | undefined,
): EngineLoadPlanGpuLayers | undefined | null {
  const raw = value?.trim().toLowerCase()
  if (!raw) return undefined
  if (raw === "auto" || raw === "max") return { kind: "policy", policy: raw }
  const range = CODEVALANCHE_MANAGED_ENGINE_GPU_LAYER_RANGE.exec(raw)
  if (range) {
    return {
      kind: "range",
      min: range[1] ? Number(range[1]) : null,
      max: range[2] ? Number(range[2]) : null,
    }
  }
  const count = Number(raw)
  if (Number.isInteger(count) && count >= 0) return { kind: "count", count }
  return null
}

/** `null` when the request is the default one, which the environment states by saying nothing. */
function spellCodevalancheManagedLocalEngineGpuLayers(layers: EngineLoadPlanGpuLayers): string | null {
  if (layers.kind === "policy") return layers.policy === "auto" ? null : layers.policy
  if (layers.kind === "count") return String(layers.count)
  return `${layers.min ?? ""}-${layers.max ?? ""}`
}
