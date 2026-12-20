import { isDeepStrictEqual } from "node:util"
import { mkdirSync, readFileSync, writeFileSync } from "node:fs"
import path from "node:path"
import { fileURLToPath } from "node:url"
import { resolveCodevalancheDesktopBuildChannel } from "./codevalanche-desktop-tauri-release-binding.mjs"
import { collectCodevalancheDesktopSourceIdentity } from "./codevalanche-desktop-source-identity.mjs"
import { composeCodevalancheDesktopArtifactVersion } from "./codevalanche-desktop-version.mjs"
const repoRoot = fileURLToPath(new URL("..", import.meta.url))
const packageJson = JSON.parse(readFileSync(path.join(repoRoot, "package.json"), "utf8"))
// Generated build metadata lives beside the Tauri shell since the 2026-08-30
// Electron deletion (untracked; desktop/src-tauri/build-info/ is gitignored).
const outputPath =
  process.env.CODEVALANCHE_DESKTOP_BUILD_INFO_PATH ||
  path.join(repoRoot, "desktop", "src-tauri", "build-info", "creator-desktop-build-info.json")
const version = normalizeVersion(process.env.CODEVALANCHE_DESKTOP_CURRENT_VERSION || packageJson.version || "0.1.0")
const buildLabel = normalizeBuildLabel(process.env.CODEVALANCHE_DESKTOP_BUILD_LABEL || "")
const sourceIdentity = collectCodevalancheDesktopSourceIdentity(repoRoot, { declaredCommit: process.env.CODEVALANCHE_DESKTOP_COMMIT || null })
const commit = sourceIdentity.git.commit || "unknown"
const channel = resolveCodevalancheDesktopBuildChannel(process.env)
const signed = process.env.CODEVALANCHE_DESKTOP_SIGNED_BUILD === "1"
const publish = process.env.CODEVALANCHE_DESKTOP_PUBLISH_BUILD === "1"
const rawSupervisor = process.env.CODEVALANCHE_DESKTOP_PROCESS_SUPERVISOR_BUILD_BINDING
const freshlyStaged = process.argv.includes("--staged-supervisor")
if (process.argv.includes("--rehearsal") && (rawSupervisor || freshlyStaged)) {
  throw new Error("process_supervisor_rehearsal_binding_forbidden")
}
let processSupervisor = readProcessSupervisorBuildBinding(rawSupervisor, commit)
if (freshlyStaged) {
  const { readStagedDevSupervisorBinding } = await import("./prepare-codevalanche-process-supervisor-package.mjs")
  const staged = readStagedDevSupervisorBinding(repoRoot, commit)
  if (rawSupervisor && !isDeepStrictEqual(processSupervisor, staged)) {
    throw new Error("process_supervisor_build_binding_mismatch")
  }
  processSupervisor = staged
}

const buildInfo = {
  appName: process.env.CODEVALANCHE_DESKTOP_APP_NAME || "Codevalanche",
  version,
  buildLabel: buildLabel || null,
  artifactVersion: composeCodevalancheDesktopArtifactVersion(version, buildLabel),
  commit,
  channel,
  signed,
  publish,
  generatedAt: new Date().toISOString(),
  source: "local-build",
  processSupervisor,
  sourceIdentity,
}

mkdirSync(path.dirname(outputPath), { recursive: true })
writeFileSync(outputPath, `${JSON.stringify(buildInfo, null, 2)}\n`, "utf8")
console.log(`[build-info] Wrote ${outputPath}`)

function normalizeVersion(version) {
  return String(version || "0.0.0").trim().replace(/^v/i, "") || "0.0.0"
}

function normalizeBuildLabel(value) {
  const normalized = String(value || "")
    .trim()
    .replace(/^v/i, "")
    .replace(/[^0-9A-Za-z._-]+/g, "-")
    .replace(/^-+|-+$/g, "")
  return normalized
}

function readProcessSupervisorBuildBinding(raw, expectedGitSha) {
  if (raw === undefined || raw === "") {
    return {
      schema: "codevalanche.process-supervisor.build-binding@1",
      available: false,
      gitSha: expectedGitSha,
      manifestSha256: null,
      sourceSha256: null,
      helperSha256: null,
      evidenceReceiptSha256: null,
      signatureStatus: "unavailable",
      signerSubjectSha256: null,
      signerThumbprintSha256: null,
    }
  }
  let value
  try {
    value = JSON.parse(raw)
  } catch {
    throw new Error("process_supervisor_build_binding_invalid")
  }
  const baseKeys = [
    "available", "evidenceReceiptSha256", "gitSha", "helperSha256", "manifestSha256",
    "schema", "signatureStatus", "signerSubjectSha256", "signerThumbprintSha256", "sourceSha256",
  ]
  const isV2 = value?.schema === "codevalanche.process-supervisor.build-binding@2"
  const keys = isV2 ? [...baseKeys, "fallback", "implementation"] : baseKeys
  const sha256 = /^[0-9a-f]{64}$/u
  if (
    !value
    || typeof value !== "object"
    || Array.isArray(value)
    || JSON.stringify(Object.keys(value).sort()) !== JSON.stringify(keys.sort())
    || (!isV2 && value.schema !== "codevalanche.process-supervisor.build-binding@1")
    || value.gitSha !== expectedGitSha
    || !/^[0-9a-f]{40}$/u.test(value.gitSha)
    || typeof value.available !== "boolean"
    || !sha256.test(value.manifestSha256)
    || !sha256.test(value.sourceSha256)
  ) throw new Error("process_supervisor_build_binding_invalid")
  if (isV2 && (
    value.available !== true
    || value.implementation !== "native_rust"
    || value.fallback !== null
  )) throw new Error("process_supervisor_build_binding_invalid")
  if (value.available === true) {
    if (
      !sha256.test(value.helperSha256)
      || !sha256.test(value.evidenceReceiptSha256)
      || !["unsigned_ci", "valid"].includes(value.signatureStatus)
    ) throw new Error("process_supervisor_build_binding_invalid")
    if (value.signatureStatus === "valid") {
      if (!sha256.test(value.signerSubjectSha256) || !sha256.test(value.signerThumbprintSha256)) {
        throw new Error("process_supervisor_build_binding_invalid")
      }
    } else if (value.signerSubjectSha256 !== null || value.signerThumbprintSha256 !== null) {
      throw new Error("process_supervisor_build_binding_invalid")
    }
  } else if (
    value.helperSha256 !== null
    || value.evidenceReceiptSha256 !== null
    || value.signatureStatus !== "unavailable"
    || value.signerSubjectSha256 !== null
    || value.signerThumbprintSha256 !== null
  ) throw new Error("process_supervisor_build_binding_invalid")
  return value
}
