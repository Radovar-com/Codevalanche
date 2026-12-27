import assert from "node:assert/strict"
import test from "node:test"
import { literalTest, verifyLiteralMatches } from "../../scripts/contracts/search-match-parity.mjs"

// Comparator tests only. The --full gate supplies genuine cargo stdout and
// requires both checks. The synthetic rows do not count as native coverage.
const success = "test result: ok. 1 passed; 0 failed; 0 ignored; 0 measured; 23 filtered out; finished in 0.02s"
function log({ change = () => {}, encode = JSON.stringify } = {}) {
  const rows = Array.from({ length: 172 }, (_, i) => {
    const prefix = i < 12 ? "𐐀K" + i : (i - 12) + ":Ⱥ"
    const hit = "«K😀»"
    const start = Buffer.byteLength(prefix)
    const exact = i % 2 !== 0
    return [prefix, hit, "«k😀»", exact, exact ? [] : [[start, start + 11, prefix.length, prefix.length + 5, hit]]]
  })
  const payload = [0x41c7b93d, 12, rows]
  change(rows, payload)
  return ["running 1 test", "test " + literalTest + " ... ",
    "CV_STUDIO_LITERAL_MATCHES " + encode(payload), "ok", success, ""].join("\n")
}

test("Workspace search checks original UTF-8 bytes and UTF-16 offsets with the live Studio reader", () => {
  const expected = { seed: 0x41c7b93d, fixed: 12, generated: 160, compared: 172 }
  assert.deepEqual(verifyLiteralMatches(log()), expected)
  assert.deepEqual(verifyLiteralMatches(log().replaceAll("\n", "\r\n")), expected)
  for (const change of [
    rows => rows[0][4][0][0]++, rows => rows[0][4][0][1]--, rows => rows[0][4][0][2]++,
    rows => rows[0][4][0][3]--, rows => { rows[0][4][0][4] = "«k😀»" },
    rows => { rows[0][4] = [] }, rows => { rows[1][3] = false }, rows => { rows[12][2] = "«é😀»" },
  ]) assert.throws(() => verifyLiteralMatches(log({ change })), /mismatch at row/)
})

test("Workspace search refuses missing or repeated native rows, an unconfirmed run and byte drift", () => {
  for (const change of [
    rows => rows.pop(), rows => rows.push(rows[1]), rows => { rows[2] = rows[0] },
    rows => { rows[12][0] = "wrong" }, (_, payload) => payload[0]++, (_, payload) => payload[1]--,
  ]) assert.throws(() => verifyLiteralMatches(log({ change })))
  const text = log()
  for (const bad of [text + text, text.replace("0 ignored", "1 ignored"), text.replace(literalTest, "another"),
    text.replace("\nok\n", "\nFAILED\n"), text.replace("running 1 test", "running 0 tests"), text.replace(success, "")]) {
    assert.throws(() => verifyLiteralMatches(bad), /unconfirmed/)
  }
  assert.throws(() => verifyLiteralMatches(log({ encode: row => JSON.stringify(row).replace("K", "\\u212a") })), /UTF-8/)
})
