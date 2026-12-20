import {
  createProviderShadowValidation, hasOptionalWireField, isProviderWireRecord, isWireString,
  providerShadowFrameType, validateProviderWireJson,
} from "../../../../../lib/desktop/providerWireJson.ts"

const KNOWN_TYPES = new Set(["system", "assistant", "user", "stream_event", "result", "rate_limit_event", "error", "tool_use", "permission_request", "approval_request"])
const DELTA_STRING_FIELDS: Readonly<Record<string, string>> = {
  text_delta: "text", thinking_delta: "thinking", signature_delta: "signature", input_json_delta: "partial_json",
}
const CONTENT_STRING_FIELDS: Readonly<Record<string, readonly string[]>> = {
  text: ["text"], thinking: ["thinking", "signature"], tool_use: ["id", "name"], tool_result: ["tool_use_id"],
}
type ClaudeCliFrameCoverage = "known_envelope" | "vendor_extension"

/** Compatibility classification is explicit: extra/future frames remain
 * available to existing consumers but are not claimed as known protocol coverage.
 */
export function classifyClaudeCliFrame(value: Record<string, unknown>): ClaudeCliFrameCoverage {
  return KNOWN_TYPES.has(String(value.type)) ? "known_envelope" : "vendor_extension"
}

/** Shadow mode (S2): the collector handles every JSON object line exactly as
 * before (`handleEvent`), and only an unparsable line is malformed output.
 * This validator runs on each of those lines and only counts disagreements.
 */
export function createClaudeCliStreamJsonShadowValidation(onFirstFailure?: (frameType: string) => void) {
  const shadow = createProviderShadowValidation(onFirstFailure)
  return {
    observe: (frame: Record<string, unknown>) => shadow.observe(claudeCliShadowFrameType(frame), frame, validateClaudeCliStreamJsonFrame),
    failures: shadow.failures,
  }
}

function claudeCliShadowFrameType(value: Record<string, unknown>): string {
  const detail = value.type === "stream_event" ? (isProviderWireRecord(value.event) ? value.event.type : undefined) : value.subtype
  return detail === undefined ? providerShadowFrameType(value.type) : providerShadowFrameType(value.type, detail)
}

export function validateClaudeCliStreamJsonFrame(value: unknown): value is Record<string, unknown> {
  if (!isProviderWireRecord(value) || !validateProviderWireJson(value) || typeof value.type !== "string" || !value.type) return false
  for (const key of ["session_id", "uuid", "parent_tool_use_id"]) {
    if (!hasOptionalWireField(value, key, (field) => field === null || isWireString(field))) return false
  }
  if ((value.type === "system" || value.type === "result") && !hasOptionalWireField(value, "subtype", isWireString)) return false
  if (value.type === "assistant" || value.type === "user") {
    if (!isProviderWireRecord(value.message)) return false
    if (!hasOptionalWireField(value.message, "id", isWireString)) return false
    const content = value.message.content
    if (content !== undefined && typeof content !== "string" && (!Array.isArray(content) || !content.every(validateContentBlock))) return false
  }
  if (value.type === "stream_event") {
    if (!isProviderWireRecord(value.event) || typeof value.event.type !== "string" || !value.event.type) return false
    const inner = value.event
    if (inner.type === "content_block_delta") {
      if (!isProviderWireRecord(inner.delta) || typeof inner.delta.type !== "string" || !inner.delta.type) return false
      const field = Object.hasOwn(DELTA_STRING_FIELDS, inner.delta.type) ? DELTA_STRING_FIELDS[inner.delta.type] : null
      if (field && !hasOptionalWireField(inner.delta, field, isWireString)) return false
    }
    if (inner.type === "content_block_start" && !validateContentBlock(inner.content_block)) return false
    if (inner.type === "message_start" && !isProviderWireRecord(inner.message)) return false
  }
  if (value.type === "result") {
    if (!hasOptionalWireField(value, "is_error", (field) => typeof field === "boolean")) return false
    if (!hasOptionalWireField(value, "result", isWireString)) return false
    if (!hasOptionalWireField(value, "usage", (field) => field === null || isProviderWireRecord(field))) return false
    if (!hasOptionalWireField(value, "modelUsage", isProviderWireRecord)) return false
  }
  if (value.type === "rate_limit_event" && !isProviderWireRecord(value.rate_limit_info)) return false
  return true
}

function validateContentBlock(value: unknown): boolean {
  if (!isProviderWireRecord(value) || typeof value.type !== "string" || !value.type) return false
  const fields = Object.hasOwn(CONTENT_STRING_FIELDS, value.type) ? CONTENT_STRING_FIELDS[value.type] : []
  for (const key of fields) {
    if (!hasOptionalWireField(value, key, isWireString)) return false
  }
  // The frame-level JSON guard already validates dynamic tool input and every
  // vendor extension. Semantic string fields belong only to known variants.
  return true
}
