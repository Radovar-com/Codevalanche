import assert from "node:assert/strict"
import test from "node:test"
import { isBoundedArray, readExactSerializableArray } from "../../lib/desktop/host-contract/readExactSerializableArray.ts"
import { isCodevalancheDesktopMenuKeymapGetResult, isCodevalancheDesktopMenuKeymapSetRequest } from "../../lib/desktop/codevalancheDesktopHostContract.ts"

test("menu keymap records require dense modifier arrays without reading accessors", () => {
  const check = (modifiers: unknown, expected: boolean, key = "Enter") => {
    const chord = { modifiers, key }
    const keymap = { submit: { chord, condition: null } }
    assert.equal(isCodevalancheDesktopMenuKeymapGetResult({ ok: true, keymap }), expected)
    assert.equal(isCodevalancheDesktopMenuKeymapSetRequest({ action: "set", overrides: {}, keymap }), expected)
    assert.equal(isCodevalancheDesktopMenuKeymapSetRequest({ action: "set", overrides: { submit: chord }, keymap: {} }), expected)
  }
  check(Object.freeze(["ctrl", "shift"]), true)
  check([], true, "F1")
  const bare = { chord: { modifiers: [], key: "Enter" }, condition: null }
  assert.equal(isCodevalancheDesktopMenuKeymapGetResult({ ok: true, keymap: { submit: bare } }), false)
  check(new Array(2), false)
  check(Object.assign(["ctrl"], { unexpected: true }), false)
  check([42], false)
  let invoked = false
  const getter = Object.defineProperty([], "0", {
    enumerable: true, get() { invoked = true; return "shift" },
  })
  check(getter, false)
  assert.equal(invoked, false)
})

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
