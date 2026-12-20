import data from "../../../contracts/redaction/shapes.json" with { type: "json" }

type TextMaskPolicy = keyof typeof data.textMaskPolicies
type BodyBounds = { body?: string; min?: number; max?: number | null }
type ProviderShape = {
  readonly name: string
  readonly prefix: string
  readonly body: string
  readonly min: number
  readonly max: number | null
  readonly strictMin?: number
  readonly strictBody?: string
  readonly stream?: BodyBounds
  readonly text?: Readonly<Record<string, BodyBounds | undefined>>
}
const BODY_CLASS: Readonly<Record<string, string>> = data.bodyClasses
const shapes: readonly ProviderShape[] = [...data.shapes].sort((a, b) => b.prefix.length - a.prefix.length)

function findShape(name: string): ProviderShape {
  const shape = shapes.find((entry) => entry.name === name)
  if (!shape) throw new Error(`Unknown secret shape: ${name}`)
  return shape
}

function escapePrefix(prefix: string): string {
  return prefix.replace(/[.*+?^${}()|[\]\\]/gu, "\\$&")
}

function shapeSource(shape: ProviderShape, body: string, min: number, max: number | null): string {
  const bodyClass = BODY_CLASS[body]
  if (!bodyClass) throw new Error(`Unknown secret body class: ${body}`)
  return `${escapePrefix(shape.prefix)}${bodyClass}{${min},${max ?? ""}}`
}

export function secretShapeSource(strict = false): string {
  return shapes.map((shape) => shapeSource(
    shape,
    strict ? shape.strictBody ?? shape.body : shape.body,
    strict ? shape.strictMin ?? shape.min : shape.min,
    strict ? null : shape.max,
  )).join("|")
}

/** Match a known value shape with the selected surface's existing bounds. */
export function providerTokenPattern(
  name: string,
  policy: string,
  wholeWord = policy === "release",
): RegExp {
  const shape = findShape(name)
  const bounds = policy === "stream" ? shape.stream : shape.text?.[policy]
  if (!bounds) throw new Error(`Missing secret shape policy: ${name} / ${policy}`)
  const source = shapeSource(shape, bounds.body ?? shape.body, bounds.min ?? shape.min, bounds.max === undefined ? shape.max : bounds.max)
  return new RegExp(`\\b${source}${wholeWord ? "\\b" : ""}`, "g")
}

export function providerTokenPatterns(policy: TextMaskPolicy): readonly RegExp[] {
  const { rules, wholeWord } = data.textMaskPolicies[policy]
  return rules.map(({ shape, bounds }) => providerTokenPattern(shape, bounds, wholeWord))
}

export const PROVIDER_TEXT_TRIGGER_SOURCE = [...new Set(
  Object.values(data.textMaskPolicies).flatMap(({ rules }) => rules.map(({ shape }) => escapePrefix(findShape(shape).prefix))),
)].join("|")

/** Apply only value-shaped provider rules. Labels, fields and display policy belong to the caller. */
export function maskProviderTokenShapes(text: string, patterns: readonly RegExp[], marker: string): string {
  return patterns.reduce((value, pattern) => value.replace(pattern, marker), text)
}
