import {
  createProviderShadowValidation, hasOptionalWireField, isProviderWireRecord, isWireIdentifier,
  providerShadowRpcFrameType, validateProviderWireJson,
} from "./providerWireJson.ts"

const OBJECT_PARAM_METHODS = new Set([
  "thread/started", "thread/tokenUsage/updated", "turn/started", "turn/completed",
  "item/started", "item/completed", "item/agentMessage/delta", "item/reasoning/textDelta",
  "item/reasoning/summaryTextDelta", "item/commandExecution/outputDelta", "item/fileChange/outputDelta",
  "item/tool/call", "item/commandExecution/requestApproval", "item/fileChange/requestApproval",
  "item/tool/requestUserInput", "item/permissions/requestApproval", "error",
])

export function classifyCodexAppServerFrame(value: Record<string, unknown>): "known_envelope" | "vendor_extension" {
  return !("method" in value) || OBJECT_PARAM_METHODS.has(String(value.method)) ? "known_envelope" : "vendor_extension"
}

/** Shadow mode (S2): the session refuses only a line that is not a JSON object,
 * exactly as before. This validator runs on every object frame and only counts
 * disagreements; it never closes the session.
 */
export function createCodexAppServerShadowValidation(onFirstFailure?: (frameType: string) => void) {
  const shadow = createProviderShadowValidation(onFirstFailure)
  return {
    observe: (frame: Record<string, unknown>) => shadow.observe(providerShadowRpcFrameType(frame), frame, validateCodexAppServerFrame),
    failures: shadow.failures,
  }
}

/** Codex app-server uses JSON-RPC-shaped frames without a mandatory jsonrpc.
 * Method vocabularies and extra fields belong to the installed vendor version.
 */
export function validateCodexAppServerFrame(value: unknown): value is Record<string, unknown> {
  if (!isProviderWireRecord(value) || !validateProviderWireJson(value)) return false
  if (!hasOptionalWireField(value, "jsonrpc", (field) => field === "2.0")) return false
  if ("method" in value) {
    return typeof value.method === "string" && value.method.length > 0
      && hasOptionalWireField(value, "id", isWireIdentifier)
      && hasOptionalWireField(value, "params", (params) => isProviderWireRecord(params)
        || (!OBJECT_PARAM_METHODS.has(value.method as string) && Array.isArray(params)))
      && !("result" in value) && !("error" in value)
  }
  if (!("id" in value) || !isWireIdentifier(value.id) || ("result" in value) === ("error" in value)) return false
  if ("error" in value) {
    // Supported replies can omit code/message or carry a nonnumeric error code.
    // The process owns bounded diagnostic normalization and request_failed
    // semantics. Validate the dynamic JSON object without losing that refusal.
    return isProviderWireRecord(value.error)
  }
  return true
}
