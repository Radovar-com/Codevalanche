// Owner 20 Oct 2026: simple numbering from 1.0.0. One source of truth
// (package.json "version"), three plain numbers, mirrored wherever the app
// version is declared; each EXE gets its own number from
// `npm run desktop:version:next`; every comparison reads the numbers, so the
// installed commit-count build 0.2.10026 is offered 1.0.0.

import assert from "node:assert/strict"
import { spawnSync } from "node:child_process"
import { mkdirSync, mkdtempSync, readFileSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import path from "node:path"
import test from "node:test"
import { fileURLToPath } from "node:url"

import {
  CODEVALANCHE_DESKTOP_VERSION_MIRRORS,
  codevalancheDesktopTestBuildInstaller,
  compareCodevalancheDesktopReleaseNumbers,
  composeCodevalancheDesktopArtifactVersion,
  displayCodevalancheDesktopVersion,
  nextCodevalancheDesktopVersion,
  parseCodevalancheDesktopVersion,
  readCodevalancheDesktopVersion,
  readCodevalancheDesktopVersionMirrors,
  refuseCodevalancheDesktopVersionNotAdvanced,
} from "../../scripts/codevalanche-desktop-version.mjs"
import { bumpCodevalancheDesktopVersion } from "../../scripts/bump-codevalanche-desktop-version.mjs"
import {
  compareCodevalancheDesktopVersions,
  readCodevalancheDesktopDisplayVersion,
  readCodevalancheDesktopReleaseVersion,
} from "../../lib/desktop/updates/codevalancheDesktopUpdateStatus.ts"
import {
  compareCodevalancheDesktopReleaseVersions,
  parseCodevalancheDesktopReleaseHistory,
} from "../../lib/desktop/updates/codevalancheDesktopReleaseHistory.ts"
import { compareCodevalancheHarnessVersions } from "../../lib/desktop/codevalancheDesktopHarnessManifest.ts"
import * as releaseHistoryContract from "../../lib/desktop/codevalancheDesktopReleaseHistoryApiContract.ts"
import { extractCodevalancheDesktopReleaseNotesSection } from "../../scripts/write-codevalanche-desktop-release-notes.mjs"

const repoRoot = fileURLToPath(new URL("../..", import.meta.url))
const PLAIN = /^(0|[1-9]\d*)\.(0|[1-9]\d*)\.(0|[1-9]\d*)$/u

// A test build between two public releases adds its fourth number (owner 13 Nov 2026).
const DECLARED = /^(0|[1-9]\d*)\.(0|[1-9]\d*)\.(0|[1-9]\d*)(?:\+[1-9]\d*)?$/u

test("every declaration of the app version agrees with package.json, three plain numbers (a test build adds a fourth)", () => {
  const mirrors = readCodevalancheDesktopVersionMirrors(repoRoot)
  assert.deepEqual(mirrors.map((mirror) => mirror.file), [
    "package.json",
    "desktop/src-tauri/tauri.conf.json",
    "desktop/src-tauri/Cargo.toml",
    "desktop/src-tauri/Cargo.lock",
  ])
  const declared = JSON.parse(readFileSync(path.join(repoRoot, "package.json"), "utf8")).version
  assert.match(declared, DECLARED)
  for (const mirror of mirrors) assert.equal(mirror.version, declared, mirror.file)
  assert.equal(readCodevalancheDesktopVersion(repoRoot), declared)
  // tauri.conf.json's own parse agrees with the line the mirror reads.
  assert.equal(JSON.parse(readFileSync(path.join(repoRoot, "desktop/src-tauri/tauri.conf.json"), "utf8")).version, declared)
  // The launch EXE is 1.0.0 or later; never the commit-count 0.2.x again.
  assert.ok(compareCodevalancheDesktopReleaseNumbers(declared, "1.0.0") >= 0, declared)
})

test("the bump script prints the next valid version: patch, --minor and --set", () => {
  const current = readCodevalancheDesktopVersion(repoRoot)
  const [major, minor, patch] = parseCodevalancheDesktopVersion(current)!
  const run = (...args: string[]) => {
    const result = spawnSync(process.execPath, [path.join(repoRoot, "scripts", "bump-codevalanche-desktop-version.mjs"), "--dry-run", ...args], { cwd: repoRoot, encoding: "utf8", windowsHide: true })
    return { status: result.status, next: result.stdout.trim().split(/\r?\n/u).at(-1) ?? "", stderr: result.stderr }
  }
  const expected: Array<[string[], string]> = [
    [[], `${major}.${minor}.${patch + 1}`],
    [["--minor"], `${major}.${minor + 1}.0`],
    [["--set", `${major + 1}.0.0`], `${major + 1}.0.0`],
  ]
  for (const [args, next] of expected) {
    const result = run(...args)
    assert.equal(result.status, 0, result.stderr)
    assert.equal(result.next, next, args.join(" "))
    assert.match(result.next, PLAIN)
    assert.equal(compareCodevalancheDesktopVersions(current, result.next), 1, "the updater offers the next number")
  }
  for (const args of [["--set", "1.0"], ["--set", "1.0.0-rc.1"], ["--set", current], ["--bogus"]]) {
    assert.notEqual(run(...args).status, 0, args.join(" "))
  }
  // A dry run writes nothing.
  assert.equal(readCodevalancheDesktopVersion(repoRoot), current)
})

test("a bump rewrites every mirror at once and only its version line", () => {
  const root = mkdtempSync(path.join(tmpdir(), "codevalanche-version-bump-"))
  const originals = new Map<string, string>()
  for (const { file } of CODEVALANCHE_DESKTOP_VERSION_MIRRORS) {
    const text = readFileSync(path.join(repoRoot, file), "utf8")
    originals.set(file, text)
    mkdirSync(path.dirname(path.join(root, file)), { recursive: true })
    writeFileSync(path.join(root, file), text, "utf8")
  }
  const current = readCodevalancheDesktopVersion(root)
  const result = bumpCodevalancheDesktopVersion(root, [])
  assert.equal(result.current, current)
  assert.equal(readCodevalancheDesktopVersion(root), result.next)
  for (const { file } of CODEVALANCHE_DESKTOP_VERSION_MIRRORS) {
    const before = originals.get(file)!.split("\n")
    const after = readFileSync(path.join(root, file), "utf8").split("\n")
    assert.equal(after.length, before.length, file)
    const changed = before.flatMap((line, index) => (line === after[index] ? [] : [index]))
    assert.equal(changed.length, 1, `${file}: exactly the version line changes`)
    assert.ok(after[changed[0]!]!.includes(result.next), file)
  }
  // A mirror that disagrees is named, and the bump refuses to guess.
  const lock = path.join(root, "desktop/src-tauri/Cargo.lock")
  // Target the shell's own entry: another crate in the lock may carry the same version number.
  const lockText = readFileSync(lock, "utf8")
  const shellEntry = `name = "codevalanche-desktop-shell"\nversion = "${result.next}"`
  assert.ok(lockText.includes(shellEntry), "the shell's Cargo.lock entry carries the bumped version")
  writeFileSync(lock, lockText.replace(shellEntry, 'name = "codevalanche-desktop-shell"\nversion = "0.2.0"'), "utf8")
  assert.throws(() => readCodevalancheDesktopVersion(root), /Cargo\.lock=0\.2\.0/u)
  assert.throws(() => bumpCodevalancheDesktopVersion(root, []), /disagree/u)
})

test("the next version: patch + 1, minor resets the patch, set must be plain and greater", () => {
  assert.equal(nextCodevalancheDesktopVersion("1.0.0"), "1.0.1")
  assert.equal(nextCodevalancheDesktopVersion("1.0.9"), "1.0.10")
  assert.equal(nextCodevalancheDesktopVersion("1.0.4", { kind: "minor" }), "1.1.0")
  assert.equal(nextCodevalancheDesktopVersion("1.0.4", { kind: "set", version: "v2.0.0" }), "2.0.0")
  assert.throws(() => nextCodevalancheDesktopVersion("1.0.4", { kind: "set", version: "1.0.4" }), /not greater/u)
  assert.throws(() => nextCodevalancheDesktopVersion("1.0.4", { kind: "set", version: "1.0.3" }), /not greater/u)
  assert.throws(() => nextCodevalancheDesktopVersion("1.0.4", { kind: "set", version: "1.0.5-dev" }), /three plain numbers/u)
  // Windows keeps each version part in 16 bits (VIProductVersion).
  assert.throws(() => nextCodevalancheDesktopVersion("1.0.65535"), /three plain numbers/u)
  assert.equal(parseCodevalancheDesktopVersion("0.2.10026")?.join("."), "0.2.10026")
  assert.equal(parseCodevalancheDesktopVersion("01.0.0"), null)
})

test("a build refuses a number not above its own last successful build receipt", () => {
  const commit = "a".repeat(40)
  const other = "b".repeat(40)
  const refuse = (previousReceipt: unknown, version: string, rehearsal = false) =>
    refuseCodevalancheDesktopVersionNotAdvanced({ previousReceipt, version, commit, rehearsal })
  assert.equal(refuse(null, "1.0.0"), null, "no receipt: first build")
  assert.equal(refuse({ version: "0.2.10026", commit: other }, "1.0.0"), null, "1.0.0 is above the installed commit-count build")
  assert.equal(refuse({ version: "1.0.0", commit: other }, "1.0.1"), null)
  assert.equal(refuse({ version: "1.0.0", commit }, "1.0.0"), null, "the same commit rebuilt is a re-run")
  assert.match(refuse({ version: "1.0.0", commit: other }, "1.0.0") ?? "", /version_not_advanced[\s\S]*desktop:version:next/u)
  assert.match(refuse({ version: "1.0.1", commit }, "1.0.0") ?? "", /version_not_advanced/u)
  assert.match(refuse({ version: "0.2.99999", commit: other }, "0.2.10026") ?? "", /version_not_advanced/u)
  assert.equal(refuse({ version: "1.0.0", commit: other, rehearsal: true }, "1.0.0"), null, "a rehearsal is not a numbered EXE")
  assert.equal(refuse({ version: "1.0.0", commit: other }, "1.0.0", true), null)
})

test("every version comparison reads numbers: 1.0.0 > 0.2.10026, 1.0.1 > 1.0.0, 1.0.0 > 0.2.99999", () => {
  const pairs: Array<[string, string]> = [["0.2.10026", "1.0.0"], ["1.0.0", "1.0.1"], ["0.2.99999", "1.0.0"], ["1.0.9", "1.0.10"], ["1.0.10", "1.1.0"]]
  for (const [older, newer] of pairs) {
    // The updater (feed source, minimumVersion, signer): latest above current = 1.
    assert.equal(compareCodevalancheDesktopVersions(older, newer), 1, `${older} -> ${newer}`)
    assert.equal(compareCodevalancheDesktopVersions(newer, older), -1, `${newer} -> ${older}`)
    // The build/publish gate, the release history (About, What's New) and the harness manifest floor.
    assert.equal(compareCodevalancheDesktopReleaseNumbers(newer, older), 1)
    assert.ok(compareCodevalancheDesktopReleaseVersions(newer, older) > 0)
    assert.equal(compareCodevalancheHarnessVersions(newer, older), 1)
  }
  // The packaged app's stamped version, read by the updater, keeps the same order.
  assert.equal(compareCodevalancheDesktopVersions("0.2.10026-dev-0123456789ab", "1.0.0-dev-0123456789ab"), 1)
  assert.equal(compareCodevalancheDesktopVersions("0.2.10026-stable-0123456789ab", "1.0.0-stable-ba9876543210"), 1)
})

test("About reads the release number of the running build, not its build label", () => {
  assert.equal(readCodevalancheDesktopReleaseVersion("1.0.0-stable-0123456789ab"), "1.0.0")
  assert.equal(readCodevalancheDesktopReleaseVersion("v1.0.1-dev-0123456789ab"), "1.0.1")
  assert.equal(readCodevalancheDesktopReleaseVersion("1.0.0"), "1.0.0")
  assert.equal(readCodevalancheDesktopReleaseVersion("not-a-version"), "not-a-version")
  const [entry] = parseCodevalancheDesktopReleaseHistory("# Changelog\n\n## v1.0.0 — 2026-10-20\n\n### New Features\n- First.\n\n## v0.2.7049 — 2026-09-08\n\n### Bug Fixes\n- Older.\n")
  assert.equal(entry?.version, "1.0.0")
  const currentVersion = readCodevalancheDesktopReleaseVersion("1.0.0-stable-0123456789ab")
  assert.equal(compareCodevalancheDesktopReleaseVersions(entry!.version, currentVersion), 0, "About marks the 1.0.0 entry as current")
  assert.deepEqual(Object.keys(releaseHistoryContract), [], "the Studio contract carries types while Rust serves the route")
})

// Owner 13 Nov 2026: test builds between two public releases are 1.1.69.1,
// 1.1.69.2 …; only a stabilised public release moves the third number.
test("a test build carries a fourth number that people read as 1.1.69.1 and the updater never offers", () => {
  assert.equal(nextCodevalancheDesktopVersion("1.1.69", { kind: "build" }), "1.1.69+1")
  assert.equal(nextCodevalancheDesktopVersion("1.1.69+1", { kind: "build" }), "1.1.69+2")
  assert.equal(nextCodevalancheDesktopVersion("1.1.69+2"), "1.1.70", "the next public release drops the test number")
  assert.equal(nextCodevalancheDesktopVersion("1.1.69+2", { kind: "minor" }), "1.2.0")
  assert.equal(nextCodevalancheDesktopVersion("1.1.69", { kind: "set", version: "1.1.69.1" }), "1.1.69+1")
  assert.throws(() => nextCodevalancheDesktopVersion("1.1.69+1", { kind: "set", version: "1.1.69.1" }), /not greater/u)
  assert.throws(() => nextCodevalancheDesktopVersion("1.1.69", { kind: "set", version: "1.1.69+0" }), /three plain numbers/u)
  assert.throws(() => nextCodevalancheDesktopVersion("1.1.69", { kind: "set", version: "1.1.69+65536" }), /three plain numbers/u)
  assert.deepEqual(parseCodevalancheDesktopVersion("1.1.69+1"), [1, 1, 69])
  assert.equal(displayCodevalancheDesktopVersion("1.1.69+1"), "1.1.69.1")
  assert.equal(displayCodevalancheDesktopVersion("1.1.69"), "1.1.69")
  // The build gate: each test EXE is above the last one and below the next public release.
  for (const [older, newer] of [["1.1.69", "1.1.69+1"], ["1.1.69+1", "1.1.69+2"], ["1.1.69+9", "1.1.69+10"], ["1.1.69+2", "1.1.70"]]) {
    assert.equal(compareCodevalancheDesktopReleaseNumbers(newer!, older!), 1, `${older} -> ${newer}`)
  }
  const commit = "a".repeat(40)
  assert.equal(refuseCodevalancheDesktopVersionNotAdvanced({ previousReceipt: { version: "1.1.69", commit: "b".repeat(40) }, version: "1.1.69+1", commit, rehearsal: false }), null)
  assert.match(refuseCodevalancheDesktopVersionNotAdvanced({ previousReceipt: { version: "1.1.69+1", commit: "b".repeat(40) }, version: "1.1.69+1", commit, rehearsal: false }) ?? "", /version_not_advanced/u)
  // The packaged identity keeps the build label before the fourth number.
  const artifact = composeCodevalancheDesktopArtifactVersion("1.1.69+1", "stable-0123456789ab")
  assert.equal(artifact, "1.1.69-stable-0123456789ab+1")
  assert.equal(composeCodevalancheDesktopArtifactVersion("1.1.69", "stable-0123456789ab"), "1.1.69-stable-0123456789ab")
  // The updater reads a test build equal to its public release: never offered, and 1.1.70 is.
  assert.equal(compareCodevalancheDesktopVersions(artifact, "1.1.69-stable-ba9876543210"), 0)
  assert.equal(compareCodevalancheDesktopVersions("1.1.69-stable-ba9876543210", artifact), 0)
  assert.equal(compareCodevalancheDesktopVersions(artifact, "1.1.70-stable-ba9876543210"), 1)
  // About shows 1.1.69.1; every comparison keeps the release number.
  assert.equal(readCodevalancheDesktopReleaseVersion(artifact), "1.1.69")
  assert.equal(readCodevalancheDesktopDisplayVersion(artifact), "1.1.69.1")
  assert.equal(readCodevalancheDesktopDisplayVersion("1.1.69-stable-0123456789ab"), "1.1.69")
  // Its notes can be written under the heading people read.
  const changelog = "## v1.1.69.1 — 2026-11-14\n\n- Test build notes.\n\n## v1.1.69 — 2026-11-13\n\n- Public notes.\n"
  assert.equal(extractCodevalancheDesktopReleaseNotesSection(changelog, "1.1.69+1"), "- Test build notes.")
  assert.equal(extractCodevalancheDesktopReleaseNotesSection(changelog, "1.1.69"), "- Public notes.")
})

test("only a test build is packed the quick way; a public installer keeps what tauri.conf.json says", () => {
  assert.deepEqual(codevalancheDesktopTestBuildInstaller("1.1.90+2"), { compression: "zlib" })
  assert.deepEqual(codevalancheDesktopTestBuildInstaller("1.1.90"), {})
  assert.throws(() => codevalancheDesktopTestBuildInstaller("1.1"), /desktop-version/u)
  assert.equal(JSON.parse(readFileSync(path.join(repoRoot, "desktop/src-tauri/tauri.conf.json"), "utf8")).bundle.windows.nsis.compression, "lzma")
})

test("the bump script gives the next test build its fourth number with --build", () => {
  const current = readCodevalancheDesktopVersion(repoRoot)
  const result = spawnSync(process.execPath, [path.join(repoRoot, "scripts", "bump-codevalanche-desktop-version.mjs"), "--dry-run", "--build"], { cwd: repoRoot, encoding: "utf8", windowsHide: true })
  assert.equal(result.status, 0, result.stderr)
  const printed = result.stdout.trim().split(/\r?\n/u).at(-1)
  assert.equal(printed, nextCodevalancheDesktopVersion(current, { kind: "build" }))
  assert.equal(readCodevalancheDesktopVersion(repoRoot), current, "a dry run writes nothing")
})
