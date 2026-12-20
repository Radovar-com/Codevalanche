import assert from "node:assert/strict"
import { mkdtemp, readFile, rm, mkdir } from "node:fs/promises"
import { tmpdir } from "node:os"
import path from "node:path"
import test from "node:test"
import { getEnvironment } from "../../lib/config/environment.ts"
import { createCodevalancheDesktopUpdateService } from "../../lib/desktop/updates/codevalancheDesktopUpdateService.ts"
import { CodevalancheDesktopUpdateFeedError } from "../../lib/desktop/updates/codevalancheDesktopUpdateFeedSource.ts"

const candidate = {
  version: "0.2.0", channel: "stable" as const, commit: "a".repeat(40),
  artifactUrl: "https://releases.example.test/setup.exe", fileName: "setup.exe",
  expectedTotalBytes: 10, sha512: `${"A".repeat(86)}==`, signerPins: null,
}

test("halt persists without an in-memory candidate before notifying observers and survives restart", async () => {
  const root = await mkdtemp(path.join(tmpdir(), "creator-halt-"))
  try {
    const marker = path.join(root, "update-publisher-halt.json")
    let halted = true
    const service = createCodevalancheDesktopUpdateService({
      stagingRoot: root, currentVersion: "0.1.39",
      checkForUpdate: async () => {
        if (halted) throw new CodevalancheDesktopUpdateFeedError("update_halted_by_publisher")
        return candidate
      },
      dependencies: {
        sweepRustStaging: async () => ({ kind: "swept", removedVersions: [], reclaimedBytes: 0, skippedEntries: [] }),
        inspectRustStaging: async () => ({ kind: "inspected", state: "absent", bytes: 0 }),
      },
    })
    const observations: Promise<string>[] = []
    service.subscribe(state => {
      if (state.failureCode === "update_halted_by_publisher") observations.push(readFile(marker, "utf8"))
    })
    assert.deepEqual(await service.check(), { ok: false, error: "update_halted_by_publisher" })
    assert.equal(JSON.parse((await Promise.all(observations))[0]).reason, "update_halted_by_publisher")
    assert.deepEqual(await service.download(), { ok: false, error: "no_update_candidate" })
    halted = false
    // Invalid feeds cannot silently lift the persistent native refusal.
    const invalid = createCodevalancheDesktopUpdateService({
      stagingRoot: root, currentVersion: "0.1.39", checkForUpdate: async () => ({ ...candidate, sha512: "bad" }),
    })
    assert.equal((await invalid.check()).ok, false)
    assert.equal(JSON.parse(await readFile(marker, "utf8")).reason, "update_halted_by_publisher")
    assert.deepEqual(await service.check(), { ok: true })
    await assert.rejects(readFile(marker), { code: "ENOENT" })
  } finally { await rm(root, { recursive: true, force: true }) }
})

test("an unwritable halt marker reports persistence failure and withdraws the candidate", async () => {
  const root = await mkdtemp(path.join(tmpdir(), "creator-halt-"))
  try {
    await mkdir(path.join(root, "update-publisher-halt.json"))
    let halted = false
    const service = createCodevalancheDesktopUpdateService({
      stagingRoot: root, currentVersion: "0.1.39",
      checkForUpdate: async () => {
        if (halted) throw new CodevalancheDesktopUpdateFeedError("update_halted_by_publisher")
        return candidate
      },
      dependencies: {
        sweepRustStaging: async () => ({ kind: "swept", removedVersions: [], reclaimedBytes: 0, skippedEntries: [] }),
        inspectRustStaging: async () => ({ kind: "inspected", state: "absent", bytes: 0 }),
      },
    })
    // The refusal is observed even if no candidate could be offered yet.
    halted = true
    assert.deepEqual(await service.check(), { ok: false, error: "update_halt_persistence_failed" })
    assert.deepEqual(await service.download(), { ok: false, error: "no_update_candidate" })
  } finally { await rm(root, { recursive: true, force: true }) }
})

test("a new offer cannot lift halt until every withdrawn staging directory was swept", async () => {
  const root = await mkdtemp(path.join(tmpdir(), "creator-halt-"))
  try {
    const marker = path.join(root, "update-publisher-halt.json")
    let halted = true
    const service = createCodevalancheDesktopUpdateService({
      stagingRoot: root, currentVersion: "0.1.39",
      checkForUpdate: async () => {
        if (halted) throw new CodevalancheDesktopUpdateFeedError("update_halted_by_publisher")
        return { ...candidate, version: "0.3.0" }
      },
      dependencies: {
        sweepRustStaging: async () => ({ kind: "swept", removedVersions: [], reclaimedBytes: 0, skippedEntries: [{ name: "0.2.0", reason: "remove_failed" }] }),
        inspectRustStaging: async () => ({ kind: "inspected", state: "absent", bytes: 0 }),
      },
    })
    await service.check()
    halted = false
    assert.deepEqual(await service.check(), { ok: false, error: "update_halt_persistence_failed" })
    assert.equal(JSON.parse(await readFile(marker, "utf8")).reason, "update_halted_by_publisher")
    assert.deepEqual(await service.download(), { ok: false, error: "no_update_candidate" })
  } finally { await rm(root, { recursive: true, force: true }) }
})

test("halt publication cannot follow a pre-existing temporary symlink", { skip: process.platform === "win32" }, async () => {
  const { symlink, writeFile } = await import("node:fs/promises")
  const root = await mkdtemp(path.join(tmpdir(), "creator-halt-"))
  try {
    const unrelated = path.join(root, "unrelated.txt")
    await writeFile(unrelated, "keep me")
    await symlink(unrelated, path.join(root, "update-publisher-halt.json.tmp"))
    const service = createCodevalancheDesktopUpdateService({
      stagingRoot: root, currentVersion: "0.1.39",
      checkForUpdate: async () => { throw new CodevalancheDesktopUpdateFeedError("update_halted_by_publisher") },
    })
    assert.deepEqual(await service.check(), { ok: false, error: "update_halted_by_publisher" })
    assert.equal(await readFile(unrelated, "utf8"), "keep me")
  } finally { await rm(root, { recursive: true, force: true }) }
})

test("the real Rust sweep removes withdrawn metadata before a new offer lifts halt", async t => {
  const { existsSync } = await import("node:fs")
  const { fileURLToPath } = await import("node:url")
  const { writeFile } = await import("node:fs/promises")
  const repoRoot = fileURLToPath(new URL("../../", import.meta.url))
  const target = path.resolve(repoRoot, getEnvironment().CARGO_TARGET_DIR || "desktop/native/rust/target")
  const executablePath = path.join(target, "debug", process.platform === "win32" ? "codevalanche-downloader.exe" : "codevalanche-downloader")
  if (!existsSync(executablePath)) { t.skip("NERULAT: build the Rust downloader first"); return }
  const root = await mkdtemp(path.join(tmpdir(), "creator-halt-"))
  try {
    const withdrawnMetadata = path.join(root, "0.2.0", "download.json")
    await mkdir(path.dirname(withdrawnMetadata))
    await writeFile(withdrawnMetadata, JSON.stringify({ phase: "ready_to_install" }))
    let halted = true
    const service = createCodevalancheDesktopUpdateService({
      stagingRoot: root, currentVersion: "0.1.39",
      checkForUpdate: async () => {
        if (halted) throw new CodevalancheDesktopUpdateFeedError("update_halted_by_publisher")
        return { ...candidate, version: "0.3.0" }
      },
      dependencies: {
        rust: { executablePath },
        inspectRustStaging: async () => ({ kind: "inspected", state: "absent", bytes: 0 }),
      },
    })
    assert.equal((await service.check()).error, "update_halted_by_publisher")
    assert.equal(JSON.parse(await readFile(withdrawnMetadata, "utf8")).phase, "ready_to_install")
    halted = false
    assert.deepEqual(await service.check(), { ok: true })
    await assert.rejects(readFile(withdrawnMetadata), { code: "ENOENT" })
    await assert.rejects(readFile(path.join(root, "update-publisher-halt.json")), { code: "ENOENT" })
    assert.equal(service.getState().latestVersion, "0.3.0")
  } finally { await rm(root, { recursive: true, force: true }) }
})
