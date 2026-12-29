import "../_helpers/codevalancheTestSandboxIsolate.mts"
import assert from "node:assert/strict"
import { mkdir, mkdtemp, readdir, readFile, rm, symlink, writeFile } from "node:fs/promises"
import { tmpdir } from "node:os"
import path from "node:path"
import test from "node:test"

import { sweepCodevalancheRustUpdateStaging } from "../../lib/desktop/codevalancheDesktopRustDownloaderClient.ts"
import { ensureRustBinaryBuilt } from "../helpers/rustBuildOrFail.mts"

/**
 * DEFECT 3 (2026-09-10): superseded installers were never evicted. The update
 * service that decides what to keep is Rust now and removes its own staging
 * (desktop/domains/updates/tests/legacy_parity.rs). This suite pins the
 * downloader's `sweep_update_staging`, on the REAL release binary: it never
 * leaves the staging root and never follows a link.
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
const SIZE = 64 * 1024
const FILE_NAME = "Codevalanche Setup.exe"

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
