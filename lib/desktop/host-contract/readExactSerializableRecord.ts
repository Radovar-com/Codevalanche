import { isBoundedArray, readExactSerializableArray } from "./readExactSerializableArray.ts"

export {
  readExactSerializableRecord,
  readExactSerializableRecordOrNull,
} from "../../core/readExactSerializableRecord.ts"

/** Return a data snapshot for callers that also need to compare order or length. */
export function readExactSerializableItems(value: unknown): readonly unknown[] | null {
  try {
    return Array.isArray(value) ? readExactSerializableArray(value, value.length) : null
  } catch {
    return null
  }
}

/** Some desktop records constrain each element but have no separate size limit. */
export function isExactSerializableArray(
  value: unknown,
  acceptsEntry: (entry: unknown) => boolean,
): value is readonly unknown[] {
  try {
    return Array.isArray(value) && isBoundedArray(value, value.length, acceptsEntry)
  } catch {
    return false
  }
}
