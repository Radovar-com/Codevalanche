import assert from "node:assert/strict"
import test from "node:test"
import { isBoundedArray, readExactSerializableArray } from "../../lib/core/readExactSerializableArray.ts"

test("the array reader copies data entries, enforces length and applies the item predicate", () => {
  const values = Object.freeze([1, 2])
  const result = readExactSerializableArray(values, 2)
  assert.deepEqual(result, [1, 2])
  assert.notEqual(result, values)
  assert.equal(readExactSerializableArray(values, 1), null)
  assert.equal(isBoundedArray(values, 2, Number.isInteger), true)
  assert.equal(isBoundedArray([1, "2"], 2, Number.isInteger), false)
  assert.deepEqual(readExactSerializableArray([], 0), [])
})

test("non-data entries, holes, extra properties and exotic arrays are refused without invoking getters", () => {
  let reads = 0
  const accessor = Object.defineProperty([], "0", { enumerable: true, get() { reads++; return 0 } })
  const revoked = Proxy.revocable([], {})
  revoked.revoke()
  for (const bad of [
    accessor, Array(1), Object.defineProperty([1], "0", { enumerable: false }),
    Object.assign([1], { extra: 2 }), Object.assign([], { [Symbol("extra")]: 2 }),
    Object.setPrototypeOf([], null), revoked.proxy, null,
  ]) {
    assert.equal(readExactSerializableArray(bad, 4), null)
    assert.equal(isBoundedArray(bad, 4, () => true), false)
  }
  assert.equal(reads, 0)
})
