import assert from "node:assert/strict"
import { mkdtemp, rm, writeFile } from "node:fs/promises"
import { writeFileSync } from "node:fs"
import { createRequire } from "node:module"
import os from "node:os"
import path from "node:path"
import test from "node:test"
import { createCodevalancheDesktopUpdateService } from "../../lib/desktop/updates/codevalancheDesktopUpdateService.ts"

const { handoffCodevalancheDesktopUpdaterVerification } = createRequire(import.meta.url)("../../lib/desktop/codevalancheDesktopUpdaterVerificationGate.cjs")

test("characterization: a broken update listener never blocks the next listener or changes the published state", async () => {
  const service = createCodevalancheDesktopUpdateService({ stagingRoot: "/unused/astra110-listener", currentVersion: "1.0.0" })
  const seen: string[] = []
  const unsubscribe = service.subscribe(() => { throw new Error("listener unavailable") })
  service.subscribe(state => { seen.push(state.failureCode) })
  assert.deepEqual(await service.check(), { ok: false, error: "update_delivery_not_configured" })
  assert.deepEqual(seen, ["update_delivery_not_configured"])
  assert.equal(service.getState().failureCode, "update_delivery_not_configured")
  unsubscribe()
  assert.deepEqual(await service.check(), { ok: false, error: "update_delivery_not_configured" })
  assert.equal(seen.length, 2)
})

test("a broken update listener reaches the common journal as a warning with the original cause", async () => {
  const cause = new Error("listener unavailable")
  const records: Array<Record<string, unknown>> = []
  const service = createCodevalancheDesktopUpdateService({
    stagingRoot: "/unused/astra110-listener", currentVersion: "1.0.0",
    dependencies: { log: { warn: (fields: Record<string, unknown>) => { records.push(fields) } } },
  })
  service.subscribe(() => { throw cause })
  const seen: string[] = []
  service.subscribe(state => { seen.push(state.failureCode) })
  assert.deepEqual(await service.check(), { ok: false, error: "update_delivery_not_configured" })
  assert.deepEqual(seen, ["update_delivery_not_configured"])
  assert.equal(records.length, 1)
  assert.equal(records[0]?.code, "update_listener_failed")
  assert.equal((records[0]?.error as Error)?.cause, cause)
})

test("characterization: malformed native handoff JSON stays refused and still tries a durable receipt when present", async () => {
  const root = await mkdtemp(path.join(os.tmpdir(), "astra110-handoff-"))
  try {
    const verifier = path.join(root, "verifier")
    const installer = path.join(root, "installer.exe")
    await writeFile(verifier, "fixture only; the injected runner owns this test")
    for (const withReceipt of [false, true]) {
      let reconciles = 0
      const result = handoffCodevalancheDesktopUpdaterVerification({
        action: "install", env: { CODEVALANCHE_DESKTOP_UPDATER_VERIFICATION_EXE: verifier },
        packagePath: installer, expectedPackagePath: installer,
        artifactUrl: "https://updates.example.test/installer.exe", fileName: "installer.exe",
        expectedSizeBytes: 1, sha512: "fixture", targetVersion: "1.0.1", currentVersion: "1.0.0",
        dependencies: {
          runUpdaterHandoff: (input: { receiptPath: string }) => {
            if (withReceipt) writeFileSync(input.receiptPath, "durable operation exists")
            return { ok: true, exitCode: 0, handoffLine: "malformed native reply" }
          },
          runUpdaterHandoffReconcile: () => {
            reconciles += 1
            return { ok: true, exitCode: 0, handoffLine: "also malformed" }
          },
        },
      })
      assert.deepEqual(result, { ok: false, state: "refused", error: "rust_handoff_refused" })
      assert.equal(reconciles, withReceipt ? 1 : 0)
    }
  } finally { await rm(root, { recursive: true, force: true }) }
})
