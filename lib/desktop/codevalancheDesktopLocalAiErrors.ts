import {
  ApplicationError,
  applicationErrorResponse,
  toApplicationError,
  type ApplicationErrorMessageKey,
} from "../errors/applicationError.ts"

// Only codes already emitted by the local-model protocol are public. An
// upstream sentence, filename or stack must never become a support code.
type LocalModelMessageKey = Extract<ApplicationErrorMessageKey, `errors.localModels.${string}`>
const LOCAL_MODEL_CODES: Readonly<Record<string, LocalModelMessageKey>> = {
  settings_unavailable: "errors.localModels.unavailable",
  registry_writer_unavailable: "errors.localModels.unavailable",
  local_ai_runtime_settings_unreadable: "errors.localModels.corrupt",
  local_ai_runtime_settings_invalid: "errors.localModels.invalid",
  codevalanche_local_engine_unreachable: "errors.localModels.unavailable",
  codevalanche_local_inference_runtime_missing: "errors.localModels.unavailable",
  runtime_pack_offline: "errors.localModels.unavailable",
  runtime_pack_corrupt: "errors.localModels.corrupt",
  codevalanche_managed_model_lifecycle_busy: "errors.localModels.busy",
  registry_model_busy: "errors.localModels.busy",
  // Removing a model whose download still runs (27 Nov 2026): the person can pause or cancel it first.
  model_download_in_progress: "errors.localModels.downloadInProgress",
  model_busy: "errors.localModels.busy",
  lease_locked: "errors.localModels.busy",
  leaseLocked: "errors.localModels.busy",
  codevalanche_managed_model_unknown: "errors.localModels.invalid",
  codevalanche_managed_model_not_installed: "errors.localModels.unavailable",
  codevalanche_managed_engine_hardware_authority_failed: "errors.localModels.unavailable",
  metadata_catalog_mismatch: "errors.localModels.corrupt",
  metadata_json_invalid: "errors.localModels.corrupt",
  metadata_shape_invalid: "errors.localModels.corrupt",
  registry_source_not_gguf: "errors.localModels.invalid",
  immutable_revision_required: "errors.localModels.invalid",
  engine_unsupported_media_type: "errors.localModels.invalid",
  engine_payload_too_large: "errors.localModels.invalid",
  codevalanche_local_model_busy: "errors.localModels.busy",
  model_store_locked: "errors.localModels.busy",
  insufficient_memory: "errors.localModels.unavailable",
  disk_full: "errors.localModels.diskFull",
  ENOSPC: "errors.localModels.diskFull",
  local_models_disk_full: "errors.localModels.diskFull",
  codevalanche_local_model_incompatible: "errors.localModels.invalid",
  codevalanche_local_model_guardrail_refused: "errors.localModels.invalid",
  unknown_local_model: "errors.localModels.invalid",
  browse_op_unsupported: "errors.localModels.invalid",
  browse_model_not_found: "errors.localModels.unavailable",
  browse_repo_invalid: "errors.localModels.invalid",
  browse_file_invalid: "errors.localModels.invalid",
  browse_quant_invalid: "errors.localModels.invalid",
  browse_sha256_invalid: "errors.localModels.invalid",
  browse_launch_unreviewed: "errors.localModels.invalid",
  browse_size_invalid: "errors.localModels.invalid",
  browse_revision_invalid: "errors.localModels.invalid",
  browse_display_name_invalid: "errors.localModels.invalid",
  browse_architecture_unsupported: "errors.localModels.invalid",
  missing_codevalanche_engine_install_confirmation: "errors.localModels.invalid",
  missing_codevalanche_engine_uninstall_confirmation: "errors.localModels.invalid",
  missing_local_ai_model_download_confirmation: "errors.localModels.invalid",
  missing_local_ai_model_remove_confirmation: "errors.localModels.invalid",
  local_models_invalid: "errors.localModels.invalid",
  local_models_busy: "errors.localModels.busy",
  local_models_unavailable: "errors.localModels.unavailable",
  local_models_corrupt: "errors.localModels.corrupt",
  local_models_failed: "errors.localModels.failed",
  local_model_failed: "errors.localModels.failed",
}

export function localAiApplicationError(
  value: unknown,
  options: { readonly status?: number; readonly messageKey?: LocalModelMessageKey } = {},
): ApplicationError {
  if (value instanceof ApplicationError && value.area === "local-models") return value
  const record = value && typeof value === "object" ? value as Record<string, unknown> : null
  const candidate = typeof value === "string" ? value : record?.code
  if (typeof candidate === "string" && Object.hasOwn(LOCAL_MODEL_CODES, candidate)) {
    const messageKey = LOCAL_MODEL_CODES[candidate]
    return new ApplicationError({ code: candidate, area: "local-models", messageKey,
      retryable: messageKey === "errors.localModels.busy" || messageKey === "errors.localModels.unavailable", cause: value })
  }
  // Legacy errno identities are accepted at the beginning of the diagnostic;
  // a model filename containing ENOSPC must not invent a disk-full cause.
  const diagnostic = typeof value === "string" ? value : value instanceof Error ? value.message : null
  if (diagnostic && (/^(?:ENOSPC|disk_full)(?::|\s|$)/.test(diagnostic)
    || /^There is not enough space on the disk\. \(os error 112\)$/.test(diagnostic)
    || /^insufficient disk space needed=\d+ free=\d+$/.test(diagnostic))) {
    return new ApplicationError({ code: "local_models_disk_full", area: "local-models", messageKey: "errors.localModels.diskFull", retryable: false, cause: value })
  }
  const messageKey = options.messageKey ?? (options.status === 400 ? "errors.localModels.invalid"
    : options.status === 404 || options.status === 502 || options.status === 503 ? "errors.localModels.unavailable"
      : "errors.localModels.failed")
  if (messageKey === "errors.localModels.failed") return toApplicationError(value, "local-models")
  const suffix = messageKey.slice("errors.localModels.".length)
  return new ApplicationError({ code: `local_models_${suffix}`, area: "local-models", messageKey,
    retryable: messageKey === "errors.localModels.unavailable" || messageKey === "errors.localModels.busy", cause: value })
}

/** Add the common envelope at the public boundary, including returned refusals. */
export function localAiPublicPayload(value: unknown, status?: number, onFailure?: (error: ApplicationError) => void): unknown {
  if (Array.isArray(value)) return value.map(entry => localAiPublicPayload(entry, undefined, onFailure))
  if (!value || typeof value !== "object") return value
  const prototype = Object.getPrototypeOf(value)
  if (prototype !== Object.prototype && prototype !== null) return value
  const input = value as Record<string, unknown>
  const failure = input.ok === false || input.status === "failed" || input.status === "error"
    || (typeof input.error === "string" && input.error.length > 0)
  const diagnosticRecord = failure || Boolean(input.error) || input.available === false || input.status === "error" || input.status === "failed"
  const issue = failure || Boolean(input.error) || Boolean(input.recoveryReason) || Boolean(input.blockedReason) || Boolean(input.unavailableReason)
    || (input.available === false && (typeof input.message === "string" || typeof input.reason === "string" || typeof input.code === "string"))
  const output = Object.fromEntries(Object.entries(input).map(([key, entry]) => [key,
    localAiPublicPayload(entry, undefined, issue && ["action", "error", "errorInfo"].includes(key) ? undefined : onFailure)]))
  if (issue && onFailure) {
    const error = localAiApplicationError(input.error ?? input.code ?? input.recoveryReason ?? input.blockedReason ?? input.unavailableReason ?? input.reason ?? input.message, { status })
    onFailure(new ApplicationError({ code: error.code, area: error.area, messageKey: error.messageKey, retryable: error.retryable, cause: input }))
  }
  if (diagnosticRecord) {
    for (const key of Object.keys(output)) {
      if (/^(?:stack|cause|details|diagnostics|diagnosticMessage|stderr|stdout|traceback|apiKey|accessToken|refreshToken|authorization|password|secret)$/i.test(key)) delete output[key]
    }
  }
  if (failure) {
    const error = localAiApplicationError(input.error ?? input.code ?? input.message, { status })
    const envelope = applicationErrorResponse(error)
    if (input.ok === false) output.ok = false
    if (input.ok === false || "error" in input) output.error = envelope.error
    output.errorInfo = envelope.errorInfo
    if ("code" in input) output.code = envelope.errorInfo.code
    if (typeof input.message === "string") output.message = envelope.error
    if (input.action && typeof input.action === "object") {
      output.action = { ...(output.action as Record<string, unknown>), message: envelope.error }
    }
  }
  // These fields carry diagnostics even in otherwise healthy status payloads.
  for (const key of ["recoveryReason", "blockedReason", "unavailableReason"] as const) {
    if (typeof input[key] === "string" && input[key]) output[key] = applicationErrorResponse(localAiApplicationError(input[key])).error
  }
  if (input.available === false && typeof input.reason === "string" && input.reason) {
    const safe = applicationErrorResponse(localAiApplicationError(input.reason, { messageKey: "errors.localModels.unavailable" }))
    output.reason = safe.error
    output.errorInfo = safe.errorInfo
  }
  if (input.error && typeof input.error === "object") {
    const error = input.error as Record<string, unknown>
    const safe = applicationErrorResponse(localAiApplicationError(error))
    output.error = { code: safe.errorInfo.code, message: safe.error, errorInfo: safe.errorInfo }
  }
  if (input.available === false && (typeof input.message === "string" || typeof input.code === "string")) {
    const safe = applicationErrorResponse(localAiApplicationError(input.code ?? input.message))
    if (typeof input.message === "string") output.message = safe.error
    output.errorInfo = safe.errorInfo
    if ("code" in input) output.code = safe.errorInfo.code
  }
  return output
}
