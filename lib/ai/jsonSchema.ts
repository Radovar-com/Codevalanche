export type JsonSchema = {
  [key: string]: unknown
}

export type JsonSchemaSpec = {
  name: string
  schema: JsonSchema
  strict?: boolean
}

export function safeParseJsonObject(text: string): unknown {
  return JSON.parse(extractJsonCandidateFromLocalModelText(text))
}

/**
 * Robust JSON extraction for local model output.
 *
 * Cloud providers enforce JSON natively (json_schema / JSON mode). Local
 * models — especially reasoning families like deepseek-r1 — wrap their
 * answer in <think> blocks, markdown fences, or prose preambles even when
 * the prompt demands raw JSON. This extractor normalizes those quirks so the
 * agent loop's existing schema validation judges the actual payload.
 *
 * Honesty rule: extraction never fabricates structure. When no balanced JSON
 * object can be found, the trimmed original text is returned so the schema
 * validation (and its bounded retry contract) fails loudly instead of a
 * silent success on unusable output.
 */

export function extractJsonCandidateFromLocalModelText(text: string): string {
  const withoutThink = stripReasoningBlocks(text)
  const fenced = extractFencedBlock(withoutThink)
  const candidate = fenced ?? withoutThink
  const balanced = extractFirstBalancedJsonObject(candidate)
  if (balanced) {
    return balanced
  }
  return withoutThink.trim() || text.trim()
}

/**
 * Removes <think>…</think> reasoning blocks. An unterminated opening tag
 * drops everything from the tag on only when a JSON object exists before it;
 * otherwise the text after the tag is kept (some models forget the closer
 * and put the answer after it).
 */
function stripReasoningBlocks(text: string): string {
  const closed = text.replace(/<think>[\s\S]*?<\/think>/gi, "")
  const openIndex = closed.search(/<think>/i)
  if (openIndex === -1) {
    return closed
  }
  const before = closed.slice(0, openIndex)
  const after = closed.slice(openIndex).replace(/<think>/i, "")
  return extractFirstBalancedJsonObject(before) ? before : `${before}${after}`
}

function extractFencedBlock(text: string): string | null {
  const match = /```(?:json)?\s*([\s\S]*?)```/i.exec(text)
  const inner = match?.[1]?.trim()
  return inner ? inner : null
}

/**
 * Scans for the first balanced top-level JSON object, respecting string
 * literals and escapes. Returns null when no complete object exists.
 */
function extractFirstBalancedJsonObject(text: string): string | null {
  const start = text.indexOf("{")
  if (start === -1) {
    return null
  }
  let depth = 0
  let inString = false
  let escaped = false
  for (let index = start; index < text.length; index += 1) {
    const char = text[index]!
    if (escaped) {
      escaped = false
      continue
    }
    if (inString) {
      if (char === "\\") {
        escaped = true
      } else if (char === '"') {
        inString = false
      }
      continue
    }
    if (char === '"') {
      inString = true
      continue
    }
    if (char === "{") {
      depth += 1
      continue
    }
    if (char === "}") {
      depth -= 1
      if (depth === 0) {
        return text.slice(start, index + 1)
      }
    }
  }
  return null
}
