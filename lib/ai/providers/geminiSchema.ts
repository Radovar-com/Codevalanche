import type { JsonSchema } from "../jsonSchema.ts"

const UNSUPPORTED_GEMINI_SCHEMA_KEYS = new Set([
  "$schema",
  "allOf",
  "contains",
  "default",
  "dependentRequired",
  "dependentSchemas",
  "examples",
  "exclusiveMaximum",
  "exclusiveMinimum",
  "if",
  "maxLength",
  "minLength",
  "multipleOf",
  "not",
  "pattern",
  "patternProperties",
  "propertyNames",
  "readOnly",
  "then",
  "title",
  "unevaluatedProperties",
  "uniqueItems",
  "writeOnly",
])

export function toGeminiResponseSchema(schema: JsonSchema): JsonSchema {
  return toGeminiResponseJsonSchema(schema)
}

export function toGeminiResponseJsonSchema(schema: JsonSchema): JsonSchema {
  return normalizeGeminiJsonSchemaValue(schema) as JsonSchema
}

function normalizeGeminiJsonSchemaValue(value: unknown): unknown {
  if (Array.isArray(value)) {
    return value.map((item) => normalizeGeminiJsonSchemaValue(item))
  }
  if (!isRecord(value)) {
    return value
  }

  const constValue = value.const
  const normalized: Record<string, unknown> = {}
  for (const [key, rawEntry] of Object.entries(value)) {
    if (UNSUPPORTED_GEMINI_SCHEMA_KEYS.has(key) || key === "const") {
      continue
    }
    if (key === "type") {
      const normalizedType = normalizeJsonSchemaType(rawEntry)
      if (normalizedType.type) {
        normalized.type = normalizedType.type
      }
      if (normalizedType.nullable) {
        normalized.nullable = true
      }
      continue
    }
    if ((key === "oneOf" || key === "anyOf") && Array.isArray(rawEntry)) {
      normalized[key] = rawEntry.map((entry) => normalizeGeminiJsonSchemaValue(entry))
      continue
    }
    if (key === "properties" && isRecord(rawEntry)) {
      normalized.properties = Object.fromEntries(
        Object.entries(rawEntry).map(([propertyName, propertySchema]) => [
          propertyName,
          normalizeGeminiJsonSchemaValue(propertySchema),
        ]),
      )
      continue
    }
    normalized[key] = normalizeGeminiJsonSchemaValue(rawEntry)
  }

  if (constValue !== undefined) {
    normalized.type = inferGeminiSchemaType(constValue)
    normalized.enum = [constValue]
  }

  if (!normalized.type) {
    if (Array.isArray(normalized.anyOf) || Array.isArray(normalized.oneOf)) {
      return normalized
    }
    if (isRecord(normalized.properties)) {
      normalized.type = "object"
    } else if (normalized.items) {
      normalized.type = "array"
    } else if (Array.isArray(normalized.enum)) {
      normalized.type = inferEnumType(normalized.enum)
    } else {
      normalized.type = "object"
    }
  }

  return normalized
}

function normalizeJsonSchemaType(value: unknown): {
  type?: string
  nullable: boolean
} {
  if (typeof value === "string") {
    return { type: value === "null" ? undefined : value, nullable: value === "null" }
  }
  if (!Array.isArray(value)) {
    return { nullable: false }
  }

  const nullable = value.includes("null")
  const type = value.find((candidate): candidate is string =>
    typeof candidate === "string" && candidate !== "null",
  )
  return { type, nullable }
}

function inferEnumType(values: unknown[]): string {
  if (values.every((value) => typeof value === "number")) {
    return "number"
  }
  if (values.every((value) => typeof value === "boolean")) {
    return "boolean"
  }
  return "string"
}

function inferGeminiSchemaType(value: unknown): string {
  if (typeof value === "number") {
    return "number"
  }
  if (typeof value === "boolean") {
    return "boolean"
  }
  if (Array.isArray(value)) {
    return "array"
  }
  if (isRecord(value)) {
    return "object"
  }
  return "string"
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null
}
