import assert from "node:assert/strict"
import { createHash } from "node:crypto"
import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises"
import { tmpdir } from "node:os"
import path from "node:path"
import test, { mock } from "node:test"

import { CodevalancheDesktopUpdateFeedError } from "../../lib/desktop/updates/codevalancheDesktopUpdateFeedSource.ts"
import type { CodevalancheDesktopUpdateCandidate } from "../../lib/desktop/updates/codevalancheDesktopUpdateService.ts"

// UI translations load the complete renderer settings graph. They are not
// used by these service-state tests; keep the real update state contract.
mock.module("../../lib/localization/codevalancheStudioLocalization.ts", {
  namedExports: { translateCodevalancheStudio: (key: string) => key },
})
const { createCodevalancheDesktopUpdateService } = await import("../../lib/desktop/updates/codevalancheDesktopUpdateService.ts")

const installer = Buffer.from("fixture installer bytes")
const candidate: CodevalancheDesktopUpdateCandidate = {
  version: "1.0.2",
  channel: "stable",
  commit: "abcdef0123456789abcdef0123456789abcdef0123",
  artifactUrl: "https://releases.example.test/Creator-Setup.exe",
  fileName: "Creator-Setup.exe",
  expectedTotalBytes: installer.length,
  sha512: createHash("sha512").update(installer).digest("base64"),
  signerPins: null,
}

async function fixture() {
  const root = await mkdtemp(path.join(tmpdir(), "creator-astra2-update-"))
  let checkError: Error | null = null
  const service = createCodevalancheDesktopUpdateService({
    stagingRoot: root,
    currentVersion: "1.0.1",
    checkForUpdate: async () => {
      if (checkError) throw checkError
      return candidate
    },
    dependencies: {
      // The native process and network are the test boundary. Promotion and
      // metadata persistence use the production code on a real temp directory.
      inspectRustStaging: async request => {
        try {
          const contents = await readFile(request.destinationPath)
          assert.deepEqual(contents, installer)
          return { kind: "inspected", state: "published", bytes: contents.length }
        } catch (error) {
          if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error
          return { kind: "inspected", state: "absent", bytes: 0 }
        }
      },
      clearRustStaging: async request => {
        await rm(request.destinationPath, { force: true })
        return { kind: "cleared", staging: "removed" }
      },
      sweepRustStaging: async () => ({ kind: "swept", removedVersions: [], reclaimedBytes: 0, skippedEntries: [] }),
      withRelay: async (_url, run) => run("http://127.0.0.1:1/artifact"),
      runRustDownload: async request => {
        await mkdir(path.dirname(request.destinationPath), { recursive: true })
        await writeFile(request.destinationPath, installer)
        return { kind: "published", path: request.destinationPath, sha256: createHash("sha256").update(installer).digest("hex"), bytes: installer.length, resumed: false }
      },
    },
  })
  return {
    root,
    service,
    failChecks(error: Error) { checkError = error },
    resumeChecks() { checkError = null },
    async close() { await service.settle(); await rm(root, { recursive: true, force: true }) },
  }
}

test("a publisher halt withdraws the previous offer from download and resume", async () => {
  const f = await fixture()
  try {
    assert.deepEqual(await f.service.check(), { ok: true })
    f.failChecks(new CodevalancheDesktopUpdateFeedError("update_halted_by_publisher"))
    assert.deepEqual(await f.service.check(), { ok: false, error: "update_halted_by_publisher" })
    assert.deepEqual(await f.service.download(), { ok: false, error: "no_update_candidate" })
    assert.equal(f.service.getState().failureCode, "update_halted_by_publisher")
  } finally { await f.close() }
})

test("recovery cannot restore a ready installer after the publisher halts it", async () => {
  const f = await fixture()
  try {
    await f.service.check()
    await f.service.download()
    await f.service.settle()
    assert.equal(f.service.getState().status, "ready_to_install")
    f.failChecks(new CodevalancheDesktopUpdateFeedError("update_halted_by_publisher"))
    await f.service.check()
    await f.service.recover()
    assert.equal(f.service.getState().status, "failed")
    assert.equal(f.service.getState().failureCode, "update_halted_by_publisher")
  } finally { await f.close() }
})

test("a transient feed failure preserves a ready installer for recovery", async () => {
  const f = await fixture()
  try {
    await f.service.check()
    await f.service.download()
    await f.service.settle()
    f.failChecks(new Error("offline"))
    assert.deepEqual(await f.service.check(), { ok: false, error: "update_check_failed" })
    await f.service.recover()
    assert.equal(f.service.getState().status, "ready_to_install")
    const record = JSON.parse(await readFile(path.join(f.root, "1.0.2", "download.json"), "utf8"))
    assert.equal(record.phase, "ready_to_install")
  } finally { await f.close() }
})

test("a successful check can offer and download the release after the publisher lifts a halt", async () => {
  const f = await fixture()
  try {
    await f.service.check()
    f.failChecks(new CodevalancheDesktopUpdateFeedError("update_halted_by_publisher"))
    await f.service.check()
    f.resumeChecks()
    assert.deepEqual(await f.service.check(), { ok: true })
    assert.equal(f.service.getState().status, "available")
    assert.deepEqual(await f.service.download(), { ok: true })
    await f.service.settle()
    assert.equal(f.service.getState().status, "ready_to_install")
  } finally { await f.close() }
})
