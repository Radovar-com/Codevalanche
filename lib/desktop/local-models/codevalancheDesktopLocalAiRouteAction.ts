import type { CodevalancheDesktopLocalAiActionInput } from "./codevalancheDesktopLocalAiRuntime.ts"
import type { CodevalancheDesktopLocalAiRuntimeLifecycleAction } from "./codevalancheDesktopLocalAiRouteRuntimeLifecycle.ts"

export const CODEVALANCHE_LOCAL_ENGINE_UNINSTALL_CONFIRMATION_TOKEN =
  "CONFIRM_UNINSTALL_CODEVALANCHE_LOCAL_AI_ENGINE"
export const CODEVALANCHE_LOCAL_ENGINE_INSTALL_CONFIRMATION_TOKEN =
  "CONFIRM_INSTALL_CODEVALANCHE_LOCAL_AI_ENGINE"
export const CODEVALANCHE_LOCAL_MODEL_DOWNLOAD_CONFIRMATION_TOKEN =
  "CONFIRM_DOWNLOAD_CODEVALANCHE_LOCAL_AI_MODEL"
export const CODEVALANCHE_LOCAL_MODEL_REMOVE_CONFIRMATION_TOKEN =
  "CONFIRM_REMOVE_CODEVALANCHE_LOCAL_AI_MODEL"

type CodevalancheDesktopLocalAiRouteAction =
  | CodevalancheDesktopLocalAiActionInput["action"]
  | "pause"
  | "resume"
  | "retry"
  | "cancel"
  | "refresh_availability"
  | "install_browse_model"
  | "set_runtime_settings"
  | "reveal_model"
  | CodevalancheDesktopLocalAiRuntimeLifecycleAction
  | "unsupported"

export type CodevalancheDesktopLocalAiRouteActionInput = {
  readonly action: CodevalancheDesktopLocalAiRouteAction
  readonly modelId?: string
  /** Explicit next-load settings application; engine lease rules still decide. */
  readonly replan?: boolean
  readonly role?: CodevalancheDesktopLocalAiActionInput["role"]
  /** Store-root folder name, for `reclaim_orphaned_model` only. */
  readonly directoryName?: string
  /**
   * ABSOLUTE store root the reclaim applies to, for `reclaim_orphaned_model`
   * only. Absent means the current store, so every existing caller is unchanged.
   * Validated against the DISCOVERED roots before it reaches the native binary.
   */
  readonly storeRoot?: string
  /** Absolute GGUF path, for `import_model` only. */
  readonly sourcePath?: string
  /** Optional display label, for `import_model` only. */
  readonly label?: string
  /** Discovery artifact coordinates, for `install_browse_model` only. */
  readonly artifact?: Record<string, unknown>
  /** Runtime knob patch, for `set_runtime_settings` only. */
  readonly runtimeSettings?: Record<string, unknown>
  readonly confirmationToken?: string
}

export type CodevalancheDesktopLocalAiJobControlAction = "pause" | "resume" | "retry" | "cancel"

export type CodevalancheDesktopLocalAiDownloadAction = "pull" | "update"

export type CodevalancheLocalEngineUninstallConfirmationResult = {
  readonly ok: boolean
  readonly status: number
  readonly message: string
  readonly error: string | null
}

export type CodevalancheDesktopLocalAiExplicitConsentResult = {
  readonly ok: boolean
  readonly status: number
  readonly message: string
  readonly error: string | null
}

export function normalizeCodevalancheDesktopLocalAiRouteActionInput(
  input: unknown,
): CodevalancheDesktopLocalAiRouteActionInput {
  const raw = input && typeof input === "object" ? input as Record<string, unknown> : {}
  const action = raw.action
  const normalizedAction: CodevalancheDesktopLocalAiRouteAction =
    action === "install_engine" ||
    action === "pull" ||
    action === "update" ||
    action === "remove" ||
    action === "reclaim_orphaned_model" ||
    action === "import_model" ||
    action === "set_default" ||
    action === "pause" ||
    action === "resume" ||
    action === "retry" ||
    action === "cancel" ||
    action === "refresh_availability" ||
    action === "install_browse_model" ||
    action === "set_runtime_settings" ||
    action === "reveal_model" ||
    action === "start_model" ||
    action === "stop_model" ||
    action === "recover_runtime" ||
    action === "restart_engine" ||
    action === "refresh_inference_runtime"
      ? action
      : "unsupported"
  const role = raw.role
  return {
    action: normalizedAction,
    ...(typeof raw.modelId === "string" ? { modelId: raw.modelId } : {}),
    ...(action === "start_model" && raw.replan === true ? { replan: true } : {}),
    ...(typeof raw.directoryName === "string" ? { directoryName: raw.directoryName } : {}),
    // A blank string is "not specified", not a request for a nameless store, so
    // it never reaches the allowlist as something to refuse.
    ...(typeof raw.storeRoot === "string" && raw.storeRoot.trim().length > 0
      ? { storeRoot: raw.storeRoot.trim() }
      : {}),
    ...(typeof raw.sourcePath === "string" ? { sourcePath: raw.sourcePath } : {}),
    ...(typeof raw.label === "string" ? { label: raw.label } : {}),
    ...(raw.artifact && typeof raw.artifact === "object" && !Array.isArray(raw.artifact)
      ? { artifact: raw.artifact as Record<string, unknown> }
      : {}),
    ...(raw.runtimeSettings && typeof raw.runtimeSettings === "object" && !Array.isArray(raw.runtimeSettings)
      ? { runtimeSettings: raw.runtimeSettings as Record<string, unknown> }
      : {}),
    ...(typeof raw.confirmationToken === "string" ? { confirmationToken: raw.confirmationToken } : {}),
    ...(role === "coder" || role === "architect" || role === "quick" || role === "product"
      ? { role }
      : {}),
  }
}

export function isCodevalancheDesktopLocalAiJobControlAction(
  action: CodevalancheDesktopLocalAiRouteActionInput,
): action is CodevalancheDesktopLocalAiRouteActionInput & { readonly action: CodevalancheDesktopLocalAiJobControlAction } {
  return (
    action.action === "pause" ||
    action.action === "resume" ||
    action.action === "retry" ||
    action.action === "cancel"
  )
}

export function isCodevalancheDesktopLocalAiDownloadAction(
  action: CodevalancheDesktopLocalAiRouteActionInput,
): action is CodevalancheDesktopLocalAiRouteActionInput & { readonly action: CodevalancheDesktopLocalAiDownloadAction } {
  return action.action === "pull" || action.action === "update"
}

export function validateCodevalancheDesktopLocalAiExplicitConsent(
  action: CodevalancheDesktopLocalAiRouteActionInput,
): CodevalancheDesktopLocalAiExplicitConsentResult {
  const expected = getCodevalancheDesktopLocalAiExplicitConsentToken(action)
  if (!expected || action.confirmationToken === expected) {
    return { ok: true, status: 200, message: "Explicit consent present.", error: null }
  }

  if (action.action === "install_engine") {
    return {
      ok: false,
      status: 400,
      message: "Codevalanche Local AI Engine setup requires explicit confirmation.",
      error: "missing_codevalanche_engine_install_confirmation",
    }
  }

  if (
    action.action === "pull" ||
    action.action === "update" ||
    action.action === "resume" ||
    action.action === "retry" ||
    action.action === "install_browse_model"
  ) {
    return {
      ok: false,
      status: 400,
      message: "Local model download requires explicit confirmation.",
      error: "missing_local_ai_model_download_confirmation",
    }
  }

  return {
    ok: false,
    status: 400,
    message: "Local model removal requires explicit confirmation.",
    error: "missing_local_ai_model_remove_confirmation",
  }
}

// Exported so a test can assert the gate for a NEW shape of the same action —
// reclaiming from a legacy store root — without re-deriving the policy.
function getCodevalancheDesktopLocalAiExplicitConsentToken(
  action: CodevalancheDesktopLocalAiRouteActionInput,
): string | null {
  if (action.action === "install_engine") {
    return CODEVALANCHE_LOCAL_ENGINE_INSTALL_CONFIRMATION_TOKEN
  }
  if (
    action.action === "pull" ||
    action.action === "update" ||
    action.action === "resume" ||
    action.action === "retry" ||
    action.action === "install_browse_model"
  ) {
    return CODEVALANCHE_LOCAL_MODEL_DOWNLOAD_CONFIRMATION_TOKEN
  }
  if (action.action === "remove" && action.modelId !== "codevalanche-engine") {
    return CODEVALANCHE_LOCAL_MODEL_REMOVE_CONFIRMATION_TOKEN
  }
  // Reclaiming an unclaimed folder deletes the same class of thing `remove`
  // does — multi-GB model bytes the user paid bandwidth for — and it deletes
  // MORE of it unprompted, because the catalog no longer names what is in
  // there. Same token, same gate: a destructive act does not get cheaper
  // consent for having lost its catalog entry.
  if (action.action === "reclaim_orphaned_model") {
    return CODEVALANCHE_LOCAL_MODEL_REMOVE_CONFIRMATION_TOKEN
  }
  return null
}

export async function executeCodevalancheLocalEngineUninstallWithConfirmation(input: {
  readonly action: CodevalancheDesktopLocalAiRouteActionInput
  readonly uninstallEngine: () => Promise<void>
}): Promise<CodevalancheLocalEngineUninstallConfirmationResult> {
  if (input.action.confirmationToken !== CODEVALANCHE_LOCAL_ENGINE_UNINSTALL_CONFIRMATION_TOKEN) {
    return {
      ok: false,
      status: 400,
      message: "Codevalanche Local AI Engine uninstall requires explicit confirmation.",
      error: "missing_codevalanche_engine_uninstall_confirmation",
    }
  }

  try {
    await input.uninstallEngine()
    return {
      ok: true,
      status: 200,
      message: "Codevalanche Local AI Engine was uninstalled.",
      error: null,
    }
  } catch (error) {
    return {
      ok: false,
      status: 500,
      message: error instanceof Error ? error.message : "Codevalanche Local AI Engine uninstall failed.",
      error: error instanceof Error ? error.message : "Codevalanche Local AI Engine uninstall failed.",
    }
  }
}
