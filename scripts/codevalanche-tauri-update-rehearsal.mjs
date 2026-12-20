// Electron -> Tauri UPDATE + ROLLBACK rehearsal (Agent C, fleet 2026-08-30).
//
// GO criterion 7 of the spike findings is the only one that cannot be satisfied
// by a clean install: "Electron NSIS/DMG to Tauri update and rollback succeeds
// through the real public feed with user data preserved." This script is the
// harness for that criterion. It drives the REAL mechanics — the same staging
// directory, the same `download.json` schema, the same frozen silent-install
// argv, the same Rust updater-verification gate, the same rollback record — so
// that what is exercised is the shipped path and not a mock of it.
//
// IT DOES NOT PRETEND. Two of its phases mutate a real machine (staging bytes
// into the live user profile; running an installer). Those phases refuse to run
// without an explicit flag, and the phases that CAN run anywhere run by default
// and write receipts. Where a step needs a real installed machine, it says so in
// the receipt with the precondition it is missing, instead of returning green.
//
// -- WHAT THE PROBE PHASE ALREADY CORRECTED --------------------------------
// The mandate and the spike findings disagree with the machine about where user
// data lives. Measured on 2026-08-30:
//   * the mandate says  %APPDATA%\Creator Desktop
//   * spike finding 10  says %APPDATA%\Codevalanche Desktop
//   * the installed client actually uses %APPDATA%\creator-desktop
// Electron derives userData from `app.getName()`, which reads the PACKAGED
// package.json — and that file carries `name: "creator-desktop"` and NO
// `productName` (electron-builder's productName only reaches the executable's
// VERSIONINFO, which is where "Codevalanche Desktop" appears). `%APPDATA%\Creator
// Desktop` is a July artefact of an older build and has not been written since
// 2026-08-14; `%APPDATA%\Codevalanche Desktop` does not exist at all. The live
// directory carries `updates/`, `auth/`, `settings.json` and the audit chain.
// A Tauri shell that pins either of the documented paths would orphan every
// existing profile while every test still passed. The probe phase re-measures
// this on whatever machine it runs on rather than trusting this comment.
//
// Usage (safe by default):
//   node scripts/codevalanche-tauri-update-rehearsal.mjs --evidence <dir>
//   node scripts/codevalanche-tauri-update-rehearsal.mjs --phase probe,baseline,credentials
//   node scripts/codevalanche-tauri-update-rehearsal.mjs --phase feed-signer \
//        [--feed <stamped.json> --unstamped-feed <unstamped.json> --dev-feed <dev.json>]
//   node scripts/codevalanche-tauri-update-rehearsal.mjs --phase gate \
//        --installer <path> --version 0.2.0 --feed <feed.json>
//   node scripts/codevalanche-tauri-update-rehearsal.mjs --phase stage,gate,install,postcheck \
//        --installer <tauri-installer.exe> --version 0.2.0 --allow-stage --allow-install

import crypto from "node:crypto"
import { readInstalledIdentity, verifyInstalledIdentity, PRODUCTION_UNINSTALL_GUID } from "./codevalanche-desktop-install-identity.mjs"
import { spawnSync } from "node:child_process"
import { createRequire } from "node:module"
import {
  existsSync,
  lstatSync,
  mkdirSync,
  readFileSync,
  readdirSync,
  statSync,
  writeFileSync,
} from "node:fs"
import path from "node:path"
import { fileURLToPath, pathToFileURL } from "node:url"

// The SHIPPED selector and feed contract, not a retyping of them. The
// feed-signer phase asks the product what it would do with a feed; anything less
// would be a rehearsal of this file rather than of the update path.
import {
  CodevalancheDesktopUpdateFeedError,
  selectCodevalancheDesktopUpdateCandidate,
} from "../lib/desktop/updates/codevalancheDesktopUpdateFeedSource.ts"
import { parseCodevalancheDesktopUpdateFeed } from "../lib/desktop/updates/codevalancheDesktopUpdateStatus.ts"
import { readCodevalancheDesktopUpdateFeedSignerIdentity } from "../lib/desktop/updates/codevalancheDesktopUpdateFeedSignerIdentity.ts"

const require = createRequire(import.meta.url)
const repoRoot = fileURLToPath(new URL("..", import.meta.url))

// Bound to the SHIPPED module, not retyped. If staged-install.cjs ever changes
// the silent invocation or the staging layout, this rehearsal changes with it.
const stagedInstall = loadStagedInstallContract()

const ALL_PHASES = [
  "probe",
  "baseline",
  "credentials",
  "feed-signer",
  "stage",
  "gate",
  "install",
  "postcheck",
  "rollback",
]
// `feed-signer` joins the default set because it is the only phase that touches
// nothing: no network, no user profile, no installer, no child process. It reads
// three recorded feed documents and asks the shipped selector what it would do
// with them.
const DEFAULT_PHASES = ["probe", "baseline", "credentials", "feed-signer"]
// Chromium's own churn. Excluded from the preservation diff because they change
// on every launch and proving they are byte-identical would prove nothing —
// what must survive an update is the PRODUCT's state, listed in PRESERVED_ROOTS.
const VOLATILE_USER_DATA_SEGMENTS = new Set([
  "cache",
  "code cache",
  "gpucache",
  "dawngraphitecache",
  "dawnwebgpucache",
  "chromium-cache",
  "network",
  "session storage",
  "shared dictionary",
  "service worker",
  "blob_storage",
  "dips",
  "dips-wal",
  "sharedstorage",
  "sharedstorage-wal",
  "devtoolsactiveport",
  "lockfile",
  "logs",
])
// The state whose survival IS the criterion. Every one of these was measured in
// the live profile on 2026-08-30.
const PRESERVED_ROOTS = [
  "auth",
  "settings.json",
  "appearance",
  "audit-chain",
  "agent-events-v2",
  "claude-account-profiles",
  "provider-profiles-state",
  "providers",
  "codevalanche-engine",
  "codevalanche-models",
  "control-plane",
  "session-recovery",
  "updates/update-audit.jsonl",
  "usage.json",
  "claude-threads.json",
  "codex-threads.json",
]
const HASH_MAX_BYTES = 8 * 1024 * 1024

function readTrustedSignerPins(env = process.env) {
  const subjectSha256 = String(env.CODEVALANCHE_DESKTOP_RELEASE_SIGNER_SUBJECT_SHA256 || "").trim().toLowerCase()
  const thumbprintSha256 = String(env.CODEVALANCHE_DESKTOP_RELEASE_SIGNER_THUMBPRINT_SHA256 || "").trim().toLowerCase()
  if (!/^[a-f0-9]{64}$/u.test(subjectSha256) || !/^[a-f0-9]{64}$/u.test(thumbprintSha256)) return null
  return { subjectSha256, thumbprintSha256 }
}

// ---------------------------------------------------------------------------
// Phase: probe
// ---------------------------------------------------------------------------
function phaseProbe(context) {
  const appData = process.env.APPDATA || process.env.AppData || ""
  const localAppData = process.env.LOCALAPPDATA || process.env.LocalAppData || ""
  const candidates = [
    { label: "packaged-package-json-name", value: appData ? path.join(appData, "creator-desktop") : null },
    { label: "mandate-claim", value: appData ? path.join(appData, "Creator Desktop") : null },
    { label: "spike-finding-10-claim", value: appData ? path.join(appData, "Codevalanche Desktop") : null },
  ].filter((candidate) => candidate.value)

  const measured = candidates.map((candidate) => {
    const present = existsSync(candidate.value)
    // An Electron profile is identified by artefacts only Chromium writes.
    const markers = present
      ? ["Local State", "Preferences", "settings.json", "updates"].filter((marker) =>
        existsSync(path.join(candidate.value, marker)))
      : []
    let lastWrite = null
    try {
      lastWrite = present ? statSync(candidate.value).mtime.toISOString() : null
    } catch { /* unreadable directories are reported as unreadable, not as absent */ }
    return { ...candidate, present, markers, markerCount: markers.length, lastWrite }
  })
  // The live profile is the candidate with the most product markers, and ties
  // are broken by recency. Chosen by measurement so the answer survives a
  // rename that this file has not heard about.
  const live = [...measured]
    .filter((entry) => entry.present && entry.markerCount > 0)
    .sort((a, b) => b.markerCount - a.markerCount
      || String(b.lastWrite).localeCompare(String(a.lastWrite)))[0] || null

  const installRoots = localAppData
    ? [
      path.join(localAppData, "Programs", "Codevalanche"),
      path.join(localAppData, "Programs", "Creator Desktop"),
    ].map((root) => ({
      root,
      present: existsSync(root),
      executables: existsSync(root)
        ? readdirSafe(root).filter((name) => name.toLowerCase().endsWith(".exe"))
        : [],
    }))
    : []

  const installedPackage = readInstalledPackageMetadata(installRoots)
  const uninstallEntries = readUninstallRegistryEntries()

  const userDataPath = context.userDataOverride || live?.value || null
  context.userDataPath = userDataPath

  return {
    ok: Boolean(userDataPath),
    userDataPath,
    userDataSelection: live ? live.label : null,
    userDataCandidates: measured,
    // Stated as a finding rather than a footnote: the two documented paths are
    // both wrong, and a Tauri shell that trusts either one silently orphans the
    // profile the update is supposed to preserve.
    documentationConflict: {
      mandateSays: appData ? path.join(appData, "Creator Desktop") : null,
      spikeFindingSays: appData ? path.join(appData, "Codevalanche Desktop") : null,
      measured: userDataPath,
      mandateCorrect: Boolean(userDataPath) && userDataPath === path.join(appData, "Creator Desktop"),
      spikeFindingCorrect: Boolean(userDataPath) && userDataPath === path.join(appData, "Codevalanche Desktop"),
    },
    installRoots,
    installedPackage,
    uninstallRegistry: uninstallEntries,
    stagedInstallContract: stagedInstall.summary,
    stagingRoot: userDataPath
      ? path.join(userDataPath, stagedInstall.constants.CODEVALANCHE_DESKTOP_UPDATE_STAGING_DIR)
      : null,
    stagedVersions: userDataPath
      ? readdirSafe(path.join(userDataPath, stagedInstall.constants.CODEVALANCHE_DESKTOP_UPDATE_STAGING_DIR))
      : [],
  }
}

// ---------------------------------------------------------------------------
// Phase: baseline / postcheck (user-data preservation)
// ---------------------------------------------------------------------------
function inventoryUserData(userDataPath) {
  const entries = []
  const errors = []
  // Files a RUNNING application holds open (LevelDB `LOCK`, SQLite WALs) cannot
  // be hashed and are not evidence of anything wrong. They are recorded by name
  // and excluded from the digest — but only when they sit outside the roots
  // whose survival is the criterion, so an unreadable credential vault is still
  // a failure and not a shrug.
  const unreadable = []
  const stack = [userDataPath]
  let scanned = 0
  while (stack.length > 0) {
    const current = stack.pop()
    let stat
    try {
      stat = lstatSync(current)
    } catch {
      errors.push(`stat_failed:${path.relative(userDataPath, current)}`)
      continue
    }
    if (stat.isSymbolicLink()) {
      errors.push(`link:${path.relative(userDataPath, current)}`)
      continue
    }
    const relative = path.relative(userDataPath, current)
    if (relative) {
      const segments = relative.split(path.sep)
      if (segments.some((segment) => VOLATILE_USER_DATA_SEGMENTS.has(segment.toLowerCase()))) continue
      scanned += 1
      if (scanned > 250_000) {
        errors.push("entry_limit_exceeded")
        break
      }
      if (stat.isFile()) {
        const normalized = relative.replace(/\\/gu, "/")
        const hashed = stat.size <= HASH_MAX_BYTES ? hashFile(current) : { sha256: null, ok: true }
        if (!hashed.ok) {
          unreadable.push(normalized)
          if (isPreservedPath(normalized)) errors.push(`preserved_file_unreadable:${normalized}`)
        }
        entries.push({
          relative: normalized,
          sizeBytes: stat.size,
          mtimeMs: Math.trunc(stat.mtimeMs),
          sha256: hashed.sha256,
        })
      }
    }
    if (stat.isDirectory()) {
      for (const child of readdirSafe(current)) stack.push(path.join(current, child))
    }
  }
  entries.sort((left, right) => left.relative.localeCompare(right.relative))
  const digest = crypto
    .createHash("sha256")
    .update(JSON.stringify(entries.map((entry) => [entry.relative, entry.sizeBytes, entry.sha256])))
    .digest("hex")
  return { entries, errors, unreadable, digest, fileCount: entries.length }
}

function isPreservedPath(relative) {
  return PRESERVED_ROOTS.some((root) => relative === root || relative.startsWith(`${root}/`))
}

function phaseBaseline(context) {
  if (!context.userDataPath) return { ok: false, reason: "user_data_path_unresolved" }
  const inventory = inventoryUserData(context.userDataPath)
  inventory.installIdentity = context.probe?.uninstallRegistry?.[0] || null
  context.baseline = inventory
  const preserved = PRESERVED_ROOTS.map((root) => ({
    root,
    present: existsSync(path.join(context.userDataPath, root.replace(/\//gu, path.sep))),
  }))
  // The full inventory is written BESIDE the receipt rather than into it: the
  // receipt stays readable, and the postcheck on the other side of a reboot can
  // load the same file with --baseline.
  let inventoryPath = null
  if (context.evidenceDir) {
    mkdirSync(context.evidenceDir, { recursive: true })
    inventoryPath = path.join(context.evidenceDir, "tauri-rehearsal-baseline-inventory.json")
    writeFileSync(inventoryPath, `${JSON.stringify(inventory, null, 2)}\n`, "utf8")
  }
  return {
    ok: inventory.errors.length === 0,
    userDataPath: context.userDataPath,
    fileCount: inventory.fileCount,
    digest: inventory.digest,
    errors: inventory.errors,
    unreadableCount: inventory.unreadable.length,
    unreadable: inventory.unreadable.slice(0, 50),
    inventoryPath,
    preservedRoots: preserved,
    preservedPresentCount: preserved.filter((entry) => entry.present).length,
  }
}

function phasePostcheck(context) {
  if (!context.userDataPath) return { ok: false, reason: "user_data_path_unresolved" }
  const baseline = context.baseline || context.loadedBaseline
  if (!baseline) {
    return {
      ok: false,
      reason: "no_baseline",
      precondition: "run --phase baseline first, or pass --baseline <baseline.json>",
    }
  }
  const after = inventoryUserData(context.userDataPath)
  const beforeMap = new Map(baseline.entries.map((entry) => [entry.relative, entry]))
  const afterMap = new Map(after.entries.map((entry) => [entry.relative, entry]))
  const removed = []
  const changed = []
  for (const [relative, before] of beforeMap) {
    const now = afterMap.get(relative)
    if (!now) {
      removed.push(relative)
      continue
    }
    if (before.sha256 && now.sha256 && before.sha256 !== now.sha256) changed.push(relative)
    else if (!before.sha256 && before.sizeBytes !== now.sizeBytes) changed.push(relative)
  }
  const added = [...afterMap.keys()].filter((relative) => !beforeMap.has(relative))
  // Preservation is judged on the PRODUCT roots. An update legitimately appends
  // to the audit chain and adds a staged installer, so "nothing changed at all"
  // would be the wrong criterion and would fail a correct update.
  const preservedViolations = [...removed, ...changed].filter((relative) =>
    PRESERVED_ROOTS.some((root) => relative === root || relative.startsWith(`${root}/`)))
    .filter((relative) => !relative.startsWith("updates/"))
  const installedIdentity = verifyInstalledIdentity(readUninstallRegistryEntries(), {
    guid: PRODUCTION_UNINSTALL_GUID,
    installDir: context.expectedInstallDir || baseline.installIdentity?.installLocation,
    version: context.version,
  })
  return {
    ok: preservedViolations.length === 0 && installedIdentity.ok,
    installedIdentity,
    userDataPath: context.userDataPath,
    beforeDigest: baseline.digest,
    afterDigest: after.digest,
    beforeFileCount: baseline.fileCount,
    afterFileCount: after.fileCount,
    added: added.slice(0, 200),
    addedCount: added.length,
    removed: removed.slice(0, 200),
    removedCount: removed.length,
    changed: changed.slice(0, 200),
    changedCount: changed.length,
    preservedViolations,
    errors: after.errors,
  }
}

// ---------------------------------------------------------------------------
// Phase: credentials (the R1 Rust authority, DPAPI-backed on Windows)
// ---------------------------------------------------------------------------
function resolveCredentialAuthorityExe() {
  const name = process.platform === "win32"
    ? "codevalanche-account-credential-authority.exe"
    : "codevalanche-account-credential-authority"
  const candidates = [
    process.env.CODEVALANCHE_DESKTOP_ACCOUNT_CREDENTIAL_AUTHORITY_EXE,
    path.join(repoRoot, ".creator", "account-credential-authority-package", name),
    path.join(repoRoot, "desktop", "native", "rust", "target", "release", name),
  ].filter(Boolean)
  const localAppData = process.env.LOCALAPPDATA || process.env.LocalAppData
  if (localAppData) {
    candidates.push(path.join(
      localAppData, "Programs", "Codevalanche", "resources", "runtime", "account-credentials", name,
    ))
  }
  const match = candidates.find((candidate) => existsSync(candidate))
  return match ? { ok: true, exePath: match, searched: candidates } : { ok: false, searched: candidates }
}

function runCredentialAuthority(exePath, request) {
  const result = spawnSync(exePath, [], {
    input: `${JSON.stringify(request)}\n`,
    encoding: "utf8",
    windowsHide: true,
    timeout: 60_000,
    maxBuffer: 4 * 1024 * 1024,
  })
  if (result.error) return { ok: false, error: `spawn_failed:${result.error.code || "unknown"}` }
  const line = String(result.stdout || "").split(/\r?\n/u).find((value) => value.trim() !== "") || ""
  let parsed = null
  try {
    parsed = JSON.parse(line)
  } catch { /* an unreadable answer is reported as unreadable, never as success */ }
  return {
    ok: true,
    exitCode: result.status,
    response: parsed,
    stderr: String(result.stderr || "").slice(0, 2000),
  }
}

function phaseCredentials(context) {
  if (!context.userDataPath) return { ok: false, reason: "user_data_path_unresolved" }
  const resolved = resolveCredentialAuthorityExe()
  if (!resolved.ok) {
    return {
      ok: false,
      reason: "credential_authority_missing",
      searched: resolved.searched,
      precondition:
        "build the R1 Rust credential authority "
        + "(cargo build --release -p codevalanche-account-credential-authority) or run on an installed machine",
    }
  }
  // TOKEN_FILE in desktop/native/rust/codevalanche-account-credential-authority:
  // the encrypted vault lives at <userData>/creator-account-tokens.json.
  const vaultPath = path.join(context.userDataPath, "creator-account-tokens.json")
  const vaultPresent = existsSync(vaultPath)
  const base = {
    userDataPath: context.userDataPath,
    applicationName: process.env.CODEVALANCHE_DESKTOP_APP_NAME || "Codevalanche",
    installId: "",
    issuer: "",
    clientId: "",
  }
  const presence = runCredentialAuthority(resolved.exePath, { ...base, operation: "presence" })
  // `list` is the DECRYPT proof: it opens the vault, unwraps the DPAPI-protected
  // key and enumerates the account records. `presence` alone would only prove a
  // file exists.
  const list = runCredentialAuthority(resolved.exePath, { ...base, operation: "list" })
  const decrypted = list.ok && list.response?.ok === true
  return {
    // With no vault on this machine there is nothing to decrypt, and saying the
    // decrypt "passed" would be a lie. The step is structurally exercised and
    // reported as such; --require-credentials turns the absence into a failure
    // for the machine that does have one.
    ok: context.requireCredentials ? (vaultPresent && decrypted) : (list.ok && (!vaultPresent || decrypted)),
    exePath: resolved.exePath,
    vaultPath,
    vaultPresent,
    vaultSizeBytes: vaultPresent ? statSync(vaultPath).size : 0,
    decryptProven: vaultPresent && decrypted,
    presence: presence.response ?? { unreadable: true, exitCode: presence.exitCode },
    list: list.response ?? { unreadable: true, exitCode: list.exitCode },
    accountCount: Array.isArray(list.response?.accounts) ? list.response.accounts.length : null,
    note: vaultPresent
      ? "encrypted credential vault present; `list` result is the decrypt evidence"
      : "no encrypted credential vault on this machine — the authority answered, but nothing was decrypted",
  }
}

// ---------------------------------------------------------------------------
// Phase: feed-signer (DRY RUN — no network, no profile, no installer)
//
// Proves the property the pinned channel was missing until 2026-09-03: a feed
// carrying a signer identity is ACCEPTED by a pinned client, and one without an
// identity is REFUSED by the same client. Both feeds are the real producer's
// output (desktop/src-tauri/tests/fixtures/update-feed-stable-*.json), which is
// what makes this a rehearsal rather than a restatement of the selector.
//
// It also re-proves the third leg, which is the one a signed-channel rollout
// would otherwise break by accident: an UNSIGNED dev client still accepts the
// unstamped dev feed exactly as it does today.
//
// `--feed <path>` points it at a real feed instead — the way to rehearse the
// owner's first signed release before it is published anywhere.
// ---------------------------------------------------------------------------
function phaseFeedSigner(context) {
  const fixtureDir = path.join(repoRoot, "desktop", "src-tauri", "tests", "fixtures")
  const stampedPath = context.feedPath || path.join(fixtureDir, "update-feed-stable-stamped.json")
  const unstampedPath = context.unstampedFeedPath || path.join(fixtureDir, "update-feed-stable-unstamped.json")
  // A THIRD document, on the shipped channel. Without it the unsigned leg would
  // ask an unsigned client about a `stable` feed, which it refuses on the
  // channel rule before the signer rule is ever reached — a refusal that looks
  // like the right answer and proves nothing about the dev path.
  const devPath = context.devFeedPath || path.join(fixtureDir, "update-feed-dev-unstamped.json")
  for (const [label, filePath] of [["stamped", stampedPath], ["unstamped", unstampedPath], ["dev", devPath]]) {
    if (!existsSync(filePath)) {
      return { ok: false, reason: `${label}_feed_missing`, precondition: filePath }
    }
  }

  const load = (filePath) => {
    const document = JSON.parse(readFileSync(filePath, "utf8"))
    const parsed = parseCodevalancheDesktopUpdateFeed(document)
    return { document, parsed }
  }
  const stamped = load(stampedPath)
  const unstamped = load(unstampedPath)
  const dev = load(devPath)
  if (!stamped.parsed.ok) return { ok: false, reason: "stamped_feed_unparseable", detail: stamped.parsed.error }
  if (!unstamped.parsed.ok) return { ok: false, reason: "unstamped_feed_unparseable", detail: unstamped.parsed.error }
  if (!dev.parsed.ok) return { ok: false, reason: "dev_feed_unparseable", detail: dev.parsed.error }

  // The pins a pinned client would hold are the ones the feed itself declares.
  // Read through the product contract, so a placeholder or half-configured
  // identity is refused here rather than rehearsed as if it were real.
  const identity = readCodevalancheDesktopUpdateFeedSignerIdentity(stamped.document)
  if (identity.kind !== "identity") {
    return {
      ok: false,
      reason: identity.kind === "absent" ? "stamped_feed_carries_no_identity" : identity.code,
      detail: identity.kind === "refused" ? identity.detail : undefined,
      stampedFeed: stampedPath,
    }
  }
  const signerPins = identity.identity
  const olderVersion = "0.0.1"

  const attempt = (feed, pins, expectedChannel) => {
    try {
      const candidate = selectCodevalancheDesktopUpdateCandidate({
        feed,
        currentVersion: olderVersion,
        signerPins: pins,
        expectedChannel,
      })
      return { outcome: candidate ? "offered" : "no_update", version: candidate?.version ?? null }
    } catch (error) {
      return {
        outcome: "refused",
        code: error instanceof CodevalancheDesktopUpdateFeedError ? error.code : "unexpected_error",
        detail: error instanceof Error ? error.message : String(error),
      }
    }
  }

  const stampedChannel = stamped.parsed.feed.channel
  const pinnedAcceptsStamped = attempt(stamped.parsed.feed, signerPins, stampedChannel)
  const pinnedRefusesUnstamped = attempt(unstamped.parsed.feed, signerPins, unstamped.parsed.feed.channel)
  const otherPublisherRefused = attempt(
    stamped.parsed.feed,
    { subjectSha256: signerPins.thumbprintSha256, thumbprintSha256: signerPins.subjectSha256 },
    stampedChannel,
  )
  // The dev leg, and the reason this phase exists at all rather than only the
  // pinned half: shipping a signed channel must not move the unsigned one.
  const devChannel = dev.parsed.feed.channel
  const unsignedDevStillWorks = attempt(dev.parsed.feed, null, devChannel)

  return {
    ok:
      pinnedAcceptsStamped.outcome === "offered"
      && pinnedRefusesUnstamped.outcome === "refused"
      && pinnedRefusesUnstamped.code === "update_signer_identity_mismatch"
      && otherPublisherRefused.outcome === "refused"
      && otherPublisherRefused.code === "update_signer_identity_mismatch"
      && devChannel === "dev"
      && unsignedDevStillWorks.outcome === "offered",
    stampedFeed: stampedPath,
    unstampedFeed: unstampedPath,
    devFeed: devPath,
    signerPins,
    pinnedAcceptsStamped,
    pinnedRefusesUnstamped,
    otherPublisherRefused,
    unsignedClientOnDevFeed: { ...unsignedDevStillWorks, channel: devChannel },
    note:
      "dry run: no network, no user profile, no installer and no child process."
      + " The Rust half of the same chain is proved by"
      + " `cargo test --manifest-path desktop/src-tauri/Cargo.toml --lib feed`.",
  }
}

// ---------------------------------------------------------------------------
// Phase: stage (writes into the LIVE profile — gated)
// ---------------------------------------------------------------------------
function phaseStage(context) {
  if (!context.allowStage) {
    return {
      ok: false,
      reason: "stage_not_authorized",
      precondition: "--allow-stage (this phase writes bytes into the live user profile)",
    }
  }
  if (!context.userDataPath) return { ok: false, reason: "user_data_path_unresolved" }
  if (!context.installerPath || !existsSync(context.installerPath)) {
    return { ok: false, reason: "installer_missing", precondition: "--installer <path to the Tauri NSIS installer>" }
  }
  if (!context.version) return { ok: false, reason: "version_missing", precondition: "--version <target version>" }
  const signerPins = readTrustedSignerPins()
  if (!signerPins) return { ok: false, reason: "trusted_signer_pins_required" }

  const paths = stagedInstall.module.resolveCodevalancheDesktopStagedInstallPaths(
    context.userDataPath,
    context.version,
  )
  if (!paths) return { ok: false, reason: "staged_installer_version_invalid" }

  const bytes = readFileSync(context.installerPath)
  const sha512 = crypto.createHash("sha512").update(bytes).digest("base64")
  const fileName = path.basename(context.installerPath)
  // When a real feed document is supplied the record is built FROM it, so the
  // rehearsal exercises feed mechanics rather than a hand-made metadata file.
  const feed = context.feedPath ? JSON.parse(readFileSync(context.feedPath, "utf8")) : null
  if (feed) {
    if (feed.version !== context.version) return { ok: false, reason: "feed_version_mismatch" }
    if (feed.installer?.sha512 !== sha512) return { ok: false, reason: "feed_sha512_disagrees_with_installer" }
    if (feed.installer?.sizeBytes !== bytes.length) return { ok: false, reason: "feed_size_disagrees_with_installer" }
    if (feed.installer?.fileName !== fileName) return { ok: false, reason: "feed_file_name_disagrees_with_installer" }
  }
  const artifactUrl = feed?.installer?.url
    || context.artifactUrl
    || `https://github.com/Radovar-com/codevalanche-desktop-releases/releases/download/v${context.version}/${fileName}`
  if (!/^https:\/\/[^/]/iu.test(artifactUrl)) return { ok: false, reason: "artifact_url_invalid" }

  mkdirSync(paths.versionDir, { recursive: true })
  const stagedInstallerPath = path.join(paths.versionDir, fileName)
  writeFileSync(stagedInstallerPath, bytes)
  // The EXACT record shape the shipped download engine writes, so the promotion
  // and verification code paths cannot tell this apart from a real download.
  const record = {
    schema: "codevalanche-desktop-update-download-v1",
    version: context.version,
    artifactUrl,
    fileName,
    expectedTotalBytes: bytes.length,
    bytesDownloaded: bytes.length,
    sha512,
    fromVersion: context.fromVersion || "",
    rolloutStage: feed?.rolloutStage || "general",
    signerPins,
    phase: "ready_to_install",
    resumed: false,
    restartCount: 0,
    updatedAt: new Date().toISOString(),
  }
  writeFileSync(paths.metadataPath, `${JSON.stringify(record, null, 2)}\n`, "utf8")
  context.stagedVersionDir = paths.versionDir
  context.stagedInstallerPath = stagedInstallerPath
  context.stagedRecord = record
  return {
    ok: true,
    versionDir: paths.versionDir,
    installerPath: stagedInstallerPath,
    metadataPath: paths.metadataPath,
    sizeBytes: bytes.length,
    sha512,
    artifactUrl,
    feedBound: Boolean(feed),
  }
}

// ---------------------------------------------------------------------------
// Phase: gate (the Rust updater-verification satellite, unmodified)
// ---------------------------------------------------------------------------
function resolveUpdaterVerificationExe() {
  const name = process.platform === "win32"
    ? "codevalanche-updater-verification.exe"
    : "codevalanche-updater-verification"
  const candidates = [
    process.env.CODEVALANCHE_DESKTOP_UPDATER_VERIFICATION_EXE,
    path.join(repoRoot, ".creator", "updater-verification-package", name),
    path.join(repoRoot, "desktop", "native", "rust", "updater-verification", "target", "release", name),
    path.join(repoRoot, "desktop", "native", "rust", "target", "release", name),
  ].filter(Boolean)
  const localAppData = process.env.LOCALAPPDATA || process.env.LocalAppData
  if (localAppData) {
    candidates.push(path.join(localAppData, "Programs", "Codevalanche", "resources", "native", name))
  }
  const match = candidates.find((candidate) => existsSync(candidate))
  return match ? { ok: true, exePath: match, searched: candidates } : { ok: false, searched: candidates }
}

function phaseGate(context) {
  const resolved = resolveUpdaterVerificationExe()
  if (!resolved.ok) {
    return {
      ok: false,
      reason: "updater_verification_satellite_missing",
      searched: resolved.searched,
      precondition:
        "build the Rust updater-verification satellite, or run on a machine with an installed Codevalanche",
    }
  }
  const installerPath = context.stagedInstallerPath || context.installerPath
  if (!installerPath || !existsSync(installerPath)) {
    return { ok: false, reason: "installer_missing", precondition: "--installer <path>, or run --phase stage first" }
  }
  const record = context.stagedRecord || describeInstallerForGate(installerPath, context)
  const signerPins = readTrustedSignerPins()
  if (!signerPins) return { ok: false, reason: "trusted_signer_pins_required" }
  const gate = require(path.join(repoRoot, "lib", "desktop", "codevalancheDesktopUpdaterVerificationGate.cjs"))
  const request = {
    packagePath: installerPath,
    expectedPackagePath: installerPath,
    artifactUrl: record.artifactUrl,
    fileName: record.fileName,
    expectedSizeBytes: record.expectedTotalBytes,
    sha512: record.sha512,
    targetVersion: record.version,
    // Anti-rollback is judged against the version the machine is running. A
    // missing current version makes the job unbuildable BY DESIGN — a
    // verification that quietly drops a check is worse than no verification.
    currentVersion: context.currentVersion
      || context.probe?.installedPackage?.version
      || "",
    signerPins,
    // The gate arms on an explicitly named verifier; naming it here is how the
    // rehearsal exercises the ARMED path rather than a disarmed one.
    env: { ...process.env, CODEVALANCHE_DESKTOP_UPDATER_VERIFICATION_EXE: resolved.exePath },
    platform: process.platform,
  }
  const decision = gate.decideCodevalancheDesktopUpdaterVerification(request)
  const admitted = decision?.ok === true && decision?.state === "admitted"
  const rollbackShape = stagedInstall.module.isCodevalancheDesktopRollbackByteCorroboration(decision)
  return {
    // A rollback is a downgrade, so `version_not_newer` with every byte check
    // green is the CORRECT answer for the rollback door and is scored as such.
    ok: admitted || (context.expectRollbackShape === true && rollbackShape),
    exePath: resolved.exePath,
    installerPath,
    currentVersion: request.currentVersion,
    targetVersion: request.targetVersion,
    admitted,
    rollbackByteCorroboration: rollbackShape,
    decision,
  }
}

function describeInstallerForGate(installerPath, context) {
  const bytes = readFileSync(installerPath)
  const fileName = path.basename(installerPath)
  return {
    version: context.version || "",
    fileName,
    expectedTotalBytes: bytes.length,
    sha512: crypto.createHash("sha512").update(bytes).digest("base64"),
    artifactUrl: context.artifactUrl
      || `https://github.com/Radovar-com/codevalanche-desktop-releases/releases/download/v${context.version || "0.0.0"}/${fileName}`,
  }
}

// ---------------------------------------------------------------------------
// Phase: install / rollback (mutates the machine — gated)
// ---------------------------------------------------------------------------
function phaseInstall(context, { rollback = false } = {}) {
  if (!context.allowInstall) {
    return {
      ok: false,
      reason: rollback ? "rollback_not_authorized" : "install_not_authorized",
      precondition:
        "--allow-install (this phase runs a real installer against the real installation; "
        + "close Codevalanche first — the installer's own stop loop will otherwise terminate it)",
      invocation: [...stagedInstall.constants.CODEVALANCHE_DESKTOP_SILENT_INSTALL_ARGS],
    }
  }
  const installerPath = context.stagedInstallerPath || context.installerPath
  if (!installerPath || !existsSync(installerPath)) return { ok: false, reason: "installer_missing" }
  if (rollback && context.userDataPath) {
    // The rollback baseline record, in the exact shape the revert door reads.
    const recordPath = stagedInstall.module
      .resolveCodevalancheDesktopUpdateRollbackRecordPath(context.userDataPath)
    if (!existsSync(recordPath)) {
      return {
        ok: false,
        reason: "rollback_baseline_not_recorded",
        precondition:
          "the upgrade path records updates/rollback.json before it replaces the app; a rollback "
          + "rehearsal must therefore follow an install rehearsal, not precede it",
      }
    }
  }
  // The frozen argv, read from the shipped module.
  const args = [...stagedInstall.constants.CODEVALANCHE_DESKTOP_SILENT_INSTALL_ARGS]
  const startedAt = Date.now()
  const result = spawnSync(installerPath, args, {
    encoding: "utf8",
    windowsHide: true,
    timeout: context.installTimeoutMs || 20 * 60_000,
  })
  return {
    ok: result.status === 0,
    rollback,
    installerPath,
    invocation: args,
    exitCode: result.status,
    signal: result.signal || null,
    durationMs: Date.now() - startedAt,
    error: result.error ? String(result.error.message) : null,
    note:
      "exit 0 means the NSIS process returned success; whether the SHELL relaunched is a separate "
      + "observation — `--force-run` is electron-builder's relaunch flag and has no meaning to a "
      + "stock Tauri NSIS template (see docs/decisions/tauri-nsis-installer-compatibility.md, finding H5)",
  }
}

// ---------------------------------------------------------------------------
// Helpers
// ---------------------------------------------------------------------------
function loadStagedInstallContract() {
  try {
    // Re-sourced after the Electron cutover. The contract module re-binds to the
    // post-cutover authorities (the TS download engine, the Rust update receipts,
    // the host-contract schema, and the NSIS installer hooks) and cross-checks
    // every constant against them at load time — so it fails loudly if any drift,
    // rather than driving a stale or invented contract. See its header.
    const module = require(path.join(repoRoot, "scripts", "codevalanche-tauri-staged-install-contract.cjs"))
    const binding = module.assertContractStillBound()
    return {
      module,
      constants: {
        CODEVALANCHE_DESKTOP_SILENT_INSTALL_ARGS: module.CODEVALANCHE_DESKTOP_SILENT_INSTALL_ARGS,
        CODEVALANCHE_DESKTOP_UPDATE_STAGING_DIR: module.CODEVALANCHE_DESKTOP_UPDATE_STAGING_DIR,
        CODEVALANCHE_DESKTOP_UPDATE_METADATA_NAME: module.CODEVALANCHE_DESKTOP_UPDATE_METADATA_NAME,
        CODEVALANCHE_DESKTOP_UPDATE_AUDIT_NAME: module.CODEVALANCHE_DESKTOP_UPDATE_AUDIT_NAME,
        CODEVALANCHE_DESKTOP_UPDATE_ROLLBACK_RECORD_NAME: module.CODEVALANCHE_DESKTOP_UPDATE_ROLLBACK_RECORD_NAME,
      },
      summary: {
        source: "scripts/codevalanche-tauri-staged-install-contract.cjs (re-bound post-cutover)",
        boundTo: binding.boundTo,
        silentInstallArgs: [...module.CODEVALANCHE_DESKTOP_SILENT_INSTALL_ARGS],
        stagingDir: module.CODEVALANCHE_DESKTOP_UPDATE_STAGING_DIR,
        metadataName: module.CODEVALANCHE_DESKTOP_UPDATE_METADATA_NAME,
        auditName: module.CODEVALANCHE_DESKTOP_UPDATE_AUDIT_NAME,
        rollbackRecordName: module.CODEVALANCHE_DESKTOP_UPDATE_ROLLBACK_RECORD_NAME,
      },
    }
  } catch (error) {
    throw new Error(
      `[tauri-rehearsal] could not load the re-sourced staged-install contract: ${error.message}. `
      + "The contract module cross-checks its constants against the post-cutover authorities; a "
      + "failure here means one of them drifted, not that a fallback is needed.",
    )
  }
}

function readInstalledPackageMetadata(installRoots) {
  for (const entry of installRoots) {
    if (!entry.present) continue
    const asarPath = path.join(entry.root, "resources", "app.asar")
    if (!existsSync(asarPath)) continue
    try {
      const asar = require("@electron/asar")
      const parsed = JSON.parse(asar.extractFile(asarPath, "package.json").toString("utf8"))
      return {
        root: entry.root,
        shell: "electron",
        name: parsed.name || null,
        productName: parsed.productName || null,
        version: parsed.version || null,
        // THE derivation that decides where userData lands.
        electronAppName: parsed.productName || parsed.name || null,
      }
    } catch { /* an unreadable archive is reported as unread, never guessed at */ }
  }
  const tauriRoot = installRoots.find((entry) => entry.present && !existsSync(path.join(entry.root, "resources", "app.asar")))
  if (tauriRoot) return { root: tauriRoot.root, shell: "not-electron", name: null, productName: null, version: null }
  return null
}

function readUninstallRegistryEntries() {
  if (process.platform !== "win32") return []
  const entry = readInstalledIdentity()
  return entry ? [entry] : []
}

function hashFile(filePath) {
  try {
    return { ok: true, sha256: crypto.createHash("sha256").update(readFileSync(filePath)).digest("hex") }
  } catch {
    return { ok: false, sha256: null }
  }
}

function readdirSafe(directory) {
  try {
    return readdirSync(directory)
  } catch {
    return []
  }
}

function parseArgs(argv) {
  const parsed = { flags: new Set() }
  for (let index = 0; index < argv.length; index += 1) {
    const token = argv[index]
    if (!token.startsWith("--")) throw new Error(`[tauri-rehearsal] invalid_argument:${token}`)
    const name = token.slice(2)
    const next = argv[index + 1]
    if (next === undefined || next.startsWith("--")) {
      parsed.flags.add(name)
      continue
    }
    parsed[name] = next
    index += 1
  }
  return parsed
}

export function runCodevalancheTauriUpdateRehearsal(options = {}) {
  const phases = (options.phases && options.phases.length > 0 ? options.phases : DEFAULT_PHASES)
    .filter((phase) => ALL_PHASES.includes(phase))
  const context = {
    userDataOverride: options.userDataPath || null,
    installerPath: options.installerPath || null,
    version: options.version || null,
    expectedInstallDir: options.expectedInstallDir || null,
    fromVersion: options.fromVersion || null,
    currentVersion: options.currentVersion || null,
    feedPath: options.feedPath || null,
    unstampedFeedPath: options.unstampedFeedPath || null,
    devFeedPath: options.devFeedPath || null,
    artifactUrl: options.artifactUrl || null,
    allowStage: options.allowStage === true,
    allowInstall: options.allowInstall === true,
    requireCredentials: options.requireCredentials === true,
    expectRollbackShape: options.expectRollbackShape === true,
    loadedBaseline: options.baseline || null,
    evidenceDir: options.evidenceDir || null,
  }
  const steps = []
  const record = (name, result) => {
    steps.push({ phase: name, ok: result?.ok === true, ...result })
    console.log(`[tauri-rehearsal] ${name}: ${result?.ok === true ? "PASS" : "REFUSED/FAIL"}`
      + (result?.reason ? ` (${result.reason})` : ""))
    return result
  }

  // probe always runs: every other phase needs the measured userData root.
  context.probe = record("probe", phaseProbe(context))
  if (phases.includes("baseline")) record("baseline", phaseBaseline(context))
  if (phases.includes("credentials")) record("credentials", phaseCredentials(context))
  if (phases.includes("feed-signer")) record("feed-signer", phaseFeedSigner(context))
  if (phases.includes("stage")) record("stage", phaseStage(context))
  if (phases.includes("gate")) record("gate", phaseGate(context))
  if (phases.includes("install")) record("install", phaseInstall(context, { rollback: false }))
  if (phases.includes("postcheck")) record("postcheck", phasePostcheck(context))
  if (phases.includes("rollback")) record("rollback", phaseInstall(context, { rollback: true }))

  const requested = new Set(phases)
  return {
    schema: "codevalanche.desktop.tauri-update-rehearsal@1",
    generatedAt: new Date().toISOString(),
    host: { platform: process.platform, node: process.version },
    requestedPhases: [...requested],
    // A refused-because-unauthorized phase is NOT a pass and NOT a silent skip;
    // it is reported with the precondition it is waiting for.
    ok: steps.filter((step) => requested.has(step.phase)).every((step) => step.ok),
    steps,
  }
}

function runCli() {
  const args = parseArgs(process.argv.slice(2))
  const phases = args.phase ? args.phase.split(",").map((value) => value.trim()).filter(Boolean) : DEFAULT_PHASES
  const unknown = phases.filter((phase) => !ALL_PHASES.includes(phase))
  if (unknown.length > 0) throw new Error(`[tauri-rehearsal] unknown_phase:${unknown.join(",")}`)
  const baseline = args.baseline && existsSync(args.baseline)
    ? JSON.parse(readFileSync(args.baseline, "utf8"))
    : null
  const evidenceDir = args.evidence
    ? path.resolve(args.evidence)
    : path.join(repoRoot, "scratchpad", "claude-fleet-20260830", "agent-c", "evidence")
  const report = runCodevalancheTauriUpdateRehearsal({
    evidenceDir,
    phases,
    userDataPath: args["user-data"],
    installerPath: args.installer,
    version: args.version,
    expectedInstallDir: args["install-dir"],
    fromVersion: args["from-version"],
    currentVersion: args["current-version"],
    feedPath: args.feed,
    unstampedFeedPath: args["unstamped-feed"],
    devFeedPath: args["dev-feed"],
    artifactUrl: args["artifact-url"],
    allowStage: args.flags.has("allow-stage"),
    allowInstall: args.flags.has("allow-install"),
    requireCredentials: args.flags.has("require-credentials"),
    expectRollbackShape: args.flags.has("expect-rollback-shape"),
    // --baseline takes the inventory file the baseline phase wrote, so a
    // postcheck can run in a fresh process after the machine was reinstalled.
    baseline: baseline && Array.isArray(baseline.entries) ? baseline : null,
  })
  mkdirSync(evidenceDir, { recursive: true })
  const stamp = new Date().toISOString().replace(/[:.]/gu, "-")
  const receiptPath = path.join(evidenceDir, `tauri-update-rehearsal-${stamp}.json`)
  writeFileSync(receiptPath, `${JSON.stringify(report, null, 2)}\n`, "utf8")
  console.log(`[tauri-rehearsal] receipt ${receiptPath}`)
  if (!report.ok) process.exitCode = 1
  return report
}

export const CODEVALANCHE_TAURI_REHEARSAL_PHASES = ALL_PHASES

if (process.argv[1] && pathToFileURL(path.resolve(process.argv[1])).href === import.meta.url) {
  try {
    runCli()
  } catch (error) {
    console.error(error instanceof Error ? error.message : String(error))
    process.exitCode = 1
  }
}
