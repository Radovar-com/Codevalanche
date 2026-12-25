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

function readBodyClass(body: string): string {
  const bodyClass = BODY_CLASS[body]
  if (!bodyClass) throw new Error(`Unknown secret body class: ${body}`)
  return bodyClass
}

function shapeSource(shape: ProviderShape, body: string, min: number, max: number | null): string {
  const bodyClass = readBodyClass(body)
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

/** One credential shape as the native redactors apply it: prefix, body class, body length. */
export type NativeSecretShape = {
  readonly name: string
  readonly prefix: string
  readonly body: string
  readonly min: number
  readonly max: number | null
}

/** The shapes every native redactor masks, in catalog order (Rust `SHAPES`). */
// `native` is `true`, or the body and length the native side uses instead (as in the Rust generator).
const NATIVE_SECRET_SHAPES: readonly NativeSecretShape[] = (data.shapes as readonly (ProviderShape & { readonly native?: boolean | Partial<NativeSecretShape> })[])
  .filter((shape) => shape.native)
  .map((shape) => (typeof shape.native === "object" ? { ...shape, ...shape.native } : shape))
  .map(({ name, prefix, body, min, max }) => ({ name, prefix, body, min, max: max ?? null }))

/** The historical stream thresholds, shortest prefix first (Rust `STREAM_OVERRIDES`). */
const STREAM_OVERRIDE_SHAPES: readonly NativeSecretShape[] = (data.shapes as readonly ProviderShape[])
  .filter((shape) => shape.stream)
  .map(({ name, prefix, body, min, stream }) => ({ name, prefix, body: stream!.body ?? body, min: stream!.min ?? min, max: stream!.max ?? null }))
  .sort((a, b) => a.prefix.length - b.prefix.length)

/** What a live text stream recognizes: the stream thresholds, then every other native shape. */
export const STREAM_SECRET_SHAPES: readonly NativeSecretShape[] = [...STREAM_OVERRIDE_SHAPES, ...NATIVE_SECRET_SHAPES]
  .filter((shape, index, all) => all.findIndex((other) => other.prefix === shape.prefix) === index)

/** One test per body class, for code units read one at a time. */
export function secretShapeBodyAccepts(body: string): (code: number) => boolean {
  const bodyClass = readBodyClass(body)
  const pattern = new RegExp(`^${bodyClass}$`, "u")
  return (code) => pattern.test(String.fromCharCode(code))
}

export const NATIVE_SECRET_TRIGGER_SOURCE = NATIVE_SECRET_SHAPES.map((shape) => escapePrefix(shape.prefix)).join("|")

// A token starts where no ASCII word character precedes it, as in the native finder.
const NATIVE_SECRET_PATTERNS = NATIVE_SECRET_SHAPES.map((shape) =>
  new RegExp(`(?<![A-Za-z0-9_])${shapeSource(shape as ProviderShape, shape.body, shape.min, shape.max)}`, "g"))

/** Every native-shape token, earliest first and then longest, never overlapping. */
export function findNativeSecretShapes(text: string): { start: number; end: number; prefixLength: number }[] {
  const found: { start: number; end: number; prefixLength: number }[] = []
  NATIVE_SECRET_PATTERNS.forEach((pattern, ordinal) => {
    for (const match of text.matchAll(pattern)) {
      found.push({ start: match.index, end: match.index + match[0].length, prefixLength: NATIVE_SECRET_SHAPES[ordinal]!.prefix.length })
    }
  })
  found.sort((a, b) => a.start - b.start || b.end - a.end)
  const kept: typeof found = []
  for (const token of found) if (!kept.length || token.start >= kept.at(-1)!.end) kept.push(token)
  return kept
}

/** `text` with every native-shape token replaced by `marker`. */
export function maskNativeSecretShapes(text: string, marker: string): string {
  const found = findNativeSecretShapes(text)
  if (!found.length) return text
  let out = "", copied = 0
  for (const token of found) { out += text.slice(copied, token.start) + marker; copied = token.end }
  return out + text.slice(copied)
}
