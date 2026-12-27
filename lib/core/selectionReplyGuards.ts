import { readExactSerializableArray } from "./readExactSerializableArray.ts"
import { readExactSerializableRecordOrNull } from "./readExactSerializableRecord.ts"

type ReadCheck<T> = (raw: unknown) => raw is T
export type GuardedValue<G> = G extends ReadCheck<infer T> ? T : never

export const text = (raw: unknown): raw is string => typeof raw === "string"
export const flag = (raw: unknown): raw is boolean => typeof raw === "boolean"
export const integer = (raw: unknown): raw is number =>
  typeof raw === "number" && Number.isSafeInteger(raw) && raw >= 0
export const empty = (raw: unknown): raw is readonly [] => readExactSerializableArray(raw, 0) !== null

export function literal<const T extends string | boolean | null>(...values: readonly T[]): ReadCheck<T> {
  return (raw): raw is T => values.some(value => value === raw)
}

export function array<T>(item: ReadCheck<T>): ReadCheck<readonly T[]> {
  return (raw): raw is readonly T[] => readExactSerializableArray(raw, Infinity)?.every(item) === true
}

export function either<G extends readonly ReadCheck<unknown>[]>(...guards: G): ReadCheck<GuardedValue<G[number]>> {
  return (raw): raw is GuardedValue<G[number]> => guards.some(matches => matches(raw))
}

export function record<G extends Record<string, ReadCheck<unknown>>>(fields: G) {
  const keys = Object.keys(fields)
  return (raw: unknown): raw is { readonly [K in keyof G]: GuardedValue<G[K]> } => {
    const row = readExactSerializableRecordOrNull(raw, keys)
    return row !== null && keys.every(key => fields[key]!(row[key]))
  }
}
