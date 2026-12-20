import type { JsonSchema } from "../jsonSchema.ts"

export function toOpenAiResponseJsonSchema(schema: JsonSchema): JsonSchema {
  return normalizeOpenAiJsonSchemaValue(schema) as JsonSchema
}

function normalizeOpenAiJsonSchemaValue(value: unknown): unknown {
  if (Array.isArray(value)) {
    return value.map((item) => normalizeOpenAiJsonSchemaValue(item))
  }
  if (!isRecord(value)) {
    return value
  }

  const constValue = value.const
  const normalized: Record<string, unknown> = {}

  for (const [key, rawEntry] of Object.entries(value)) {
    if (key === "const") {
      continue
    }
    if (key === "oneOf" && Array.isArray(rawEntry)) {
      normalized.anyOf = rawEntry.map((entry) => normalizeOpenAiJsonSchemaValue(entry))
      continue
    }
    normalized[key] = normalizeOpenAiJsonSchemaValue(rawEntry)
  }

  if (constValue !== undefined && !Array.isArray(normalized.enum)) {
    normalized.enum = [constValue]
    if (!normalized.type) {
      normalized.type = inferJsonSchemaType(constValue)
    }
  }

  return normalized
}

function inferJsonSchemaType(value: unknown): string {
  if (typeof value === "number") return "number"
  if (typeof value === "boolean") return "boolean"
  if (Array.isArray(value)) return "array"
  if (isRecord(value)) return "object"
  if (value === null) return "null"
  return "string"
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null
}
