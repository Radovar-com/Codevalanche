import assert from "node:assert/strict"
import fs from "node:fs"
import test from "node:test"
import recorded from "./fn2-image-oracle-performance-data.mjs"
import baselines from "./fn2-image-oracle-performance-baselines.mjs"
const report = process.env.FN2_IMAGE_REPORT ? JSON.parse(fs.readFileSync(process.env.FN2_IMAGE_REPORT,"utf8")) : recorded
test("native image benchmark proves equal bytes and states its measured boundary", () => {
  assert.equal(report.nodeVersion, "v24.18.1")
  assert.match(report.rustVersion, /^rustc 1\.97\.1 /)
  assert.equal(report.warmup, 50); assert.equal(report.samples, 500)
  assert.equal(report.fullIngressHttp, false); assert.equal(report.ingress131Acceptance, "NERULAT")
  assert.equal(report.sourcesUnchangedDuringSamples, true)
  assert.deepEqual(report.modes.map(row => row.mode), ["deterministic_mock", "real_loopback_transport"])
  for (const mode of report.modes) {
    assert.equal(mode.native.fullIngressHttp, false)
    assert.equal(mode.native.publicDnsAndTls, false)
    assert.equal(mode.native.profile, "debug")
    assert.deepEqual(mode.node.map(row => row.size), [70, 1048576, 8388608])
    for (const [index, node] of mode.node.entries()) {
      const native = mode.native.cases[index]
      assert.equal(native.size, node.size); assert.equal(native.sha256, node.sha256)
      for (const phase of ["coldCache", "warmCache"]) for (const owner of [node, native]) {
        const row = owner[phase]
        assert.equal(row.warmup, 50); assert.equal(row.samples, 500)
        assert.equal(row.sortedSamplesMs.length, 500)
        assert.equal(row.p95Ms, row.sortedSamplesMs[474])
        assert.equal(row.medianMs, (row.sortedSamplesMs[249] + row.sortedSamplesMs[250]) / 2)
        assert.equal(row.sha256, node.sha256); assert.equal(row.allSamplesByteEqual, true)
        assert.equal(row.upstreamRequests, phase === "coldCache" ? 550 : 1)
      }
    }
  }
})
test("component budget verdict follows the measured tails and can be enforced explicitly", () => {
  const regressions = []
  for (const mode of report.modes) for (const [index, node] of mode.node.entries()) for (const phase of ["coldCache", "warmCache"]) {
    const rustP95 = mode.native.cases[index][phase].p95Ms
    if (rustP95 > node[phase].p95Ms) regressions.push(`${mode.mode}/${node.id}/${phase}: Rust ${rustP95} > Node ${node[phase].p95Ms} ms`)
  }
  assert.equal(report.componentP95BudgetPassed, regressions.length === 0)
  if (process.env.FN2_IMAGE_ENFORCE_COMPONENT_BUDGET === "1") assert.deepEqual(regressions, [])
})
test("both pre-repair cold-tail failures remain inspectable beside the repaired run", () => {
  for (const report of Object.values(baselines)) {
    assert.equal(report.samples, 500); assert.equal(report.warmup, 50)
    const socket = report.modes.find(row => row.mode === "real_loopback_transport")
    assert.ok(socket.node.some((row, index) => socket.native.cases[index].coldCache.p95Ms > row.coldCache.p95Ms))
  }
  assert.equal(recorded.componentP95BudgetPassed, true)
})
