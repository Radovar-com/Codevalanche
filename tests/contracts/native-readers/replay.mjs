// Read only the serial Cargo sample transcript. The adapters use fixed
// requests and an injected in-memory transport, never an application profile.
import assert from "node:assert/strict"
import { readFileSync } from "node:fs"
import { verifyWriterTests } from "../../../scripts/contracts/native-writer-gate.mjs"
import { sampleCases } from "../../../scripts/contracts/native-sample-cases.mjs"
import { verifySamples } from "./verify.mjs"

const transcript = readFileSync(0, "utf8")
const marker = "CV_MESSAGE_SAMPLE "
const results = []
const samples = new Map()
let current
for (const line of transcript.split(/\r?\n/u).map(row => row.trimEnd()).filter(Boolean)) {
  if (line.startsWith(marker)) {
    assert.ok(current, "sample outside a test")
    samples.get(current).push(JSON.parse(line.slice(marker.length)))
  } else if (current) {
    assert.equal(line, "ok", current)
    results.push("test " + current + " ... ok")
    current = undefined
  } else if (line.startsWith("test ") && line.endsWith(" ...")) {
    current = line.slice(5, -4)
    assert.ok(!samples.has(current), current)
    samples.set(current, [])
  } else results.push(line)
}
assert.equal(current, undefined)
verifyWriterTests(results.join("\n"), sampleCases.map(row => row.test))
const totals = {}
for (const plan of sampleCases) {
  const { consume } = await import("./" + plan.reader + ".mjs")
  totals[plan.id] = await verifySamples(plan, samples.get(plan.test), consume)
}
console.log(JSON.stringify(totals))
