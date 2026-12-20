// Secret scan for the packaged Codevalanche Desktop artifact (Tauri shell).
//
// ("accounts" in the filename is historic: the scan was born with the accounts
// vertical and outlived its deletion, because what it protects — no secret in
// a distributable — is a property of every build.)
//
// SHELL: TAURI. Ported from the Electron shape at the 2026-08-30 cutover. The
// packaged app no longer ships as `dist-electron/win-unpacked` with a
// `resources/app.asar` archive; the Tauri bundler writes a plain unpacked tree
// (main executable + `resources/`) whose location is passed in with `--root`,
// and the application bundle is a plain directory at `resources/app/**` — no
// asar. ONLY the artifact-shape resolution changed here; every accounts/auth
// security assertion below is carried over byte-for-byte.
//
// Asserts, over the unpacked Tauri build given by --root:
//   1. contains NO GOOGLE_CLIENT_SECRET reference,
//   2. contains NO credentialed postgres connection string,
//   3. contains NONE of the repo's .env / .env.local values except an explicit
//      allowlist of public model-routing configuration,
//   4. ships the native authority's creator-desktop-auth-config.json under
//      resources/app/lib/desktop/runtime-shared, resolved
//      unambiguously (never both the current and the deleted-Electron spelling),
//   5. binds the finished NSIS installer to its deterministic receipt and scans
//      its bytes (unchanged; the Tauri build emits the same NSIS receipt).
// Exit 0 = all checks pass; 1 = violation; 2 = artifact missing.

import { createHash } from "node:crypto"
import { existsSync, lstatSync, readFileSync, readdirSync, rmSync, writeFileSync } from "node:fs"
import path from "node:path"
import { fileURLToPath } from "node:url"

const repoRoot = fileURLToPath(new URL("..", import.meta.url))
// The packaged application bundle — the Tauri equivalent of Electron's app.asar
// — always lives under this path inside the unpacked root passed with --root.
const PACKAGED_APP_BUNDLE_RELATIVE = path.join("resources", "app")
// The native authority reads this configuration; no JavaScript auth runtime ships.
const PACKAGED_RUNTIME_SHARED_RELATIVE = path.join(PACKAGED_APP_BUNDLE_RELATIVE, "lib", "desktop", "runtime-shared")
const REQUIRED_PACKAGED_AUTH_MODULES = Object.freeze([
  "creator-desktop-auth-config.json",
])

export function requiredCodevalancheDesktopPackagedAuthModules(_payload = "native") {
  return REQUIRED_PACKAGED_AUTH_MODULES
}

const TEXT_EXTENSIONS = new Set([".js", ".json", ".cjs", ".mjs", ".html", ".yml", ".yaml", ".txt", ".css", ".env"])

// Secret shapes that must never be inside a distributable artifact. Matches are
// reported by KIND only — the scanner never prints the bytes it found.
export const CODEVALANCHE_ACCOUNTS_SECRET_PATTERNS = [
  { kind: "google_client_secret_reference", pattern: /GOOGLE_CLIENT_SECRET/ },
  { kind: "google_client_secret_value", pattern: /GOCSPX-[A-Za-z0-9_-]{10,}/ },
  { kind: "credentialed_database_url", pattern: /postgres(?:ql)?:\/\/[^\s"'\\]{1,128}@/ },
  { kind: "database_url_env_assignment", pattern: /CODEVALANCHE_DATABASE(?:_MIGRATION)?_URL\s*[=:]\s*["']?postgres/ },
  {
    kind: "session_secret_assignment",
    pattern:
      /CODEVALANCHE_SESSION_SECRET\s*[=:]\s*["'](?!\{\{INJECTED_AT_RUNTIME\}\}["'])[^"']{8,}/,
  },
  { kind: "admission_secret_assignment", pattern: /CODEVALANCHE_DESKTOP_ADMISSION_SECRET\s*[=:]\s*["'][^"']{8,}/ },
  { kind: "stored_refresh_token", pattern: /"refreshToken"\s*:\s*"[^"]{16,}"/ },
  { kind: "login_grant_material", pattern: /"grantCode"\s*:\s*"[^"]{16,}"/ },
  { kind: "provider_api_key", pattern: /\b(?:sk-ant-|sk-proj-|AIza)[A-Za-z0-9_-]{16,}/ },
]

export function scanCodevalancheAccountsArtifactText(text) {
  const kinds = []
  for (const { kind, pattern } of CODEVALANCHE_ACCOUNTS_SECRET_PATTERNS) {
    if (pattern.test(text)) kinds.push(kind)
  }
  return kinds
}

const CODEVALANCHE_ACCOUNTS_PACKAGED_ENV_VALUE_ALLOWLIST = new Set([
  "GEMINI_MODEL",
  "CODEVALANCHE_AI_AUTO_READ_MODEL",
  "CODEVALANCHE_AI_AUTO_WRITE_MODEL",
  "CODEVALANCHE_AI_AUTO_ATTACHMENT_MODEL",
  "CODEVALANCHE_AI_AUTO_TIER_1_MODEL",
  "CODEVALANCHE_AI_AUTO_TIER_2_MODEL",
  "CODEVALANCHE_AI_AUTO_TIER_3_MODEL",
  "CODEVALANCHE_AI_MODEL_TIER_1",
  "CODEVALANCHE_AI_MODEL_TIER_2",
  "CODEVALANCHE_AI_MODEL_TIER_3",
  // The runtime bridge intentionally mirrors these reviewed public model
  // selectors for compatibility with existing local environments. They carry
  // the same non-secret values as the Codevalanche names above.
  "CREATOR_AI_AUTO_READ_MODEL",
  "CREATOR_AI_AUTO_WRITE_MODEL",
  "CREATOR_AI_AUTO_ATTACHMENT_MODEL",
  "CREATOR_AI_AUTO_TIER_1_MODEL",
  "CREATOR_AI_AUTO_TIER_2_MODEL",
  "CREATOR_AI_AUTO_TIER_3_MODEL",
  "CREATOR_AI_MODEL_TIER_1",
  "CREATOR_AI_MODEL_TIER_2",
  "CREATOR_AI_MODEL_TIER_3",
])

export function isCodevalancheAccountsRepoEnvValueScanCandidate(rawKey) {
  const key = typeof rawKey === "string" ? rawKey.trim().toUpperCase() : ""
  return key.length > 0 && !CODEVALANCHE_ACCOUNTS_PACKAGED_ENV_VALUE_ALLOWLIST.has(key)
}

function collectEnvSecretValues() {
  const values = []
  for (const fileName of [".env", ".env.local"]) {
    const filePath = path.join(repoRoot, fileName)
    if (!existsSync(filePath)) continue
    for (const line of readFileSync(filePath, "utf8").split(/\r?\n/)) {
      const match = line.match(/^(?:export\s+)?([A-Za-z_][A-Za-z0-9_]*)\s*=\s*(.+)$/)
      if (!match) continue
      if (!isCodevalancheAccountsRepoEnvValueScanCandidate(match[1])) continue
      let value = match[2].trim()
      if ((value.startsWith("\"") && value.endsWith("\"")) || (value.startsWith("'") && value.endsWith("'"))) {
        value = value.slice(1, -1)
      }
      // Candidate values still need useful length; short/generic values would
      // produce false positives on ordinary code.
      if (value.length >= 12 && !value.startsWith("http://127.0.0.1") && !value.startsWith("http://localhost")) {
        values.push(value)
      }
    }
  }
  return values
}

function* walkTextFiles(root) {
  for (const entry of readdirSync(root, { withFileTypes: true })) {
    const fullPath = path.join(root, entry.name)
    if (entry.isDirectory()) {
      yield* walkTextFiles(fullPath)
    } else if (TEXT_EXTENSIONS.has(path.extname(entry.name))) {
      // No size skip: a large bundle is exactly where a secret hides.
      yield fullPath
    }
  }
}

/** Any .env* file inside a distributable artifact is a defect on its own. */
function* walkAllFiles(root) {
  for (const entry of readdirSync(root, { withFileTypes: true })) {
    const fullPath = path.join(root, entry.name)
    if (entry.isDirectory()) yield* walkAllFiles(fullPath)
    else yield fullPath
  }
}

export function isForbiddenArtifactEnvFile(fileName) {
  // .env, .env.local, .env.production — but not documentation like
  // .env.example.md or unrelated names that merely contain "env".
  return /^\.env(\.[A-Za-z0-9_-]+)?$/i.test(fileName)
}

export function resolveCodevalancheDesktopAuthConfigAsarEntry(entries) {
  // Current location first (the config moved with account-auth.cjs to
  // lib/desktop/runtime-shared in the 2026-08-30 cutover migration); the
  // desktop/electron spelling matches artifacts packed before the move. An
  // artifact carrying BOTH is ambiguous and stays a refusal (null).
  const recognized = new Set([
    "lib/desktop/runtime-shared/creator-desktop-auth-config.json",
    "desktop/electron/creator-desktop-auth-config.json",
  ])
  const matches = (Array.isArray(entries) ? entries : []).filter((entry) => {
    const normalized = String(entry || "").replace(/^[/\\]+/u, "").replace(/\\/gu, "/")
    return recognized.has(normalized)
  })
  return matches.length === 1 ? matches[0].replace(/^[/\\]+/u, "") : null
}

/**
 * Resolves the packaged runtime-shared auth surface inside an unpacked Tauri root
 * and reports which required modules are absent. This is the Tauri-shape
 * replacement for the asar entry lookup: the modules are PLAIN files under
 * resources/app/lib/desktop/runtime-shared, so presence is a direct filesystem
 * check rather than an asar listing. Never throws — a missing/unreadable root
 * yields "all missing", which the caller turns into a hard error.
 */
export function resolveCodevalancheDesktopPackagedAuthSurface(unpackedRoot, payload = "full") {
  const root = String(unpackedRoot || "")
  const runtimeSharedDir = root ? path.join(root, PACKAGED_RUNTIME_SHARED_RELATIVE) : null
  const present = []
  const missing = []
  for (const name of requiredCodevalancheDesktopPackagedAuthModules(payload)) {
    const full = runtimeSharedDir ? path.join(runtimeSharedDir, name) : null
    if (full && existsSync(full)) present.push(name)
    else missing.push(name)
  }
  return { runtimeSharedDir, present, missing, ok: missing.length === 0 }
}

export function scanCodevalancheAccountsExpectedInstaller(input = {}) {
  const expectedInstallerValue = String(input.expectedInstallerPath || "").trim()
  const nsisReceiptValue = String(input.nsisReceiptPath || "").trim()
  const scanReceiptValue = String(input.receiptPath || "").trim()
  const errors = []
  const violations = []
  let receipt = null

  if (!expectedInstallerValue) errors.push("expected_installer_path_required")
  if (!nsisReceiptValue) errors.push("nsis_receipt_path_required")
  if (!scanReceiptValue) errors.push("scan_receipt_path_required")
  if (errors.length > 0) return { ok: false, errors, violations, receipt }

  const expectedInstallerPath = path.resolve(expectedInstallerValue)
  const nsisReceiptPath = path.resolve(nsisReceiptValue)
  const receiptPath = path.resolve(scanReceiptValue)
  if (
    pathsEqual(receiptPath, expectedInstallerPath)
    || pathsEqual(receiptPath, nsisReceiptPath)
  ) {
    errors.push("scan_receipt_path_conflict")
    return { ok: false, errors, violations, receipt }
  }
  if (!pathsEqual(path.dirname(receiptPath), path.dirname(expectedInstallerPath))) {
    errors.push("scan_receipt_path_outside_output")
    return { ok: false, errors, violations, receipt }
  }
  const deps = {
    existsSync,
    lstatSync,
    readFileSync,
    rmSync,
    writeFileSync,
    ...input.deps,
  }
  deps.rmSync(receiptPath, { force: true })

  let nsisReceiptRaw
  let nsisReceipt
  try {
    nsisReceiptRaw = deps.readFileSync(nsisReceiptPath)
    nsisReceipt = JSON.parse(nsisReceiptRaw.toString("utf8"))
  } catch {
    errors.push("nsis_receipt_read_failed")
    return { ok: false, errors, violations, receipt }
  }
  if (
    nsisReceipt?.schema !== "codevalanche.desktop.nsis-artifact-receipt@1"
    || !/^[a-f0-9]{40}$/u.test(String(nsisReceipt?.expectedHead || ""))
    || typeof nsisReceipt?.installer?.path !== "string"
    || !Number.isSafeInteger(nsisReceipt?.installer?.size)
    || nsisReceipt.installer.size < 0
    || !/^[a-f0-9]{64}$/u.test(String(nsisReceipt?.installer?.sha256 || ""))
  ) {
    errors.push("nsis_receipt_invalid")
    return { ok: false, errors, violations, receipt }
  }
  if (!pathsEqual(nsisReceipt.installer.path, expectedInstallerPath)) {
    errors.push("nsis_receipt_installer_path_mismatch")
    return { ok: false, errors, violations, receipt }
  }

  let installerBytes
  try {
    const installerStat = deps.lstatSync(expectedInstallerPath)
    if (!installerStat.isFile() || installerStat.isSymbolicLink()) {
      errors.push("expected_installer_not_regular_file")
      return { ok: false, errors, violations, receipt }
    }
    installerBytes = deps.readFileSync(expectedInstallerPath)
  } catch {
    errors.push("expected_installer_read_failed")
    return { ok: false, errors, violations, receipt }
  }

  const installerSha256 = createHash("sha256").update(installerBytes).digest("hex")
  const installerSha512 = createHash("sha512").update(installerBytes).digest("base64")
  if (
    installerBytes.length !== nsisReceipt.installer.size
    || installerSha256 !== nsisReceipt.installer.sha256
  ) {
    errors.push("expected_installer_nsis_binding_mismatch")
    return { ok: false, errors, violations, receipt }
  }

  const installerText = installerBytes.toString("latin1")
  for (const kind of scanCodevalancheAccountsArtifactText(installerText)) {
    violations.push({ file: expectedInstallerPath, kind })
  }
  for (const value of input.envSecretValues || []) {
    if (typeof value === "string" && value.length > 0 && installerText.includes(value)) {
      violations.push({ file: expectedInstallerPath, kind: "repo_env_value_leaked" })
      break
    }
  }
  if (violations.length > 0) return { ok: false, errors, violations, receipt }

  receipt = {
    schema: "codevalanche.accounts-artifact-scan-receipt@1",
    path: expectedInstallerPath,
    size: installerBytes.length,
    sha512: installerSha512,
    nsisReceipt: {
      path: nsisReceiptPath,
      sha256: createHash("sha256").update(nsisReceiptRaw).digest("hex"),
    },
  }
  deps.writeFileSync(receiptPath, `${JSON.stringify(receipt, null, 2)}\n`, "utf8")
  return { ok: true, errors, violations, receipt }
}

function pathsEqual(left, right) {
  const normalizedLeft = path.resolve(left).replace(/\\/gu, "/")
  const normalizedRight = path.resolve(right).replace(/\\/gu, "/")
  return process.platform === "win32"
    ? normalizedLeft.toLowerCase() === normalizedRight.toLowerCase()
    : normalizedLeft === normalizedRight
}

export function parseCodevalancheAccountsArtifactScannerArgs(argv) {
  const names = new Map([
    ["--root", "unpackedRoot"],
    ["--expected-installer", "expectedInstallerPath"],
    ["--nsis-receipt", "nsisReceiptPath"],
    ["--receipt", "receiptPath"],
    ["--payload", "payload"],
  ])
  const parsed = {}
  for (let index = 0; index < argv.length; index += 2) {
    const flag = argv[index]
    const value = argv[index + 1]
    const name = names.get(flag)
    if (!name) throw new Error("scanner_argument_unknown")
    if (typeof value !== "string" || value.length === 0 || value.startsWith("--")) {
      throw new Error("scanner_argument_value_invalid")
    }
    if (Object.hasOwn(parsed, name)) throw new Error("scanner_argument_duplicate")
    parsed[name] = value
  }
  if (!parsed.expectedInstallerPath) throw new Error("expected_installer_path_required")
  if (!parsed.nsisReceiptPath) throw new Error("nsis_receipt_path_required")
  if (!parsed.receiptPath) throw new Error("scan_receipt_path_required")
  // Checked last so the pre-existing "installer/receipt required" errors keep
  // firing first; the Tauri unpacked root has no compiled-in default any more.
  if (!parsed.unpackedRoot) throw new Error("unpacked_root_path_required")
  if (parsed.payload !== undefined && !["full", "runtime", "shell", "native"].includes(parsed.payload)) {
    throw new Error("scanner_argument_value_invalid")
  }
  return parsed
}

function main() {
  const args = parseCodevalancheAccountsArtifactScannerArgs(process.argv.slice(2))
  const unpackedRoot = path.resolve(args.unpackedRoot)
  const resolvedReceiptPath = path.resolve(args.receiptPath)
  if (!existsSync(unpackedRoot)) {
    rmSync(resolvedReceiptPath, { force: true })
    console.error(JSON.stringify({ ok: false, reason: "artifact_missing", unpackedRoot }))
    process.exit(2)
  }

  const relArtifact = (filePath) => path.relative(unpackedRoot, filePath)
  const envSecretValues = collectEnvSecretValues()
  const violations = []
  const errors = []

  // Installer scan — UNCHANGED across the cutover. Binds the finished NSIS
  // installer to its deterministic NSIS receipt and scans its bytes for secret
  // shapes and repo env leaks. The Tauri build emits the SAME
  // `codevalanche.desktop.nsis-artifact-receipt@1` receipt via
  // scripts/verify-codevalanche-desktop-nsis-artifact.mjs, so this assertion
  // carries over to the Tauri shell without a byte of change.
  const installerScan = scanCodevalancheAccountsExpectedInstaller({
    expectedInstallerPath: args.expectedInstallerPath,
    nsisReceiptPath: args.nsisReceiptPath,
    receiptPath: args.receiptPath,
    envSecretValues,
  })
  errors.push(...installerScan.errors)
  violations.push(...installerScan.violations)
  if (!installerScan.ok) {
    const result = {
      ok: false,
      scannedFiles: 1,
      unpackedRoot,
      expectedInstallerPath: path.resolve(args.expectedInstallerPath),
      envSecretValuesChecked: envSecretValues.length,
      receipt: null,
      errors,
      violations,
    }
    console.log(JSON.stringify(result, null, 2))
    process.exit(1)
  }

  const appBundleRoot = path.join(unpackedRoot, PACKAGED_APP_BUNDLE_RELATIVE)

  // Auth surface — the runtime-shared auth modules MUST ship at their packaged
  // path. This wires the shape resolver into the run so a MISSING auth module is
  // a hard failure. Under Electron the config was only ever swept in latently by
  // the generic text walk; naming its absence strengthens the gate without
  // weakening any existing check.
  const authSurface = resolveCodevalancheDesktopPackagedAuthSurface(unpackedRoot, args.payload)
  for (const name of authSurface.missing) {
    errors.push(`packaged_auth_module_missing:${name}`)
  }
  // Exactly ONE recognized auth-config location may ship — never both the current
  // spelling and the deleted-Electron one. Reuses the separator-agnostic,
  // ambiguity-refusing resolver against the real packaged locations.
  const authConfigEntries = [
    path.join("lib", "desktop", "runtime-shared", "creator-desktop-auth-config.json"),
    path.join("desktop", "electron", "creator-desktop-auth-config.json"),
  ]
    .filter((relative) => existsSync(path.join(appBundleRoot, relative)))
    .map((relative) => relative.replace(/\\/gu, "/"))
  if (authConfigEntries.length > 0 && resolveCodevalancheDesktopAuthConfigAsarEntry(authConfigEntries) === null) {
    errors.push("packaged_auth_config_ambiguous")
  }

  let scannedFiles = 1

  // 1. No env file may ship at all, whatever it contains (UNCHANGED assertion,
  //    retargeted to the Tauri unpacked root).
  for (const filePath of walkAllFiles(unpackedRoot)) {
    if (isForbiddenArtifactEnvFile(path.basename(filePath))) {
      violations.push({ file: relArtifact(filePath), kind: "env_file_present_in_artifact" })
    }
  }

  // 2. Secret + repo-env-leak scan over the packaged bytes.
  //
  // ELECTRON → TAURI SHAPE CHANGE (the only change to this scan): there is no
  // app.asar. The application bundle ships as a PLAIN tree at resources/app/**.
  // The Electron scan reached app code by reading the asar as one concatenated
  // buffer (every extension) plus extracting each text entry; the Tauri
  // equivalent is a direct raw-byte read of every file under resources/app.
  // Coverage is preserved exactly — every extension is read, so .ts/.md/.sh/.ps1
  // source that TEXT_EXTENSIONS omits is still scanned, now with the per-file
  // path attribution the asar blob could not give.
  const rawBuffers = []
  const appBundlePrefix = appBundleRoot + path.sep
  if (existsSync(appBundleRoot)) {
    for (const filePath of walkAllFiles(appBundleRoot)) {
      rawBuffers.push({ name: relArtifact(filePath), content: readFileSync(filePath) })
    }
  }
  // The rest of the unpacked tree (runtime, native, runtime-packs, licenses):
  // text-extension files only — exactly the Electron walkTextFiles(win-unpacked)
  // coverage. resources/app is skipped here; it was read in full just above.
  for (const filePath of walkTextFiles(unpackedRoot)) {
    if (filePath === appBundleRoot || filePath.startsWith(appBundlePrefix)) continue
    rawBuffers.push({ name: relArtifact(filePath), content: readFileSync(filePath) })
  }

  for (const { name, content } of rawBuffers) {
    scannedFiles += 1
    const text = content.toString("latin1")
    for (const kind of scanCodevalancheAccountsArtifactText(text)) {
      violations.push({ file: name, kind })
    }
    for (const value of envSecretValues) {
      if (text.includes(value)) {
        // Report the leak, never the leaked bytes.
        violations.push({ file: name, kind: "repo_env_value_leaked" })
        break
      }
    }
  }

  const ok = errors.length === 0 && violations.length === 0
  const result = {
    ok,
    scannedFiles,
    unpackedRoot,
    expectedInstallerPath: installerScan.receipt.path,
    authSurface: {
      runtimeSharedDir: authSurface.runtimeSharedDir,
      present: authSurface.present,
      missing: authSurface.missing,
    },
    envSecretValuesChecked: envSecretValues.length,
    receipt: ok ? installerScan.receipt : null,
    errors,
    violations,
  }
  if (!ok) rmSync(resolvedReceiptPath, { force: true })
  console.log(JSON.stringify(result, null, 2))
  process.exit(ok ? 0 : 1)
}

// Importable for tests; only the CLI invocation exits the process.
const invokedDirectly = typeof process.argv[1] === "string"
  && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)
if (invokedDirectly) {
  main()
}
