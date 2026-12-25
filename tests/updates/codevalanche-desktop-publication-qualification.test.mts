// CVX-029 / SCL-15: a public (non-dev) promotion must consume the existing
// production-readiness authority at the publication boundary, bound to the
// exact commit and installer bytes, with Windows qualified separately from
// macOS. Dev keeps its explicit unqualified route.
//
// Part 1 pins the pure decision. Part 2 drives the real publisher with a fake
// `gh` (the documented CODEVALANCHE_DESKTOP_GH_EXECUTABLE seam) and proves a
// non-dev channel is refused BEFORE any GitHub call, while dev still publishes.
import assert from "node:assert/strict"
import { spawnSync } from "node:child_process"
import { createHash } from "node:crypto"
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import path from "node:path"
import test from "node:test"
import { fileURLToPath } from "node:url"
import {
  PublicationQualificationRefusal,
  assessCodevalancheDesktopPublicationQualification,
} from "../../scripts/release/publication-qualification.mjs"
import { codevalancheDesktopPublicInstallerAssetName } from "../../scripts/codevalanche-desktop-release-destination.mjs"
import { PRODUCTION_READINESS_GATE_IDS } from "../../scripts/release/production-readiness.mjs"
import { writeCleanDefenderScanReceiptFixture } from "../_helpers/codevalancheDesktopDefenderReceiptFixture.mjs"
import { writeGreenDailyProbeReceiptFixtures } from "../_helpers/codevalancheDailyProbeReceiptFixture.mjs"

const COMMIT = "0123456789abcdef0123456789abcdef01234567"
const INSTALLER_SHA256 = "c".repeat(63) + "d"

function report(overrides: { gates?: Record<string, string>; patch?: Record<string, unknown>; installerSha256?: string | null } = {}) {
  const gates = PRODUCTION_READINESS_GATE_IDS.map((id) => ({
    id,
    status: overrides.gates?.[id] ?? (id === "macos-release" ? "blocked" : "achieved"),
    evidence: id === "tauri-only-shell" && overrides.installerSha256 !== null
      ? [{ kind: "windows-installer", path: "dist-tauri/Setup.exe", sha256: overrides.installerSha256 ?? INSTALLER_SHA256 }]
      : [],
    blockers: [],
  }))
  return {
    schema: "codevalanche.production-readiness@1",
    generatedAt: "2026-10-15T17:00:00.000Z",
    sourceCommit: COMMIT,
    repository: { root: "x", head: COMMIT, dirtyEntries: 0 },
    status: "blocked",
    releaseAllowed: false,
    gates,
    ...overrides.patch,
  }
}
const assess = (input: Record<string, unknown>) => assessCodevalancheDesktopPublicationQualification({
  channel: "stable", platform: "windows", sourceCommit: COMMIT, installerSha256: INSTALLER_SHA256, report: report(), ...input,
} as Parameters<typeof assessCodevalancheDesktopPublicationQualification>[0])
function refusedWith(code: string, fn: () => unknown) {
  assert.throws(fn, (error: unknown) => error instanceof PublicationQualificationRefusal && (error as { code: string }).code === code, `expected ${code}`)
}

test("dev keeps its explicit unqualified route and is never labelled production-qualified", () => {
  const verdict = assess({ channel: "dev", report: undefined })
  assert.equal(verdict.mode, "dev-unqualified")
  assert.equal(verdict.productionQualified, false)
})

test("a non-dev channel without a readiness report is refused", () => {
  for (const channel of ["stable", "beta", "alpha", "latest"]) {
    refusedWith("publication_readiness_missing", () => assess({ channel, report: null }))
  }
})

test("Windows is qualified separately from macOS: an open macOS gate neither blocks nor is certified", () => {
  const verdict = assess({})
  assert.equal(verdict.productionQualified, true)
  assert.equal(verdict.mode, "qualified")
  assert.deepEqual(verdict.outOfScopeGates, [{ id: "macos-release", status: "blocked", qualifiedByThisVerdict: false }])
})

test("the explicit A2 waiver surfaces as ready-with-exceptions, never as a plain pass", () => {
  const verdict = assess({ report: report({ gates: { "windows-signing": "waived" } }) })
  assert.equal(verdict.mode, "ready-with-exceptions")
  assert.deepEqual(verdict.waivedGates, ["windows-signing"])
})

test("any blocked in-scope gate refuses publication (installed smoke, update, signing, tests…)", () => {
  for (const id of PRODUCTION_READINESS_GATE_IDS.filter((gate) => gate !== "macos-release")) {
    refusedWith("publication_readiness_blocked", () => assess({ report: report({ gates: { [id]: "blocked" } }) }))
  }
})

test("a receipt for another commit, a dirty or different measured tree, or another installer is refused", () => {
  refusedWith("publication_readiness_commit_mismatch", () => assess({ report: report({ patch: { sourceCommit: "f".repeat(40) } }) }))
  refusedWith("publication_readiness_head_mismatch", () => assess({ report: report({ patch: { repository: { head: "f".repeat(40), dirtyEntries: 0 } } }) }))
  refusedWith("publication_readiness_tree_dirty", () => assess({ report: report({ patch: { repository: { head: COMMIT, dirtyEntries: 2 } } }) }))
  refusedWith("publication_readiness_installer_mismatch", () => assess({ report: report({ installerSha256: "e".repeat(64) }) }))
  refusedWith("publication_readiness_installer_mismatch", () => assess({ report: report({ installerSha256: null }) }))
  refusedWith("publication_readiness_schema_invalid", () => assess({ report: report({ patch: { schema: "other@1" } }) }))
})

test("a report missing a required gate, or repeating one, is refused", () => {
  const missing = report()
  missing.gates = missing.gates.filter((gate) => gate.id !== "windows-install")
  refusedWith("publication_readiness_gate_absent", () => assess({ report: missing }))
  const repeated = report()
  repeated.gates = [...repeated.gates, repeated.gates[0]!]
  refusedWith("publication_readiness_gates_duplicate", () => assess({ report: repeated }))
  refusedWith("publication_platform_unsupported", () => assess({ platform: "macos" }))
})

// ---- Part 2: the real publisher consumes the decision before any gh call ----

const repoRoot = fileURLToPath(new URL("../..", import.meta.url))
const publishScript = path.join(repoRoot, "scripts", "publish-codevalanche-desktop-public-release.mjs")
const RELEASE_REPO = "example-owner/codevalanche-desktop-releases"

function runPublish(t: { after: (fn: () => void) => void }, channel: string, extraEnv: Record<string, string> = {}) {
  const root = mkdtempSync(path.join(tmpdir(), "codevalanche-publication-qualification-"))
  t.after(() => rmSync(root, { recursive: true, force: true }))
  const distDir = path.join(root, "dist-tauri")
  mkdirSync(distDir, { recursive: true })
  const fakeGh = path.join(root, "fake-gh.mjs"), fakeGit = path.join(root, "fake-git.mjs"), ghLog = path.join(root, "gh-calls.jsonl")
  // Like GitHub, the fake keeps each uploaded asset's SHA-256 and reports it when
  // the publisher reads the release's assets back before publishing; a release
  // not yet created (any other view) is not found.
  writeFileSync(fakeGh, [
    `import { appendFileSync, existsSync, readFileSync, writeFileSync } from "node:fs"`,
    `import { createHash } from "node:crypto"`,
    `import path from "node:path"`,
    `const a = process.argv.slice(2)`,
    `appendFileSync(process.env.FAKE_GH_LOG, JSON.stringify(a) + "\\n")`,
    `const store = process.env.FAKE_GH_LOG + ".assets.json"`,
    `const assets = existsSync(store) ? JSON.parse(readFileSync(store, "utf8")) : {}`,
    `if (a[0] === "release" && a[1] === "upload") { (assets[a[2]] ??= {})[path.basename(a[3])] = createHash("sha256").update(readFileSync(a[3])).digest("hex"); writeFileSync(store, JSON.stringify(assets)) }`,
    `if (a[0] === "release" && a[1] === "view" && a.at(-1) === "assets") { process.stdout.write(JSON.stringify({ assets: Object.entries(assets[a[2]] ?? {}).map(([name, sha256]) => ({ name, digest: "sha256:" + sha256 })) })); process.exit(0) }`,
    `if (a[0] === "release" && a[1] === "view") { process.exit(1) }`,
    `process.exit(0)`,
    ``,
  ].join("\n"))
  writeFileSync(fakeGit, `process.stdout.write("")\n`)
  writeFileSync(ghLog, "")
  const version = "0.2.9500"
  const artifactVersion = channel === "dev" ? "0.2.9500-dev.20261015-170000-abcdefabcdef" : version
  const installerPath = path.join(distDir, "Codevalanche Setup.exe")
  const bytes = Buffer.alloc(4096, 0x41)
  writeFileSync(installerPath, bytes)
  writeCleanDefenderScanReceiptFixture(distDir, installerPath)
  writeGreenDailyProbeReceiptFixtures(distDir, COMMIT)
  const installer = { fileName: "Codevalanche Setup.exe", path: installerPath, sizeBytes: bytes.length, sha512: createHash("sha512").update(bytes).digest("base64") }
  const blockMapPath = path.join(distDir, "Codevalanche Setup.exe.blockmap"), latestYmlPath = path.join(distDir, "latest.yml")
  writeFileSync(blockMapPath, "blockmap"); writeFileSync(latestYmlPath, "version: 0.2.9500\n")
  const manifestPath = path.join(distDir, "manifest.json"), receiptPath = path.join(distDir, "receipt.json"), feedPath = path.join(distDir, `codevalanche-desktop-update-feed-${channel}.json`)
  writeFileSync(manifestPath, JSON.stringify({ appName: "Codevalanche", version, artifactVersion, commit: COMMIT, channel, generatedAt: "2026-10-15T17:00:00.000Z", updateSource: "public-release-feed", releasesUrl: `https://github.com/${RELEASE_REPO}/releases`, autoUpdateReady: true, installer, blockMap: { fileName: path.basename(blockMapPath), path: blockMapPath, sizeBytes: 8 }, latestYml: { fileName: "latest.yml", path: latestYmlPath, sizeBytes: 18 } }))
  writeFileSync(receiptPath, JSON.stringify({ schema: "codevalanche.desktop.tauri-build-receipt@1", shell: "tauri", rehearsal: false, releaseBindable: true, commit: COMMIT, version, channel, installer }))
  const asset = codevalancheDesktopPublicInstallerAssetName({ channel, version: artifactVersion, builtFileName: installer.fileName })
  writeFileSync(feedPath, JSON.stringify({ appName: "Codevalanche", version: artifactVersion, commit: COMMIT, channel, generatedAt: "2026-10-15T17:00:00.000Z", updateSource: "public-release-feed", releasesUrl: `https://github.com/${RELEASE_REPO}/releases`, autoUpdateReady: true, rolloutStage: "general", installer: { fileName: asset, url: `https://github.com/${RELEASE_REPO}/releases/download/v${artifactVersion}/${asset}`, sizeBytes: installer.sizeBytes, sha512: installer.sha512 } }))
  const env: Record<string, string> = {}
  for (const [key, value] of Object.entries(process.env)) if (typeof value === "string") env[key] = value
  for (const key of ["CODEVALANCHE_DESKTOP_RELEASE_SIGNER_IDENTITY_PATH", "CODEVALANCHE_DESKTOP_RELEASE_SIGNER_SUBJECT_SHA256", "CODEVALANCHE_DESKTOP_RELEASE_SIGNER_THUMBPRINT_SHA256", "CODEVALANCHE_DESKTOP_PRODUCTION_READINESS_INDEX_PATH"]) delete env[key]
  Object.assign(env, {
    CODEVALANCHE_DESKTOP_DIST_DIR: distDir, CODEVALANCHE_DESKTOP_UPDATE_MANIFEST_PATH: manifestPath, CODEVALANCHE_DESKTOP_TAURI_BUILD_RECEIPT_PATH: receiptPath,
    CODEVALANCHE_DESKTOP_UPDATE_FEED_PATH: feedPath, CODEVALANCHE_DESKTOP_PUBLIC_RELEASE_REPO: RELEASE_REPO, CODEVALANCHE_DESKTOP_RELEASE_CHANNEL: channel,
    CODEVALANCHE_DESKTOP_PUBLISH_ALLOW_DIRTY: "1", CODEVALANCHE_DESKTOP_GH_EXECUTABLE: process.execPath, CODEVALANCHE_DESKTOP_GH_EXECUTABLE_ARGS: JSON.stringify([fakeGh]),
    CODEVALANCHE_DESKTOP_GIT_EXECUTABLE: process.execPath, CODEVALANCHE_DESKTOP_GIT_EXECUTABLE_ARGS: JSON.stringify([fakeGit]), FAKE_GH_LOG: ghLog,
    CODEVALANCHE_DESKTOP_PUBLISH_REHEARSAL_SKIP_FEED_TRUST_GATE: "1",
    ...extraEnv,
  })
  const result = spawnSync(process.execPath, ["--experimental-strip-types", "--no-warnings", publishScript], { cwd: repoRoot, encoding: "utf8", env, windowsHide: true })
  const calls = readFileSync(ghLog, "utf8").split("\n").filter(Boolean).map((line) => JSON.parse(line) as string[])
  return { status: result.status, output: `${result.stdout}\n${result.stderr}`, calls }
}

test("the publisher refuses a stable promotion without readiness before any GitHub call", (t) => {
  const run = runPublish(t, "stable")
  assert.notEqual(run.status, 0, run.output)
  assert.match(run.output, /publication_readiness_missing/u)
  assert.deepEqual(run.calls, [], "no gh call (not even release view) may happen before qualification")
})

test("the publisher refuses a stable promotion whose readiness index is absent/invalid before any GitHub call", (t) => {
  const run = runPublish(t, "stable", { CODEVALANCHE_DESKTOP_PRODUCTION_READINESS_INDEX_PATH: path.join(tmpdir(), "codevalanche-no-such-readiness-index.json") })
  assert.notEqual(run.status, 0, run.output)
  assert.match(run.output, /publication_readiness_/u)
  assert.deepEqual(run.calls, [])
})

test("dev still publishes through its explicit unqualified route", (t) => {
  const run = runPublish(t, "dev")
  assert.equal(run.status, 0, run.output)
  assert.match(run.output, /publication qualification: dev-unqualified \(dev\)/u)
  assert.ok(run.calls.some((call) => call[0] === "release" && call[1] === "edit" && call.includes("--draft=false")))
})
