import "../_helpers/codevalancheTestSandboxIsolate.mts"
import assert from "node:assert/strict"
import { mkdir, mkdtemp, readdir, readFile, rm, stat, symlink, writeFile } from "node:fs/promises"
import { tmpdir } from "node:os"
import path from "node:path"
import test from "node:test"

import {
  createCodevalancheDesktopUpdateService,
  type CodevalancheDesktopUpdateCandidate,
  type CodevalancheDesktopUpdateServiceDependencies,
} from "../../lib/desktop/updates/codevalancheDesktopUpdateService.ts"
import {
  sweepCodevalancheRustUpdateStaging,
  type CodevalancheRustDownloaderOutcome,
} from "../../lib/desktop/codevalancheDesktopRustDownloaderClient.ts"
import { ensureRustBinaryBuilt } from "../helpers/rustBuildOrFail.mts"

/**
 * DEFECT 3 (2026-09-10). The service stages each candidate under
 * `<userData>/updates/<version>/` and NOTHING ever evicted one. The owner's
 * profile held 2.27 GB of dead installers for 15 superseded versions, one of
 * them stored twice.
 *
 * Staging is a queue of one: the only version worth keeping bytes for is the
 * candidate currently being offered. Everything else is either already
 * installed or already superseded.
 *
 * WHERE THE DELETE LIVES. R3 removed the recursive staging sweep from
 * `codevalancheDesktopUpdateService.ts` and gave staging deletion to Rust;
 * `tests/updates/codevalanche-desktop-update-staging-sweep.test.mts` pins that boundary.
 * So the enumeration and the recursive removal are a RUST authority op
 * (`sweep_update_staging` in `codevalanche-downloader`), and TypeScript only
 * asks for it. This suite drives the REAL release binary — no stub stands in
 * for the deleting authority anywhere in this file.
 */

const rustWorkspaceDir = path.join(process.cwd(), "desktop", "native", "rust")
const downloaderExe =
  process.env.CODEVALANCHE_RUST_DOWNLOADER_EXE ??
  path.join(
    rustWorkspaceDir,
    "target",
    "release",
    `codevalanche-downloader${process.platform === "win32" ? ".exe" : ""}`,
  )
if (!process.env.CODEVALANCHE_RUST_DOWNLOADER_EXE) {
  ensureRustBinaryBuilt({
    label: "the update staging eviction suite",
    workspaceDir: rustWorkspaceDir,
    binaryPath: downloaderExe,
    cargoArgs: ["--offline", "-p", "codevalanche-downloader"],
  })
}

const NEWEST = "0.1.99"
const SUPERSEDED = ["0.1.96", "0.1.97", "0.1.98"] as const
const SIZE = 64 * 1024
const SHA512 = `${"A".repeat(86)}==`
const COMMIT = "0123456789abcdef0123456789abcdef01234567"
const FILE_NAME = "Codevalanche Setup.exe"

function candidate(overrides: Partial<CodevalancheDesktopUpdateCandidate> = {}): CodevalancheDesktopUpdateCandidate {
  return {
    version: NEWEST,
    channel: "stable",
    commit: COMMIT,
    artifactUrl: "https://releases.example.test/Codevalanche-Setup.exe",
    fileName: FILE_NAME,
    expectedTotalBytes: SIZE,
    sha512: SHA512,
    fromVersion: "0.1.95",
    rolloutStage: "general",
    signerPins: { subjectSha256: "a".repeat(64), thumbprintSha256: "b".repeat(64) },
    ...overrides,
  }
}

async function stageDeadVersion(stagingRoot: string, version: string): Promise<void> {
  const directory = path.join(stagingRoot, version)
  await mkdir(directory, { recursive: true })
  await writeFile(path.join(directory, FILE_NAME), Buffer.alloc(SIZE, 0x41))
  await writeFile(path.join(directory, "download.json"), '{"phase":"ready_to_install"}\n', "utf8")
}

async function directoriesUnder(root: string): Promise<string[]> {
  const entries = await readdir(root, { withFileTypes: true })
  return entries.filter((entry) => entry.isDirectory()).map((entry) => entry.name).sort()
}

async function withStagingRoot<T>(callback: (root: string) => Promise<T>): Promise<T> {
  const root = await mkdtemp(path.join(tmpdir(), "codevalanche-update-eviction-"))
  try {
    return await callback(root)
  } finally {
    await rm(root, { recursive: true, force: true })
  }
}

/**
 * Transfer, inspect and artifact-clear are stubbed because this suite is not
 * about them and they would need an origin. The SWEEP is deliberately NOT
 * stubbed: `deps.rust.executablePath` points the client at the real binary, so
 * every directory removed below was removed by the Rust authority.
 */
function stubDependencies(): CodevalancheDesktopUpdateServiceDependencies {
  return {
    inspectRustStaging: async () => ({ kind: "inspected", state: "absent", bytes: 0 }),
    clearRustStaging: async (request) => {
      await rm(request.destinationPath, { force: true }).catch(() => undefined)
      return { kind: "cleared", staging: "removed" }
    },
    runRustDownload: async (request, options) => {
      options.onProgress?.(SIZE, SIZE)
      await mkdir(path.dirname(request.destinationPath), { recursive: true })
      await writeFile(request.destinationPath, Buffer.alloc(SIZE, 0x5a))
      return {
        kind: "published",
        path: request.destinationPath,
        sha256: "c".repeat(64),
        bytes: SIZE,
        resumed: false,
      } as CodevalancheRustDownloaderOutcome as never
    },
    withRelay: async (_remote, run) => await run("http://127.0.0.1:1/artifact"),
    now: () => new Date("2026-09-10T12:00:00.000Z"),
    rust: { executablePath: downloaderExe },
  }
}

test("staging keeps only the current candidate once the newest version is installed", async () => {
  await withStagingRoot(async (root) => {
    for (const version of SUPERSEDED) await stageDeadVersion(root, version)
    // The staging root is also where the update audit receipts live; they are
    // not version directories and must survive every sweep.
    await writeFile(path.join(root, "update-check-audit.jsonl"), "{}\n", "utf8")

    const service = createCodevalancheDesktopUpdateService({
      stagingRoot: root,
      currentVersion: "0.1.98",
      checkForUpdate: async () => candidate(),
      dependencies: stubDependencies(),
    })

    // The candidate supersedes all three staged versions, so noticing it is
    // already enough to reclaim them.
    assert.deepEqual(await service.check(), { ok: true })
    const sweep = service.readLastStagingSweep()
    assert.ok(sweep, "expected the service to report its last staging sweep")
    assert.deepEqual([...sweep.removedVersions].sort(), [...SUPERSEDED])
    assert.ok(sweep.reclaimedBytes >= SIZE * SUPERSEDED.length, `reclaimed ${sweep.reclaimedBytes}`)

    assert.deepEqual(await service.download(), { ok: true })
    await service.settle()
    assert.equal(service.getState().status, "ready_to_install")

    assert.deepEqual(await directoriesUnder(root), [NEWEST])
    assert.equal(await readFile(path.join(root, "update-check-audit.jsonl"), "utf8"), "{}\n")
    assert.equal((await stat(path.join(root, NEWEST, FILE_NAME))).size, SIZE)
  })
})

test("an up-to-date check evicts every staged installer, including the one just installed", async () => {
  await withStagingRoot(async (root) => {
    for (const version of [...SUPERSEDED, NEWEST]) await stageDeadVersion(root, version)

    const service = createCodevalancheDesktopUpdateService({
      stagingRoot: root,
      currentVersion: NEWEST,
      checkForUpdate: async () => null,
      dependencies: stubDependencies(),
    })

    assert.deepEqual(await service.check(), { ok: true })
    assert.equal(service.getState().status, "up-to-date")
    assert.deepEqual(await directoriesUnder(root), [])
  })
})

test("the Rust sweep refuses to leave the staging root and never follows a link out of it", async () => {
  await withStagingRoot(async (root) => {
    const stagingRoot = path.join(root, "updates")
    const outside = path.join(root, "outside")
    await mkdir(stagingRoot, { recursive: true })
    await mkdir(outside, { recursive: true })
    await writeFile(path.join(outside, "precious.bin"), "keep me", "utf8")
    await stageDeadVersion(stagingRoot, "0.1.97")
    await stageDeadVersion(stagingRoot, NEWEST)
    // A name that is not a valid version is never enumerated as one.
    await mkdir(path.join(stagingRoot, "not a version!"), { recursive: true })
    // A receipt file beside the directories: enumeration must not remove files.
    await writeFile(path.join(stagingRoot, "0.1.95.json"), "{}\n", "utf8")

    let linked = false
    try {
      await symlink(outside, path.join(stagingRoot, "0.1.90"), "junction")
      linked = true
    } catch {
      // Creating a junction can require privileges this runner does not have;
      // the rest of the case still holds without it.
    }

    const outcome = await sweepCodevalancheRustUpdateStaging(
      { stagingRoot, keepVersion: NEWEST },
      { executablePath: downloaderExe },
    )
    assert.equal(outcome.kind, "swept", JSON.stringify(outcome))
    if (outcome.kind !== "swept") return

    assert.deepEqual(outcome.removedVersions, ["0.1.97"])
    assert.deepEqual((await readdir(stagingRoot)).sort(), [
      ...(linked ? ["0.1.90"] : []),
      "0.1.95.json",
      NEWEST,
      "not a version!",
    ].sort())
    // A receipt file whose NAME passes the version shape is still a file, and a
    // file is never removed here: the audit trails are siblings of these
    // directories.
    assert.equal(await readFile(path.join(stagingRoot, "0.1.95.json"), "utf8"), "{}\n")

    const skipped = new Map(outcome.skippedEntries.map((entry) => [entry.name, entry.reason]))
    assert.equal(skipped.get("not a version!"), "not_a_version_name")
    assert.equal(skipped.get("0.1.95.json"), "not_a_directory")
    if (linked) {
      assert.equal(skipped.get("0.1.90"), "reparse_point", "a junction must be refused, never followed")
      // The junction's TARGET is what a followed delete would have emptied.
      assert.deepEqual((await readdir(outside)).sort(), ["precious.bin"])
      assert.equal(await readFile(path.join(outside, "precious.bin"), "utf8"), "keep me")
    }
  })
})

test("a malformed keepVersion is refused rather than sweeping the directory it was meant to protect", async () => {
  await withStagingRoot(async (root) => {
    await stageDeadVersion(root, NEWEST)
    const outcome = await sweepCodevalancheRustUpdateStaging(
      { stagingRoot: root, keepVersion: "../0.1.99" },
      { executablePath: downloaderExe },
    )
    assert.equal(outcome.kind, "fatal", JSON.stringify(outcome))
    assert.deepEqual(await directoriesUnder(root), [NEWEST])
  })
})
