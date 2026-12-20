import { resolveCodevalancheLocalRuntimeModel } from "../codevalancheDesktopLocalRuntimeModelResolution.ts"
import { buildCodevalancheDesktopLocalAiCompatibility } from "./codevalancheDesktopLocalAiCompatibility.ts"
import {
  CODEVALANCHE_DESKTOP_HARDWARE_FINGERPRINT_UNKNOWN,
  readCodevalancheDesktopHardwareFingerprintDocument,
} from "../codevalancheDesktopHardwareFingerprint.ts"
import { evaluateCodevalancheDesktopLocalAiLoadGuardrail } from "./codevalancheDesktopLocalAiRuntimeSettings.ts"
import {
  CODEVALANCHE_DESKTOP_LOCAL_AI_INFERENCE_RUNTIME_MISSING_ERROR,
  isCodevalancheDesktopLocalAiInferenceRuntimeMissingError,
  resolveCodevalancheDesktopLocalAiInferenceRuntimeState,
  type CodevalancheDesktopLocalAiInferenceRuntimeState,
} from "./codevalancheDesktopLocalAiInferenceRuntime.ts"
import {
  ensureCodevalancheManagedLocalEngineStarted,
  recoverCodevalancheManagedLocalEngineAfterCrash,
  restartCodevalancheManagedLocalEngineForInferenceRuntime,
} from "../codevalancheDesktopManagedLocalEngine.ts"
import { resolveCodevalancheManagedLocalEngineHardwareFingerprint } from "./codevalancheDesktopManagedLocalEngineLoadPlan.ts"
import {
  inspectCodevalancheManagedLocalEngineArtifactClaim,
  type CodevalancheManagedLocalEngineArtifactClaimState,
} from "./codevalancheDesktopManagedLocalEngineModelStore.ts"
import {
  CODEVALANCHE_LOCAL_ENGINE_START_PENDING_CODE,
  readCodevalancheDesktopLocalAiRuntimeState,
  sendCodevalancheDesktopLocalAiRuntimeAction,
  type CodevalancheDesktopLocalAiRuntimeState,
} from "./codevalancheDesktopLocalAiRuntimeLifecycleClient.ts"

export type CodevalancheDesktopLocalAiRuntimeLifecycleAction =
  | "start_model"
  | "stop_model"
  | "recover_runtime"
  | "restart_engine"
  /**
   * RC-1 — adopt a newly activated inference runtime pack: replace the control
   * plane so its immutable child environment picks up the executable path, then
   * RE-READ the active pointer. Distinct from `restart_engine`, which never
   * stops anything and exists to recover a crashed engine.
   */
  | "refresh_inference_runtime"

export type CodevalancheDesktopLocalAiRuntimeLifecycleResult = {
  readonly ok: boolean
  readonly status: number
  readonly action: CodevalancheDesktopLocalAiRuntimeLifecycleAction
  readonly message: string
  readonly modelId: string | null
  readonly error: string | null
  readonly runtime: CodevalancheDesktopLocalAiRuntimeState
  /**
   * Present only when a start was refused on its inference-runtime prerequisite.
   * Carries what the row needs to offer the install, so the UI never has to
   * pattern-match an engine code to decide whether an action exists.
   */
  readonly inferenceRuntime?: CodevalancheDesktopLocalAiInferenceRuntimeState
}

export type CodevalancheDesktopLocalAiRuntimeLifecycleDependencies = {
  readonly sendRuntimeAction?: typeof sendCodevalancheDesktopLocalAiRuntimeAction
  readonly readRuntimeState?: typeof readCodevalancheDesktopLocalAiRuntimeState
  readonly buildCompatibility?: typeof buildCodevalancheDesktopLocalAiCompatibility
  readonly ensureEngineStarted?: typeof ensureCodevalancheManagedLocalEngineStarted
  readonly inspectArtifactClaim?: typeof inspectCodevalancheManagedLocalEngineArtifactClaim
  readonly evaluateLoadGuardrail?: typeof evaluateCodevalancheDesktopLocalAiLoadGuardrail
  readonly resolveGuardrailFingerprint?: typeof resolveCodevalancheManagedLocalEngineHardwareFingerprint
  readonly resolveInferenceRuntimeState?: typeof resolveCodevalancheDesktopLocalAiInferenceRuntimeState
  readonly restartEngineForInferenceRuntime?: typeof restartCodevalancheManagedLocalEngineForInferenceRuntime
  readonly recoverEngineAfterCrash?: typeof recoverCodevalancheManagedLocalEngineAfterCrash
}

/**
 * Desktop-side entry point for Start / Stop / Recover on an installed model.
 *
 * Compatibility is checked here, before the engine is asked to load anything,
 * and only a proven incompatibility blocks. Everything else is forwarded to the
 * engine, which owns the lifecycle truth and answers with a snapshot.
 */
export async function executeCodevalancheDesktopLocalAiRuntimeLifecycleAction(
  input: {
    readonly action: CodevalancheDesktopLocalAiRuntimeLifecycleAction
    readonly modelId?: string
    /**
     * `start_model` only: the caller is preparing a NEW agent run, so a held
     * model planned from a since-changed Default context may be replanned
     * (engine-control `start_replanning`). Every other caller leaves it unset
     * and a held model is kept exactly as today.
     */
    readonly replan?: boolean
  },
  deps: CodevalancheDesktopLocalAiRuntimeLifecycleDependencies = {},
): Promise<CodevalancheDesktopLocalAiRuntimeLifecycleResult> {
  const send = deps.sendRuntimeAction ?? sendCodevalancheDesktopLocalAiRuntimeAction
  // A refusal still reports the truth, but it must never move the runtime:
  // read the snapshot, never send a transition just to learn the state.
  const readRuntime = deps.readRuntimeState ?? readCodevalancheDesktopLocalAiRuntimeState
  const model = input.modelId ? resolveCodevalancheLocalRuntimeModel(input.modelId)?.model ?? null : null

  if (input.action === "refresh_inference_runtime") {
    return adoptCodevalancheDesktopLocalAiInferenceRuntime(model?.modelId ?? null, deps, readRuntime)
  }

  if (input.action === "restart_engine") {
    return restartCodevalancheDesktopLocalAiEngine(model?.tag ?? null, model?.modelId ?? null, deps, readRuntime)
  }

  if (input.action === "recover_runtime") {
    const outcome = await send({ action: "recover" })
    if (outcome.ok) {
      return buildResult(
        input.action,
        null,
        { message: "The Codevalanche local engine runtime was recovered.", status: 200 },
        outcome.runtime,
      )
    }
    // Case 4b. Recovery used to be defined as a MESSAGE TO THE ENGINE, so an
    // engine whose process had died answered its own recovery request with 503
    // transport_failed -- three times -- while engine.lock went on naming the
    // dead pid and only the hand-picked restart_engine worked. Nothing
    // answered means there is no runtime to recover: there is a process to
    // replace, and that is what recovery has to mean here.
    if (!outcome.runtime.engineReachable) {
      return recoverCodevalancheDesktopLocalAiDeadEngine(deps, readRuntime)
    }
    return buildResult(
      input.action,
      null,
      { message: outcome.message ?? "Runtime recovery failed.", status: outcome.status, error: outcome.code },
      outcome.runtime,
    )
  }

  if (!model) {
    return {
      ok: false,
      status: 400,
      action: input.action,
      message: "Choose an installed local model first.",
      modelId: input.modelId ?? null,
      error: "unknown_local_model",
      runtime: await readRuntime(),
    }
  }

  if (input.action === "stop_model") {
    const outcome = await send({ action: "stop", modelTag: model.tag })
    return buildResult(input.action, model.modelId, outcome.ok
      ? { message: `${model.label} was unloaded.`, status: 200 }
      : { message: outcome.message ?? `${model.label} could not be unloaded.`, status: outcome.status, error: outcome.code },
      outcome.runtime)
  }

  const compatibility = (deps.buildCompatibility ?? buildCodevalancheDesktopLocalAiCompatibility)(model.tag, null)
  if (compatibility.verdict === "blocked") {
    return {
      ok: false,
      status: 409,
      action: input.action,
      message: compatibility.blockedReason ?? `${model.label} cannot run on this Codevalanche build.`,
      modelId: model.modelId,
      error: "codevalanche_local_model_incompatible",
      runtime: await readRuntime(),
    }
  }

  // Load guardrails (LM Studio parity, 20260829): a size the OBSERVED machine
  // provably cannot hold refuses before the engine is asked. Missing facts
  // always allow — advice never gates on unknowns.
  const guardrailVerdict = (deps.evaluateLoadGuardrail ?? evaluateCodevalancheDesktopLocalAiLoadGuardrail)({
    modelLabel: model.label,
    sizeBytes: model.gguf?.sizeBytes ?? null,
    fingerprint: await resolveGuardrailFingerprint(deps),
  })
  if (!guardrailVerdict.allowed) {
    return {
      ok: false,
      status: 409,
      action: input.action,
      message: guardrailVerdict.reason ?? `${model.label} exceeds this PC's loading guardrail.`,
      modelId: model.modelId,
      error: "codevalanche_local_model_guardrail_refused",
      runtime: await readRuntime(),
    }
  }

  // RC-1 — the INFERENCE runtime is a prerequisite, checked before the engine is
  // asked to load anything. Without this the user waited 3-14 s for the control
  // plane to answer `503 codevalanche_llama_server_executable_missing`, a raw
  // code with no action attached; a Claude Code turn retried that same permanent
  // refusal ten times over three minutes before failing.
  //
  // The state is read from the signed pack on disk, so it is correct even when
  // the control plane is perfectly healthy — which it always was.
  const inferenceRuntime = (
    deps.resolveInferenceRuntimeState ?? resolveCodevalancheDesktopLocalAiInferenceRuntimeState
  )()
  if (inferenceRuntime.status !== "ready") {
    return {
      ok: false,
      // 412: the request is well formed and the model is fine — a precondition
      // of this machine is not met. Not 503, which reads as "try again later".
      status: 412,
      action: input.action,
      message: inferenceRuntime.installable
        ? `${model.label} needs the local inference runtime, which is not installed on this PC yet.`
        : `${model.label} cannot run on this PC: ${inferenceRuntime.reason ?? "no local inference runtime is available."}`,
      modelId: model.modelId,
      error: CODEVALANCHE_DESKTOP_LOCAL_AI_INFERENCE_RUNTIME_MISSING_ERROR,
      runtime: await readRuntime(),
      inferenceRuntime,
    }
  }

  const startRequest = { action: "start" as const, modelTag: model.tag, ...(input.replan === true ? { replan: true } : {}) }
  let outcome = await send(startRequest)
  // Our own clock ran out while the engine was still loading the model. It is
  // alive and busy, so it is neither "ready" nor dead: answer "accepted" and let
  // the status door say when it is ready. Running dead-engine recovery here
  // would try to replace a healthy process.
  if (outcome.code === CODEVALANCHE_LOCAL_ENGINE_START_PENDING_CODE) {
    return buildResult(input.action, model.modelId, {
      message: `${model.label} is still loading. A large model can take a few minutes.`,
      status: 202,
    }, { ...outcome.runtime, tag: model.tag })
  }
  if (!outcome.ok && !outcome.runtime.engineReachable) {
    // Start also recovers a stopped/crashed control plane through its existing
    // ownership-checked authority. The user need not discover a second button.
    const recovered = await recoverCodevalancheDesktopLocalAiDeadEngine(deps, readRuntime)
    if (!recovered.ok) return { ...recovered, action: input.action, modelId: model.modelId }
    outcome = await send(startRequest)
  }
  // F-2. The pack is verified and active on disk (the prerequisite above just
  // proved it), and the control plane STILL refuses because the llama-server
  // path is composed once, at spawn, into engine-control's immutable child
  // environment: a control plane that started before the pack existed can never
  // see it. That is a fact about THIS process, not about the request, and the
  // caller cannot be expected to know it — yet until now the only cure was a
  // second, UI-only `refresh_inference_runtime` call, so install → start over
  // the API answered 503 in 90 ms for the mobile bridge, an automation, a CLI
  // and the acceptance harness alike.
  //
  // The start path now performs that refresh itself, ONCE, and retries the
  // start. The refresh is the app-owned serialized restart: authenticated
  // /shutdown, single-flighted, refusing rather than force-killing anything it
  // cannot authenticate. Everything is unchanged unless the engine answered
  // with this one typed code, so a genuinely missing runtime — which the
  // prerequisite check above already catches — is not retried into a loop.
  if (!outcome.ok && isCodevalancheDesktopLocalAiInferenceRuntimeMissingError(outcome.code)) {
    const adopted = await adoptCodevalancheDesktopLocalAiInferenceRuntime(model.modelId, deps, readRuntime)
    if (adopted.ok) {
      const retried = await send(startRequest)
      return buildResult(input.action, model.modelId, retried.ok
        ? { message: `${model.label} is ready.`, status: 200 }
        : { message: retried.message ?? `${model.label} could not be started.`, status: retried.status, error: retried.code },
        retried.runtime)
    }
    // The refresh itself failed. Report THAT, with its own status and reason,
    // rather than the start's 503: "the engine could not be replaced" is a
    // different thing to do about it than "the model would not load".
    return { ...adopted, action: input.action, modelId: model.modelId }
  }
  return buildResult(input.action, model.modelId, outcome.ok
    ? { message: `${model.label} is ready.`, status: 200 }
    : { message: outcome.message ?? `${model.label} could not be started.`, status: outcome.status, error: outcome.code },
    outcome.runtime)
}

async function resolveGuardrailFingerprint(
  deps: CodevalancheDesktopLocalAiRuntimeLifecycleDependencies,
) {
  try {
    const resolution = await (
      deps.resolveGuardrailFingerprint ?? resolveCodevalancheManagedLocalEngineHardwareFingerprint
    )()
    return (
      readCodevalancheDesktopHardwareFingerprintDocument(resolution.fingerprintDocument) ??
      CODEVALANCHE_DESKTOP_HARDWARE_FINGERPRINT_UNKNOWN
    )
  } catch {
    return CODEVALANCHE_DESKTOP_HARDWARE_FINGERPRINT_UNKNOWN
  }
}

/**
 * Adopts a newly activated inference runtime pack — RC-1 / HANDOFF item 9.
 *
 * "Pack activation alone is insufficient." The llama-server path is composed
 * once, at spawn, into engine-control's IMMUTABLE child environment, so a
 * control plane that started before the pack existed will never see it. The
 * process is replaced first, and only THEN is the active pointer re-read — a
 * pointer read before the restart would describe a runtime the live engine
 * cannot use.
 *
 * The restart is the app-owned serialized one: authenticated /shutdown,
 * single-flighted, refusing rather than force-killing anything it cannot
 * authenticate.
 */
async function adoptCodevalancheDesktopLocalAiInferenceRuntime(
  modelId: string | null,
  deps: CodevalancheDesktopLocalAiRuntimeLifecycleDependencies,
  readRuntime: typeof readCodevalancheDesktopLocalAiRuntimeState,
): Promise<CodevalancheDesktopLocalAiRuntimeLifecycleResult> {
  const restart = deps.restartEngineForInferenceRuntime ?? restartCodevalancheManagedLocalEngineForInferenceRuntime
  const resolveState = deps.resolveInferenceRuntimeState ?? resolveCodevalancheDesktopLocalAiInferenceRuntimeState

  try {
    await restart()
  } catch (error) {
    return {
      ok: false,
      status: 503,
      action: "refresh_inference_runtime",
      message: error instanceof Error ? error.message : "The Codevalanche local engine could not be replaced.",
      modelId,
      error: "codevalanche_local_engine_unreachable",
      runtime: await readRuntime(),
      inferenceRuntime: resolveState(),
    }
  }

  const inferenceRuntime = resolveState()
  const runtime = await readRuntime()
  if (inferenceRuntime.status !== "ready") {
    return {
      ok: false,
      status: 412,
      action: "refresh_inference_runtime",
      message:
        inferenceRuntime.reason ?? "The local inference runtime is still not available on this PC.",
      modelId,
      error: CODEVALANCHE_DESKTOP_LOCAL_AI_INFERENCE_RUNTIME_MISSING_ERROR,
      runtime,
      inferenceRuntime,
    }
  }
  return {
    ok: true,
    status: 200,
    action: "refresh_inference_runtime",
    message: "The local inference runtime is installed and the engine picked it up.",
    modelId,
    error: null,
    runtime,
    inferenceRuntime,
  }
}

/**
 * Brings the engine back after it died, and reports honestly when it cannot.
 *
 * A crashed engine leaves an artifact claim on disk. The claim is handed back
 * only when the generation-fenced lock can prove its owner is gone; an owner
 * that is alive — or whose identity cannot be read — keeps the claim, and this
 * says so instead of forcing it.
 */
async function restartCodevalancheDesktopLocalAiEngine(
  modelTag: string | null,
  modelId: string | null,
  deps: CodevalancheDesktopLocalAiRuntimeLifecycleDependencies,
  readRuntime: typeof readCodevalancheDesktopLocalAiRuntimeState,
): Promise<CodevalancheDesktopLocalAiRuntimeLifecycleResult> {
  const ensureEngineStarted = deps.ensureEngineStarted ?? ensureCodevalancheManagedLocalEngineStarted
  const inspectClaim = deps.inspectArtifactClaim ?? inspectCodevalancheManagedLocalEngineArtifactClaim

  let claimState: CodevalancheManagedLocalEngineArtifactClaimState | null = null
  if (modelTag) {
    try {
      claimState = inspectClaim(modelTag)
    } catch {
      claimState = "held_elsewhere"
    }
  }
  if (claimState === "held_elsewhere") {
    return {
      ok: false,
      status: 409,
      action: "restart_engine",
      message:
        "Another Codevalanche process is still running this model. Close it, or wait for it to exit, before restarting the local engine here.",
      modelId,
      error: "codevalanche_managed_model_lifecycle_busy",
      runtime: await readRuntime(),
    }
  }

  let engineError: string | null = null
  try {
    const status = await ensureEngineStarted()
    engineError = status.available ? null : status.error ?? "The Codevalanche local engine did not start."
  } catch (error) {
    engineError = error instanceof Error ? error.message : "The Codevalanche local engine did not start."
  }

  const runtime = await readRuntime()
  if (engineError || !runtime.engineReachable) {
    return {
      ok: false,
      status: 503,
      action: "restart_engine",
      message: engineError ?? "The Codevalanche local engine is still not reachable.",
      modelId,
      error: "codevalanche_local_engine_unreachable",
      runtime,
    }
  }
  return {
    ok: true,
    status: 200,
    action: "restart_engine",
    // What to tell the user comes from the runtime the engine actually
    // returned, never from an assumption about what a restart usually leaves
    // behind: an engine that came back holding a ready model must not be
    // answered with "now start it".
    message: runtime.modelReady
      ? `The Codevalanche local engine was restarted and ${runtime.tag ?? "the model"} is ready.`
      : "The Codevalanche local engine was restarted. Start the model to use it again.",
    modelId,
    error: null,
    runtime,
  }
}

/**
 * Recovery for an engine whose PROCESS is gone rather than whose runtime is
 * wedged: reclaim a lock whose owner is provably dead, start a replacement, and
 * report the runtime the replacement actually has.
 *
 * A lock that cannot be proven dead is left alone and the refusal says which
 * unresolved case it was -- never a bare transport error, and never a forced
 * reclaim on the lock's age.
 */
async function recoverCodevalancheDesktopLocalAiDeadEngine(
  deps: CodevalancheDesktopLocalAiRuntimeLifecycleDependencies,
  readRuntime: typeof readCodevalancheDesktopLocalAiRuntimeState,
): Promise<CodevalancheDesktopLocalAiRuntimeLifecycleResult> {
  const recover = deps.recoverEngineAfterCrash ?? recoverCodevalancheManagedLocalEngineAfterCrash
  const recovery = await recover()
  const runtime = await readRuntime()
  if (!recovery.recovered || !runtime.engineReachable) {
    return {
      ok: false,
      status: recovery.recovered ? 503 : recovery.status,
      action: "recover_runtime",
      message: recovery.recovered
        ? "The Codevalanche local engine was replaced but is still not reachable."
        : recovery.message,
      modelId: null,
      error: recovery.error ?? "codevalanche_local_engine_unreachable",
      runtime,
    }
  }
  return {
    ok: true,
    status: 200,
    action: "recover_runtime",
    message: runtime.modelReady
      ? `The Codevalanche local engine was recovered and ${runtime.tag ?? "the model"} is ready.`
      : recovery.message,
    modelId: null,
    error: null,
    runtime,
  }
}

function buildResult(
  action: CodevalancheDesktopLocalAiRuntimeLifecycleAction,
  modelId: string | null,
  outcome: { readonly message: string; readonly status: number; readonly error?: string | null },
  runtime: CodevalancheDesktopLocalAiRuntimeState,
): CodevalancheDesktopLocalAiRuntimeLifecycleResult {
  const ok = outcome.status >= 200 && outcome.status < 300
  return {
    ok,
    status: outcome.status,
    action,
    message: outcome.message,
    modelId,
    error: ok ? null : outcome.error ?? outcome.message,
    runtime,
  }
}
