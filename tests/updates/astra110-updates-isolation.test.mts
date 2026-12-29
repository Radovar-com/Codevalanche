import assert from "node:assert/strict"
import { mkdtemp, rm, writeFile } from "node:fs/promises"
import { writeFileSync } from "node:fs"
import { createRequire } from "node:module"
import os from "node:os"
import path from "node:path"
import test from "node:test"

const { handoffCodevalancheDesktopUpdaterVerification } = createRequire(import.meta.url)("../../lib/desktop/codevalancheDesktopUpdaterVerificationGate.cjs")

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
