import assert from "node:assert/strict"
import { test } from "node:test"
import { runInNewContext } from "node:vm"
import { scriptLiteral } from "../_helpers/scriptLiteral.mts"

test("a value written into a page's script reads back the same and cannot close the script", () => {
  const value = { text: "</script><!-- \u2028\u2029 \"quoted\" 'x' \\ ${a}", list: [1, null, true] }
  const written = scriptLiteral(value)
  assert.doesNotMatch(written, /[<>\u2028\u2029]/u)
  assert.equal(JSON.stringify(runInNewContext(`(${written})`)), JSON.stringify(value))
  assert.equal(scriptLiteral(undefined), "undefined")
})
