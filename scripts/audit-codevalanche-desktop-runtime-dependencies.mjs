import { getEnvironment } from '../lib/config/environment.ts'
import { spawnSync } from "node:child_process"
import { createHash } from "node:crypto"
import { lstatSync, readFileSync, realpathSync } from "node:fs"
import path from "node:path"
import { fileURLToPath, pathToFileURL } from "node:url"

import semver from "semver"

const repositoryRoot = fileURLToPath(new URL("..", import.meta.url))
const DEFAULT_MINIMUM_NEXT_VERSION = "16.3.6"
const MAX_DIAGNOSTIC_LENGTH = 600
const REQUIRED_VULNERABILITY_KEYS = Object.freeze([
  "info",
  "low",
  "moderate",
  "high",
  "critical",
  "total",
])

export function sanitizeRuntimeAuditDiagnostic(value) {
  return String(value || "runtime audit failed")
    .replace(/\b(Authorization\s*:\s*[^\s:;,]+\s+)[^\r\n]+/giu, "$1[REDACTED]")
    .replace(/\b(Bearer\s+)[^\s,;]+/giu, "$1[REDACTED]")
    .replace(/\b((?:Set-)?Cookie\s*:\s*)[^\r\n]+/giu, "$1[REDACTED]")
    .replace(/\b((?:session|refresh_token|access_token|id_token|auth|token|secret|key|password)=)[^;\s]+/giu, "$1[REDACTED]")
    .replace(/\b([A-Z0-9_]*(?:TOKEN|SECRET|KEY|PASSWORD))\s*=\s*[^\s,;]+/giu, "$1=[REDACTED]")
    .replace(/([?&](?:token|key|secret|password|credential|code|state)=)[^&#\s]+/giu, "$1[REDACTED]")
    .replace(/\b([a-z][a-z0-9+.-]*:\/\/)[^\s/@]+(?::[^\s/@]*)?@/giu, "$1[REDACTED]@")
    .replace(/\b(?:sk-[A-Za-z0-9_-]{8,}|gh[pousr]_[A-Za-z0-9]{20,}|github_pat_[A-Za-z0-9_-]{8,})\b/gu, "[REDACTED]")
    .replace(/[\r\n\t]+/gu, " ")
    .trim()
    .slice(0, MAX_DIAGNOSTIC_LENGTH)
}

export function evaluateRuntimeDependencyAudit(input) {
  const minimumNextVersion = input.minimumNextVersion || DEFAULT_MINIMUM_NEXT_VERSION
  let report
  try {
    report = JSON.parse(String(input.stdout || ""))
  } catch {
    if (input.exitCode !== 0) return auditCommandFailure(input.stderr)
    return {
      ok: false,
      code: "audit_output_invalid",
      message: "Runtime dependency audit returned invalid JSON.",
    }
  }

  const vulnerabilities = report?.metadata?.vulnerabilities
  if (!isCompleteVulnerabilityMetadata(vulnerabilities)) {
    if (input.exitCode !== 0) return auditCommandFailure(input.stderr)
    return {
      ok: false,
      code: "audit_metadata_invalid",
      message: "Runtime dependency audit metadata is incomplete.",
    }
  }

  const blockingCount = vulnerabilities.moderate + vulnerabilities.high + vulnerabilities.critical
  if (blockingCount > 0) {
    return {
      ok: false,
      code: "runtime_vulnerabilities_found",
      message: `Runtime dependency audit found ${blockingCount} blocking vulnerabilities.`,
    }
  }

  if (input.exitCode !== 0) return auditCommandFailure(input.stderr)

  if (
    typeof input.lockfileNextVersion !== "string"
    || !semver.valid(input.lockfileNextVersion)
    || !semver.valid(minimumNextVersion)
    || semver.lt(input.lockfileNextVersion, minimumNextVersion)
  ) {
    return {
      ok: false,
      code: "next_security_floor_not_met",
      message: `Next.js runtime must resolve to at least ${minimumNextVersion}.`,
    }
  }

  return { ok: true, metadata: report.metadata }
}

export function buildRuntimeDependencyAuditReceipt(result, input) {
  const lockfileBytes = Buffer.isBuffer(input.lockfileBytes)
    ? input.lockfileBytes
    : Buffer.from(input.lockfileBytes || "")
  return {
    schema: "codevalanche.desktop.runtime-dependency-audit@1",
    generatedAt: input.generatedAt,
    sourceCommit: input.sourceCommit,
    lockfileSha256: createHash("sha256").update(lockfileBytes).digest("hex"),
    ...result,
  }
}

export function runRuntimeDependencyAudit(deps = {}) {
  const read = deps.readFileSyncImpl || readFileSync
  const run = deps.spawnSyncImpl || spawnSync
  const resolveNpmCli = deps.resolveNpmCliPathImpl || resolveNpmCliPath
  let lockfileNextVersion = null
  try {
    const lockfile = JSON.parse(read(path.join(repositoryRoot, "package-lock.json"), "utf8"))
    lockfileNextVersion = lockfile?.packages?.["node_modules/next"]?.version || null
  } catch {
    return {
      ok: false,
      code: "next_security_floor_not_met",
      message: `Next.js runtime must resolve to at least ${DEFAULT_MINIMUM_NEXT_VERSION}.`,
    }
  }

  let npmCliPath
  try {
    npmCliPath = resolveNpmCli()
  } catch {
    return {
      ok: false,
      code: "npm_cli_unavailable",
      message: "Runtime dependency audit could not resolve npm-cli.js.",
    }
  }

  let result
  try {
    result = run(
      process.execPath,
      // npm exits nonzero for ANY finding unless told the level; the policy above blocks moderate and up,
      // so a low-only report must exit 0 and a nonzero exit stays a real command failure.
      [npmCliPath, "audit", "--omit=dev", "--audit-level=moderate", "--json"],
      {
        cwd: repositoryRoot,
        shell: false,
        encoding: "utf8",
        windowsHide: true,
      },
    )
  } catch {
    return auditCommandFailure("")
  }

  if (result?.error || result?.signal) {
    return auditCommandFailure(toText(result?.stderr))
  }

  return evaluateRuntimeDependencyAudit({
    exitCode: typeof result?.status === "number" ? result.status : null,
    stdout: toText(result?.stdout),
    stderr: toText(result?.stderr),
    lockfileNextVersion,
  })
}

export function resolveNpmCliPath(input = {}) {
  const env = input.env || getEnvironment()
  const execPath = input.execPath || process.execPath
  const inspect = input.lstatSyncImpl || lstatSync
  const canonicalize = input.realpathSyncImpl || realpathSync.native
  const executableRoot = path.dirname(execPath)

  const fromEnvironment = validateNpmCliFile(env.npm_execpath, {
    inspect,
    canonicalize,
    containedRoot: executableRoot,
  })
  if (fromEnvironment) return fromEnvironment

  const fallback = path.join(executableRoot, "node_modules", "npm", "bin", "npm-cli.js")
  const containedFallback = validateNpmCliFile(fallback, {
    inspect,
    canonicalize,
    containedRoot: executableRoot,
  })
  if (containedFallback) return containedFallback

  if (path.basename(executableRoot) === "bin") {
    const installationRoot = path.dirname(executableRoot)
    const unixFallback = validateNpmCliFile(
      path.join(installationRoot, "lib", "node_modules", "npm", "bin", "npm-cli.js"),
      { inspect, canonicalize, containedRoot: installationRoot },
    )
    if (unixFallback) return unixFallback
  }

  throw Object.assign(new Error("npm_cli_unavailable"), { code: "npm_cli_unavailable" })
}

function validateNpmCliFile(candidate, deps) {
  if (
    typeof candidate !== "string"
    || !path.isAbsolute(candidate)
    || path.basename(candidate).toLowerCase() !== "npm-cli.js"
  ) return null

  try {
    const lexical = path.resolve(candidate)
    const before = deps.inspect(lexical)
    if (before.isSymbolicLink() || !before.isFile()) return null
    const canonical = deps.canonicalize(lexical)
    const after = deps.inspect(canonical)
    if (after.isSymbolicLink() || !after.isFile()) return null

    if (deps.containedRoot) {
      const canonicalRoot = deps.canonicalize(path.resolve(deps.containedRoot))
      const relative = path.relative(canonicalRoot, canonical)
      if (
        relative === ".."
        || relative.startsWith(`..${path.sep}`)
        || path.isAbsolute(relative)
      ) return null
    }
    return canonical
  } catch {
    return null
  }
}

function auditCommandFailure(stderr) {
  const diagnostic = sanitizeRuntimeAuditDiagnostic(stderr)
  return {
    ok: false,
    code: "audit_command_failed",
    message: `Runtime dependency audit command failed: ${diagnostic}`,
  }
}

function isCompleteVulnerabilityMetadata(value) {
  if (!value || typeof value !== "object" || Array.isArray(value)) return false
  if (!REQUIRED_VULNERABILITY_KEYS.every((key) => Number.isInteger(value[key]) && value[key] >= 0)) {
    return false
  }
  return value.total === value.info + value.low + value.moderate + value.high + value.critical
}

function toText(value) {
  if (typeof value === "string") return value
  if (Buffer.isBuffer(value)) return value.toString("utf8")
  return ""
}

async function main() {
  const result = runRuntimeDependencyAudit()
  process.stdout.write(`${JSON.stringify(runtimeDependencyAuditReceipt(result))}\n`)
  if (!result.ok) process.exitCode = 1
}

function runtimeDependencyAuditReceipt(result) {
  let lockfileBytes = Buffer.alloc(0)
  try {
    lockfileBytes = readFileSync(path.join(repositoryRoot, "package-lock.json"))
  } catch {
    // Empty bytes cannot match the verifier's lockfile digest, so this receipt
    // remains useful diagnostic evidence without becoming release evidence.
  }
  const sourceCommitResult = spawnSync("git", ["rev-parse", "HEAD"], {
    cwd: repositoryRoot,
    encoding: "utf8",
    windowsHide: true,
  })
  return buildRuntimeDependencyAuditReceipt(result, {
    generatedAt: new Date().toISOString(),
    sourceCommit: sourceCommitResult.status === 0 ? sourceCommitResult.stdout.trim() : null,
    lockfileBytes,
  })
}

const isMain = process.argv[1]
  && pathToFileURL(path.resolve(process.argv[1])).href === import.meta.url
if (isMain) {
  main().catch(() => {
    process.stdout.write(`${JSON.stringify(runtimeDependencyAuditReceipt({
      ok: false,
      code: "audit_unhandled_failure",
      message: "Runtime dependency audit failed unexpectedly.",
    }))}\n`)
    process.exitCode = 1
  })
}
