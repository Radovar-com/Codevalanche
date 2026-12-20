import assert from "node:assert/strict"
import { access, mkdir, mkdtemp, readFile, rm, rmdir, writeFile } from "node:fs/promises"
import { tmpdir } from "node:os"
import path from "node:path"
import test from "node:test"

import {
  createCodevalancheDesktopUpdateService,
  promoteCodevalancheDesktopReadyInstaller,
  resolveCodevalancheDesktopUpdateStagingPaths,
  type CodevalancheDesktopUpdateCandidate,
  type CodevalancheDesktopUpdateServiceDependencies,
} from "../../lib/desktop/updates/codevalancheDesktopUpdateService.ts"
import type { CodevalancheRustDownloaderOutcome } from "../../lib/desktop/codevalancheDesktopRustDownloaderClient.ts"
import {
  buildCodevalancheDesktopUpdateTransferView,
  EMPTY_CODEVALANCHE_DESKTOP_UPDATE_STATE,
  isCodevalancheDesktopUpdateReadyToInstall,
  normalizeCodevalancheDesktopUpdateState,
} from "../../lib/desktop/codevalancheDesktopUpdateUiContract.ts"

const VERSION = "0.1.99"
const SIZE = 128 * 1024
const SHA512 = `${"A".repeat(86)}==`
const COMMIT = "0123456789abcdef0123456789abcdef01234567"

function candidate(overrides: Partial<CodevalancheDesktopUpdateCandidate> = {}): CodevalancheDesktopUpdateCandidate {
  return {
    version: VERSION,
    channel: "stable",
    commit: COMMIT,
    artifactUrl: "https://releases.example.test/Codevalanche-Setup.exe",
    fileName: "Codevalanche Setup.exe",
    expectedTotalBytes: SIZE,
    sha512: SHA512,
    fromVersion: "0.1.98",
    rolloutStage: "canary",
    signerPins: { subjectSha256: "a".repeat(64), thumbprintSha256: "b".repeat(64) },
    ...overrides,
  }
}

async function fixture(input: {
  inspect?: CodevalancheRustDownloaderOutcome | ((destinationPath: string) => CodevalancheRustDownloaderOutcome)
  transfer?: CodevalancheRustDownloaderOutcome
  clear?: CodevalancheRustDownloaderOutcome
  candidate?: Partial<CodevalancheDesktopUpdateCandidate>
  checkForUpdate?: () => Promise<CodevalancheDesktopUpdateCandidate | null>
  persistReadyMetadata?: CodevalancheDesktopUpdateServiceDependencies["persistReadyMetadata"]
  promoteReadyInstaller?: CodevalancheDesktopUpdateServiceDependencies["promoteReadyInstaller"]
} = {}) {
  const root = await mkdtemp(path.join(tmpdir(), "codevalanche-r3-update-"))
  const calls = { inspect: 0, transfer: 0, clear: 0, clearedPaths: [] as string[] }
  let resolveTransfer: ((value: CodevalancheRustDownloaderOutcome) => void) | null = null
  const dependencies: CodevalancheDesktopUpdateServiceDependencies = {
    inspectRustStaging: async (request) => {
      calls.inspect += 1
      return typeof input.inspect === "function"
        ? input.inspect(request.destinationPath)
        : input.inspect ?? { kind: "inspected", state: "absent", bytes: 0 }
    },
    clearRustStaging: async (request) => {
      calls.clear += 1
      calls.clearedPaths.push(request.destinationPath)
      if (!input.clear) await rm(request.destinationPath, { force: true }).catch(() => undefined)
      return input.clear ?? { kind: "cleared", staging: "removed" }
    },
    runRustDownload: async (request, options) => {
      calls.transfer += 1
      options.onProgress?.(32 * 1024, SIZE)
      const outcome = input.transfer ?? await new Promise<CodevalancheRustDownloaderOutcome>((resolve) => {
        resolveTransfer = resolve
        options.signal?.addEventListener("abort", () => resolve({ kind: "crashed", exitCode: null, detail: "aborted" }), { once: true })
      })
      if (outcome.kind === "published") {
        await mkdir(path.dirname(request.destinationPath), { recursive: true })
        await writeFile(request.destinationPath, Buffer.alloc(SIZE, 0x5a))
      }
      return outcome as never
    },
    withRelay: async (_remote, run, relayDeps) => {
      relayDeps?.onUpstreamResponse?.({ status: 200, etag: '"release-v1"', lastModified: "Sat, 29 Aug 2026 00:00:00 GMT" })
      return await run("http://127.0.0.1:1/artifact")
    },
    persistReadyMetadata: input.persistReadyMetadata,
    promoteReadyInstaller: input.promoteReadyInstaller,
    now: () => new Date("2026-08-29T20:00:00.000Z"),
  }
  const service = createCodevalancheDesktopUpdateService({
    stagingRoot: root,
    currentVersion: "0.1.98",
    checkForUpdate: input.checkForUpdate ?? (async () => candidate(input.candidate)),
    dependencies,
  })
  return {
    root, service, calls,
    complete(outcome: CodevalancheRustDownloaderOutcome) { resolveTransfer?.(outcome) },
    close: () => rm(root, { recursive: true, force: true }),
  }
}

test("Rust inspect is the sole recovery authority for absent and resumable staging", async () => {
  const partial = await fixture({ inspect: { kind: "inspected", state: "partial", bytes: 4096 } })
  try {
    assert.deepEqual(await partial.service.check(), { ok: true })
    assert.equal(partial.calls.inspect, 1)
    assert.equal(partial.service.getState().status, "paused")
    assert.equal(partial.service.getState().bytesDownloaded, 4096)
    assert.equal(partial.service.getState().resumed, true)
  } finally { await partial.close() }
})

test("checking during a transfer cannot replace the candidate that cancel must clear", async () => {
  let checks = 0
  const f = await fixture({ checkForUpdate: async () => candidate({ version: ++checks === 1 ? VERSION : "0.2.100" }) })
  try {
    await f.service.check()
    await f.service.download()
    const before = f.service.getState()
    assert.deepEqual(await f.service.check(), { ok: false, error: "update_download_already_running" })
    assert.equal(checks, 1)
    assert.deepEqual(f.service.getState(), before)
    await f.service.cancel()
    assert.equal(f.calls.clearedPaths.length, 2)
    assert.ok(f.calls.clearedPaths.every(file => path.dirname(file) === resolveCodevalancheDesktopUpdateStagingPaths(f.root, VERSION).versionDir))
  } finally { await f.service.cancel(); await f.close() }
})

test("concurrent update checks do not reorder the selected release", async () => {
  const releases: Array<(value: CodevalancheDesktopUpdateCandidate) => void> = []
  let checks = 0
  const f = await fixture({ checkForUpdate: () => { checks++; return new Promise(resolve => { releases.push(resolve) }) } })
  try {
    const first = f.service.check()
    const second = f.service.check()
    for (const release of releases) release(candidate())
    assert.equal(checks, 1)
    assert.deepEqual(await second, { ok: false, error: "update_operation_in_progress" })
    assert.deepEqual(await first, { ok: true })
    assert.equal(f.service.getState().latestVersion, VERSION)
  } finally { for (const release of releases) release(candidate()); await f.close() }
})

test("cancel cannot clear verified files while promotion is finalizing", async () => {
  let release!: () => void
  let entered!: () => void
  const started = new Promise<void>(resolve => { entered = resolve })
  const f = await fixture({
    transfer: { kind: "published", path: "installer.part", sha256: "c".repeat(64), bytes: SIZE, resumed: false },
    promoteReadyInstaller: async input => {
      entered()
      await new Promise<void>(resolve => { release = resolve })
      await promoteCodevalancheDesktopReadyInstaller(input)
    },
  })
  try {
    await f.service.check()
    await f.service.download()
    await started
    assert.deepEqual(await f.service.cancel(), { ok: false, error: "update_download_already_running" })
    assert.equal(f.calls.clear, 0)
    release()
    await f.service.settle()
    assert.equal(f.service.getState().status, "ready_to_install")
  } finally { release?.(); await f.service.settle(); await f.close() }
})

test("clear reports a metadata removal failure and recovers only after the obstruction is removed", async () => {
  const f = await fixture()
  try {
    await f.service.check()
    const paths = resolveCodevalancheDesktopUpdateStagingPaths(f.root, VERSION)
    await mkdir(paths.metadataPath, { recursive: true })
    assert.deepEqual(await f.service.clear(), { ok: false, error: "update_clear_failed" })
    assert.equal(f.service.getState().status, "recovery-required")
    assert.match(buildCodevalancheDesktopUpdateTransferView(f.service.getState()).errorDetail, /could not be cleared/)
    await rmdir(paths.metadataPath)
    assert.deepEqual(await f.service.clear(), { ok: true })
    assert.equal(f.service.getState().status, "available")
  } finally { await f.close() }
})

test("a Rust-published SHA-512 transfer writes only product metadata and preserves release identity", async () => {
  const f = await fixture({ transfer: { kind: "published", path: "installer.part", sha256: "c".repeat(64), bytes: SIZE, resumed: true } })
  try {
    await f.service.check()
    assert.deepEqual(await f.service.download(), { ok: true })
    await f.service.settle()
    assert.equal(f.calls.transfer, 1)
    assert.equal(f.service.getState().status, "ready_to_install")
    const paths = resolveCodevalancheDesktopUpdateStagingPaths(f.root, VERSION)
    const record = JSON.parse(await readFile(paths.metadataPath, "utf8")) as Record<string, unknown>
    assert.equal(record.phase, "ready_to_install")
    assert.equal(record.sha512, SHA512)
    assert.equal(record.channel, "stable")
    assert.equal(record.commit, COMMIT)
    assert.equal(record.fromVersion, "0.1.98")
    assert.equal(record.rolloutStage, "canary")
    assert.deepEqual(record.signerPins, { subjectSha256: "a".repeat(64), thumbprintSha256: "b".repeat(64) })
    assert.equal(record.etag, '"release-v1"')
    const finalPath = path.join(paths.versionDir, candidate().fileName)
    assert.equal((await readFile(finalPath)).length, SIZE)
    await assert.rejects(access(paths.partialPath))
  } finally { await f.close() }
})

test("pause aborts Rust and retains its partial while cancel invokes Rust clear", async () => {
  const paused = await fixture()
  try {
    await paused.service.check(); await paused.service.download()
    assert.equal(paused.service.pause().ok, true)
    await paused.service.settle()
    assert.equal(paused.service.getState().status, "paused")
    assert.equal(paused.calls.clear, 0)
  } finally { await paused.close() }

  const canceled = await fixture()
  try {
    await canceled.service.check(); await canceled.service.download()
    assert.deepEqual(await canceled.service.cancel(), { ok: true })
    assert.equal(canceled.calls.clear, 2)
    assert.equal(canceled.service.getState().status, "available")
    assert.equal(canceled.service.getState().bytesDownloaded, 0)
  } finally { await canceled.close() }
})

test("Rust SHA-512 mismatch becomes non-retryable recovery without a TypeScript hash arm", async () => {
  const f = await fixture({ transfer: { kind: "refused", code: "digest_mismatch", detail: "sha512 mismatch", staging: "quarantined" } })
  try {
    await f.service.check(); await f.service.download(); await f.service.settle()
    assert.equal(f.service.getState().status, "recovery-required")
    assert.equal(f.service.getState().failureCode, "update_checksum_mismatch")
    assert.deepEqual(await f.service.download(), { ok: false, error: "update_staging_requires_clear" })
  } finally { await f.close() }
})

test("a staged candidate refuses an unknown channel or non-Git commit before downloading", async () => {
  for (const [patch, failureCode] of [
    [{ channel: "nightly" }, "update_channel_invalid"],
    [{ commit: "not-a-git-commit" }, "update_commit_invalid"],
    [{ signerPins: undefined }, "update_signer_pins_invalid"],
    [{ signerPins: { subjectSha256: "A".repeat(64), thumbprintSha256: "b".repeat(64) } }, "update_signer_pins_invalid"],
  ] as const) {
    const f = await fixture({ candidate: patch })
    try {
      assert.deepEqual(await f.service.check(), { ok: false, error: failureCode })
      assert.equal(f.service.getState().status, "recovery-required")
      assert.equal(f.service.getState().failureCode, failureCode)
      assert.equal(f.calls.transfer, 0)
    } finally { await f.close() }
  }
})

test("disk-full and read-only metadata failures leave verified bytes recoverable with a typed state", async () => {
  for (const code of ["ENOSPC", "EACCES"] as const) {
    const f = await fixture({
      transfer: { kind: "published", path: "installer.part", sha256: "c".repeat(64), bytes: SIZE, resumed: false },
      persistReadyMetadata: async () => { throw Object.assign(new Error(code), { code }) },
    })
    try {
      await f.service.check()
      assert.deepEqual(await f.service.download(), { ok: true })
      await f.service.settle()
      assert.equal(f.service.getState().status, "recovery-required", code)
      assert.equal(f.service.getState().failureCode, "update_metadata_persist_failed", code)
      assert.deepEqual(
        await f.service.download(),
        { ok: false, error: "update_staging_requires_clear" },
        code,
      )
    } finally { await f.close() }
  }
})

test("a real metadata rename failure removes the uncommitted temporary record", async () => {
  const f = await fixture({
    transfer: { kind: "published", path: "installer.part", sha256: "c".repeat(64), bytes: SIZE, resumed: false },
  })
  try {
    await f.service.check()
    const paths = resolveCodevalancheDesktopUpdateStagingPaths(f.root, VERSION)
    await mkdir(paths.metadataPath, { recursive: true })
    await f.service.download()
    await f.service.settle()
    assert.equal(f.service.getState().status, "recovery-required")
    assert.equal(f.service.getState().failureCode, "update_metadata_persist_failed")
    await assert.rejects(access(`${paths.metadataPath}.tmp`))
  } finally { await f.close() }
})

test("a fresh process rebuilds metadata after interruption immediately after Rust publication", async () => {
  const interrupted = await fixture({
    transfer: { kind: "published", path: "installer.part", sha256: "c".repeat(64), bytes: SIZE, resumed: false },
    persistReadyMetadata: async () => { throw new Error("simulated_process_termination") },
  })
  try {
    await interrupted.service.check()
    await interrupted.service.download()
    await interrupted.service.settle()
    const interruptedPaths = resolveCodevalancheDesktopUpdateStagingPaths(interrupted.root, VERSION)
    const finalPath = path.join(interruptedPaths.versionDir, candidate().fileName)
    assert.equal((await readFile(finalPath)).length, SIZE)
    await assert.rejects(access(interruptedPaths.partialPath))

    const restarted = createCodevalancheDesktopUpdateService({
      stagingRoot: interrupted.root,
      currentVersion: "0.1.98",
      checkForUpdate: async () => candidate(),
      dependencies: {
        inspectRustStaging: async (request) => ({
          kind: "inspected",
          state: request.destinationPath === finalPath ? "published" : "absent",
          bytes: request.destinationPath === finalPath ? SIZE : 0,
        }),
        // The WHOLE Rust boundary is stubbed, not just the inspection.
        //
        // Leaving `clearRustStaging` out let the recovery path fall through to
        // the real `codevalanche-downloader` executable, which the test preamble
        // does not build. On a machine without it the case failed with
        // `update_installer_promotion_failed` — which reads as a product defect
        // in installer promotion and is really "a binary this case never meant
        // to use was missing". The subject here is the metadata rebuild, not the
        // downloader; the downloader has its own suites.
        // The RESTARTED service is a second service and needs the same Rust
        // stubs as the first. Without this it fell through to the real
        // `clearCodevalancheRustSha512Staging`, which cannot run in a unit
        // test, so the duplicate-partial reconciliation reported
        // update_installer_promotion_failed and this case asserted a status it
        // never reached. Pre-existing on `integration/unify-20260902`.
        clearRustStaging: async () => ({ kind: "cleared", staging: "removed" }),
        now: () => new Date("2026-08-29T20:01:00.000Z"),
      },
    })
    assert.deepEqual(await restarted.check(), { ok: true })
    assert.equal(restarted.getState().status, "ready_to_install")
    const paths = resolveCodevalancheDesktopUpdateStagingPaths(interrupted.root, VERSION)
    const record = JSON.parse(await readFile(paths.metadataPath, "utf8")) as Record<string, unknown>
    assert.equal(record.phase, "ready_to_install")
    assert.equal(record.channel, "stable")
    assert.equal(record.commit, COMMIT)
  } finally { await interrupted.close() }
})

test("a duplicate completed transfer keeps the verified final installer and clears installer.part", async () => {
  let finalPath = ""
  const f = await fixture({
    transfer: { kind: "published", path: "installer.part", sha256: "c".repeat(64), bytes: SIZE, resumed: true },
    inspect: (destinationPath) => ({
      kind: "inspected",
      state: destinationPath === finalPath ? "published" : "absent",
      bytes: destinationPath === finalPath ? SIZE : 0,
    }),
  })
  try {
    await f.service.check()
    const paths = resolveCodevalancheDesktopUpdateStagingPaths(f.root, VERSION)
    finalPath = path.join(paths.versionDir, candidate().fileName)
    await mkdir(paths.versionDir, { recursive: true })
    await writeFile(finalPath, Buffer.alloc(SIZE, 0x5a))

    assert.deepEqual(await f.service.download(), { ok: true })
    await f.service.settle()

    assert.equal(f.service.getState().status, "ready_to_install")
    assert.equal((await readFile(finalPath)).length, SIZE)
    await assert.rejects(access(paths.partialPath))
    assert.equal(f.calls.clear, 1)
  } finally { await f.close() }
})

test("a crash before canonical promotion leaves installer.part recoverable and no ready metadata", async () => {
  const interrupted = await fixture({
    transfer: { kind: "published", path: "installer.part", sha256: "c".repeat(64), bytes: SIZE, resumed: false },
    promoteReadyInstaller: async () => { throw new Error("simulated_promotion_crash") },
  })
  try {
    await interrupted.service.check()
    await interrupted.service.download()
    await interrupted.service.settle()
    const paths = resolveCodevalancheDesktopUpdateStagingPaths(interrupted.root, VERSION)
    const finalPath = path.join(paths.versionDir, candidate().fileName)
    assert.equal(interrupted.service.getState().status, "recovery-required")
    assert.equal((await readFile(paths.partialPath)).length, SIZE)
    await assert.rejects(access(finalPath))
    await assert.rejects(access(paths.metadataPath))

    const restarted = createCodevalancheDesktopUpdateService({
      stagingRoot: interrupted.root,
      currentVersion: "0.1.98",
      checkForUpdate: async () => candidate(),
      dependencies: {
        inspectRustStaging: async (request) => ({
          kind: "inspected",
          state: request.destinationPath === paths.partialPath ? "published" : "absent",
          bytes: request.destinationPath === paths.partialPath ? SIZE : 0,
        }),
        now: () => new Date("2026-08-29T20:02:00.000Z"),
      },
    })
    assert.deepEqual(await restarted.check(), { ok: true })
    assert.equal(restarted.getState().status, "ready_to_install")
    assert.equal((await readFile(finalPath)).length, SIZE)
    await assert.rejects(access(paths.partialPath))
    assert.equal(JSON.parse(await readFile(paths.metadataPath, "utf8")).phase, "ready_to_install")
  } finally { await interrupted.close() }
})

/**
 * W3-F1. The staging audit record and the HTTP state machine described the SAME
 * finished staging with two different words: the record said
 * `phase: "ready_to_install"` and the wire said `status: "downloaded"`. A
 * client polling for the state the record, the product vocabulary and the
 * acceptance case all name never saw it — the wave-3 acceptance poll spent its
 * whole 604 s budget on a staging that had been ready since 18.4 s.
 *
 * The two are asserted against EACH OTHER rather than against a literal, so a
 * future rename of either side has to rename both.
 */
test("the terminal wire status is the same word the staging audit record writes", async () => {
  const f = await fixture({ transfer: { kind: "published", path: "installer.part", sha256: "c".repeat(64), bytes: SIZE, resumed: false } })
  try {
    await f.service.check()
    await f.service.download()
    await f.service.settle()
    const paths = resolveCodevalancheDesktopUpdateStagingPaths(f.root, VERSION)
    const record = JSON.parse(await readFile(paths.metadataPath, "utf8")) as Record<string, unknown>
    assert.equal(record.phase, "ready_to_install")
    assert.equal(f.service.getState().status, record.phase)
    assert.equal(
      isCodevalancheDesktopUpdateReadyToInstall(f.service.getState().status),
      true,
      "the published terminal status must read as ready to install",
    )
  } finally { await f.close() }
})

/**
 * The legacy spelling is still ACCEPTED — an older shell, or a state persisted
 * by one, must not read as "not ready" — while this build never emits it.
 */
test("the legacy downloaded spelling still reads as ready to install", () => {
  assert.equal(isCodevalancheDesktopUpdateReadyToInstall("downloaded"), true)
  assert.equal(isCodevalancheDesktopUpdateReadyToInstall("ready_to_install"), true)
  assert.equal(isCodevalancheDesktopUpdateReadyToInstall("downloading"), false)
  assert.equal(isCodevalancheDesktopUpdateReadyToInstall(null), false)
  // Both spellings normalize (never degrade to "idle") and both present the
  // same ready-to-install view, so a mixed-version pair cannot disagree.
  assert.equal(normalizeCodevalancheDesktopUpdateState({ status: "ready_to_install" }).status, "ready_to_install")
  assert.equal(normalizeCodevalancheDesktopUpdateState({ status: "downloaded" }).status, "downloaded")
  const view = (status: string) => buildCodevalancheDesktopUpdateTransferView({
    ...EMPTY_CODEVALANCHE_DESKTOP_UPDATE_STATE,
    status: status as "downloaded",
    latestVersion: VERSION,
  })
  assert.deepEqual(view("ready_to_install"), view("downloaded"))
  assert.equal(view("ready_to_install").primaryAction, "install-restart")
})
