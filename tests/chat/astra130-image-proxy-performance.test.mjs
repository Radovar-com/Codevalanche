import assert from "node:assert/strict"
import { createHash } from "node:crypto"
import { readFileSync } from "node:fs"
import test from "node:test"

const report = JSON.parse(readFileSync(process.env.ASTRA130_IMAGE_REPORT ?? new URL("../../audit/ASTRA-130/image-proxy-performance.json", import.meta.url), "utf8"))

test("image cache transport floor demonstrates why this whole group stays in Node", () => {
  assert.equal(report.nodeVersion, "v24.18.1")
  assert.equal(report.selectedOwner, "node")
  assert.equal(report.nativeIsCompleteProxy, false, "transport probe must never be presented as a migrated group")
  assert.ok(report.measured >= 500)
  assert.deepEqual(report.cases.map(item => item.size), [8, 1024 * 1024, 8 * 1024 * 1024])
  for (const item of report.cases) {
    if (process.env.ASTRA130_IMAGE_CANDIDATE_BUDGET === "1") {
      // Deliberately used for the red admission check before retaining Node.
      assert.ok(item.nativeTransportFloor.p95Ms <= item.before.p95Ms,
        `Rust transport floor ${item.nativeTransportFloor.p95Ms} > Node ${item.before.p95Ms} ms at ${item.size} bytes`)
    } else {
      assert.ok(item.nativeTransportFloor.p95Ms > Math.max(item.before.p95Ms, item.after.p95Ms),
        `transport exclusion requires measured evidence at ${item.size} bytes`)
    }
  }
})

test("final image proxy uses the identical measured Node code, with no new limits or click gate", () => {
  for (const [file, sha256] of Object.entries(report.sources)) {
    const current = createHash("sha256").update(readFileSync(new URL(`../../${file}`, import.meta.url))).digest("hex")
    assert.equal(current, sha256, file)
  }
})
