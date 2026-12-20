// The harness-manifest robot's decisions, as pure functions plus a thin CLI for
// scripts/harness-manifest/README.md:
//   plan     (qualify job, no secrets): read the published pair, ask npm for the Codex
//            `latest`, and list it only when newer than what clients hold.
//   assemble (sign-publish job): turn a QUALIFIED Codex receipt into the --codex-pack
//            input build.mjs consumes, carry the npm pins unchanged, allocate the
//            revision, and decide whether anything is worth signing.
// The qualify job executes the very package it grades, so assemble re-checks the
// receipt and the npm registry signature over the Codex archive.
// The application updates no npm-installed CLI any more: the npmPins section the
// manifest format requires is carried as published (or as compiled), never discovered.
import fs from "node:fs"
import path from "node:path"
import crypto from "node:crypto"
import { fileURLToPath, pathToFileURL } from "node:url"
import {
  CODEVALANCHE_HARNESS_MANIFEST_MAX_BYTES, CODEVALANCHE_HARNESS_MANIFEST_SIGNATURE_MAX_BYTES, CODEVALANCHE_HARNESS_MANIFEST_TRUSTED_KEYS_FILE,
  CODEVALANCHE_HARNESS_MANIFEST_URL, compareCodevalancheHarnessVersions, parseCodevalancheHarnessManifest,
  parseCodevalancheHarnessManifestTrustedKeys, resolveCodevalancheHarnessCodexPackSource, verifyCodevalancheHarnessManifestSignatureWithTrustedKeys,
} from "../../lib/desktop/codevalancheDesktopHarnessManifest.ts"
import { listCodevalancheRuntimePackSources } from "../../lib/ai/runtimePackSources.ts"

const repoRoot = fileURLToPath(new URL("../..", import.meta.url))
const DAY_MS = 86_400_000
export const HARNESS_ROBOT_RESIGN_INTERVAL_MS = 7 * DAY_MS
export const HARNESS_ROBOT_EXPIRY_MS = 60 * DAY_MS
const CODEX_PACKAGE = "@openai/codex"
const stable = /^(0|[1-9]\d*)\.(0|[1-9]\d*)\.(0|[1-9]\d*)$/u
const record = (value) => !!value && typeof value === "object" && !Array.isArray(value)
const closed = (value, names) => record(value) && Object.keys(value).length === names.length && names.every((name) => Object.hasOwn(value, name))
const fail = (code) => { throw new Error(`harness_robot_${code}`) }
const newer = (candidate, current) => typeof candidate === "string" && stable.test(candidate)
  && (current === undefined || compareCodevalancheHarnessVersions(candidate, current) > 0)

/** The next manifest revision: one above the published pair, or 1 when nothing is published. */
export function allocateHarnessManifestRevision(publishedRevision) {
  if (publishedRevision === null) return 1
  if (!Number.isSafeInteger(publishedRevision) || publishedRevision < 1 || publishedRevision >= Number.MAX_SAFE_INTEGER) fail("revision_invalid")
  return publishedRevision + 1
}

/** Clients stop activating an expired pair, so the robot re-signs the same pins at a higher
 * revision once a week; with a 60-day expiry a pair never has less than 53 days left. */
export function harnessManifestResignDue(published, nowMs) {
  if (!Number.isSafeInteger(nowMs)) fail("clock_invalid")
  if (published === null) return { due: true, reason: "nothing-published" }
  if (nowMs - Date.parse(published.generatedAt) >= HARNESS_ROBOT_RESIGN_INTERVAL_MS) return { due: true, reason: "weekly" }
  // An owner-signed pair may carry a shorter expiry than the robot's own.
  if (Date.parse(published.expiresAt) - nowMs < HARNESS_ROBOT_EXPIRY_MS - HARNESS_ROBOT_RESIGN_INTERVAL_MS) return { due: true, reason: "expiry-window" }
  return { due: false, reason: null }
}

/** What clients hold: the published pair, else the pins and Codex floor compiled into the application. */
function currentHarnessPins(published, baseline) {
  const npmPins = published?.npmPins ?? baseline.npmPins
  const codexPack = published?.codexPack ?? null
  return {
    npmPins, codexPack,
    codex: codexPack ? { cliVersion: codexPack.cliVersion, packRevision: JSON.parse(codexPack.descriptor).packRevision, minAppVersion: codexPack.minAppVersion } : baseline.codex,
  }
}

export function readHarnessRobotBaseline(repo = repoRoot) {
  const npmPins = JSON.parse(fs.readFileSync(path.join(repo, "desktop/native/rust/codevalanche-cli-update/qualified-cli-pins.json"), "utf8"))
  const source = listCodevalancheRuntimePackSources().find((row) => row.packId === "codex-cli-win32-x64")
  const floor = JSON.parse(fs.readFileSync(path.join(repo, "desktop/runtime-packs", source.descriptorFile), "utf8"))
  return { npmPins, codex: { cliVersion: floor.engineVersion, packRevision: floor.packRevision } }
}

/** Discovery: only a Codex `latest` strictly newer than the pack clients hold is worth qualifying. */
export function planHarnessManifestRobotRun({ published, baseline, latest, nowMs }) {
  const current = currentHarnessPins(published, baseline), candidates = []
  // A different descriptor at a pack revision clients already run is a fork, so a new Codex pack takes the next one.
  if (newer(latest[CODEX_PACKAGE], current.codex.cliVersion)) {
    candidates.push({ kind: "codex", cliId: "codex", packageName: CODEX_PACKAGE, version: latest[CODEX_PACKAGE], packRevision: current.codex.packRevision + 1 })
  }
  const resign = harnessManifestResignDue(published, nowMs), publishedRevision = published?.revision ?? null
  return { schema: "codevalanche.harness-manifest-robot-plan@1", publishedRevision, nextRevision: allocateHarnessManifestRevision(publishedRevision),
    resign, candidates, work: candidates.length > 0 || resign.due }
}

/** The npm registry key the application compiles for Codex packs; npm signs every package with it. */
export function compiledNpmRegistryKey() {
  const { publisher } = listCodevalancheRuntimePackSources().find((row) => row.packId === "codex-cli-win32-x64")
  return { keyId: publisher.npmKeyId, spki: publisher.npmPublicKeySpki }
}

function npmRegistrySignatureValid(npmKey, message, signature) {
  try {
    const key = crypto.createPublicKey({ key: Buffer.from(npmKey.spki, "base64"), type: "spki", format: "der" })
    return typeof signature === "string" && crypto.verify("sha256", Buffer.from(message), key, Buffer.from(signature, "base64"))
  } catch { return false }
}

/** qualify-codex-pack.mjs output: registry signature, archive SHA-512, Authenticode and the empty-profile
 * protocol canary all passed. It always reports lotDComplete:false (no account turns are asserted);
 * the robot publishes on this automated grade, so lotDComplete is recorded, not required. */
export function validateCodexQualification({ codexPack, qualification }, npmKey) {
  const invalid = () => fail("codex_receipt_invalid")
  if (!closed(qualification, ["schema", "version", "packRevision", "archive", "downloaded", "npmSignatureVerified", "authenticodeVerified", "payloadMembersVerified",
    "protocolCanary", "descriptorSha256", "executableSha256", "accountEntitlementObserved", "lotDComplete", "disk"])
      || qualification.schema !== "codevalanche.codex-pack-qualification@1" || qualification.npmSignatureVerified !== true || qualification.authenticodeVerified !== true
      || qualification.protocolCanary !== "passed" || !Number.isSafeInteger(qualification.payloadMembersVerified) || qualification.payloadMembersVerified < 1
      || typeof qualification.version !== "string" || !stable.test(qualification.version)) invalid()
  if (!record(codexPack) || codexPack.minAppVersion !== undefined || codexPack.cliVersion !== qualification.version || !resolveCodevalancheHarnessCodexPackSource(codexPack)
      || codexPack.descriptorSha256 !== qualification.descriptorSha256 || codexPack.executableSha256 !== qualification.executableSha256
      || JSON.parse(codexPack.descriptor).packRevision !== qualification.packRevision) invalid()
  if (!npmRegistrySignatureValid(npmKey, `${CODEX_PACKAGE}@${codexPack.publisher.version}:sha512-${codexPack.archive.sha512}`, codexPack.publisher.npmSignature)) fail("registry_signature_invalid")
  return { version: codexPack.cliVersion, packRevision: qualification.packRevision, codexPack }
}

/** Receipts -> build.mjs inputs. The npm pins are carried as they are; a qualified Codex pack
 * replaces the published one only when newer. */
export function assembleHarnessManifestInputs({ published, baseline, codex = null, npmKey, nowMs, runLabel }) {
  if (!Number.isSafeInteger(nowMs)) fail("clock_invalid")
  if (typeof runLabel !== "string" || !/^[A-Za-z0-9 .#-]{1,80}$/u.test(runLabel)) fail("run_label_invalid")
  const current = currentHarnessPins(published, baseline), generatedAt = new Date(nowMs).toISOString()
  const changes = [], skipped = []
  let codexPack = current.codexPack
  if (codex) {
    const qualified = validateCodexQualification(codex, npmKey)
    if (!newer(qualified.version, current.codex.cliVersion) || qualified.packRevision <= current.codex.packRevision) {
      skipped.push({ packageSpec: `${CODEX_PACKAGE}@${qualified.version}`, reason: "not-newer" })
    } else {
      codexPack = { ...qualified.codexPack, ...(current.codex.minAppVersion ? { minAppVersion: current.codex.minAppVersion } : {}) }
      changes.push({ packageName: CODEX_PACKAGE, from: current.codex.cliVersion, to: qualified.version })
    }
  }
  const resign = harnessManifestResignDue(published, nowMs)
  return {
    schema: "codevalanche.harness-manifest-robot-decision@1",
    publish: changes.length > 0 || resign.due, reason: changes.length > 0 ? "qualified" : resign.reason,
    revision: allocateHarnessManifestRevision(published?.revision ?? null), generatedAt, expiresAt: new Date(nowMs + HARNESS_ROBOT_EXPIRY_MS).toISOString(),
    npmPins: current.npmPins,
    codexPack, changes, skipped,
  }
}

async function fetchOptionalText(url, maxBytes, fetchImpl) {
  const response = await fetchImpl(url, { method: "GET", redirect: "follow", credentials: "omit", signal: AbortSignal.timeout(30_000) })
  if (response.status === 404) return null
  if (!response.ok || !response.body) fail("fetch_failed")
  const reader = response.body.getReader(), chunks = []
  let size = 0
  for (;;) {
    const { done, value } = await reader.read()
    if (done) break
    size += value.byteLength
    if (size > maxBytes) { await reader.cancel(); fail("response_too_large") }
    chunks.push(value)
  }
  return new TextDecoder("utf-8", { fatal: true }).decode(Buffer.concat(chunks))
}

/** The pair clients would fetch, verified against the listed keys. Expiry is ignored on purpose:
 * an expired pair still fixes the revision floor and the pins to carry. */
export async function readPublishedHarnessManifest({ fetchImpl = fetch, trustedKeyPems }) {
  const [bytes, signature] = await Promise.all([
    fetchOptionalText(CODEVALANCHE_HARNESS_MANIFEST_URL, CODEVALANCHE_HARNESS_MANIFEST_MAX_BYTES, fetchImpl),
    fetchOptionalText(`${CODEVALANCHE_HARNESS_MANIFEST_URL}.sig`, CODEVALANCHE_HARNESS_MANIFEST_SIGNATURE_MAX_BYTES, fetchImpl),
  ])
  if (bytes === null && signature === null) return null
  if (bytes === null || signature === null) fail("published_pair_incomplete")
  if (!verifyCodevalancheHarnessManifestSignatureWithTrustedKeys(bytes, signature, trustedKeyPems)) throw new Error("harness_manifest_signature_invalid")
  const result = parseCodevalancheHarnessManifest(bytes)
  if (!result.ok) throw new Error(result.code ?? "harness_manifest_invalid")
  return result.manifest
}

/** Only these names are read; anything else the qualify job uploaded is ignored. */
export function readHarnessRobotReceipts(directory) {
  const read = (relative) => {
    const file = path.join(directory, relative)
    if (!fs.existsSync(file)) return undefined
    const metadata = fs.lstatSync(file)
    if (!metadata.isFile() || metadata.size > 4_000_000) fail("receipt_file_invalid")
    return JSON.parse(new TextDecoder("utf-8", { fatal: true }).decode(fs.readFileSync(file)))
  }
  const codexPack = read(path.join("codex", "codexPack.json")), qualification = read(path.join("codex", "QUALIFICATION.json"))
  if ((codexPack === undefined) !== (qualification === undefined)) fail("codex_receipt_incomplete")
  return { codex: codexPack === undefined ? null : { codexPack, qualification } }
}

const safeCode = (error) => error instanceof Error && /^[a-z][a-z0-9_:-]{0,95}$/u.test(error.message) ? error.message : "unexpected_error"

async function fetchNpmLatestVersions(fetchImpl = fetch) {
  const latest = {}, errors = []
  for (const packageName of [CODEX_PACKAGE]) {
    try {
      const text = await fetchOptionalText(`https://registry.npmjs.org/-/package/${packageName.replace("/", "%2f")}/dist-tags`, 65_536, fetchImpl)
      const tags = text === null ? null : JSON.parse(text)
      if (!record(tags) || typeof tags.latest !== "string") fail("dist_tags_invalid")
      latest[packageName] = tags.latest
    } catch (error) { errors.push({ packageName, code: safeCode(error) }) }
  }
  return { latest, errors }
}

async function main(argv) {
  const [command, ...rest] = argv, options = {}
  const allowed = { plan: ["--out"], assemble: ["--receipts", "--out-dir", "--run-id"] }[command]
  const usage = "Usage: assemble-pins.mjs plan --out plan.json | assemble --receipts DIR --out-dir DIR [--run-id N]"
  if (!allowed) throw new Error(usage)
  for (let index = 0; index < rest.length; index += 2) {
    if (!allowed.includes(rest[index]) || !rest[index + 1] || Object.hasOwn(options, rest[index])) throw new Error(usage)
    options[rest[index]] = rest[index + 1]
  }
  if (command === "plan" ? !options["--out"] : !options["--receipts"] || !options["--out-dir"] || options["--run-id"] !== undefined && !/^\d{1,20}$/u.test(options["--run-id"])) {
    throw new Error(usage)
  }
  const trustedKeyPems = parseCodevalancheHarnessManifestTrustedKeys(fs.readFileSync(path.join(repoRoot, "desktop/runtime-packs", CODEVALANCHE_HARNESS_MANIFEST_TRUSTED_KEYS_FILE), "utf8"))
    .map((key) => key.publicKeyPem)
  const published = await readPublishedHarnessManifest({ trustedKeyPems }), baseline = readHarnessRobotBaseline(), nowMs = Date.now()
  const writeJson = (file, value) => { fs.mkdirSync(path.dirname(file), { recursive: true }); fs.writeFileSync(file, `${JSON.stringify(value, null, 2)}\n`) }
  if (command === "plan") {
    const discovery = await fetchNpmLatestVersions()
    const plan = { ...planHarnessManifestRobotRun({ published, baseline, latest: discovery.latest, nowMs }), latest: discovery.latest, discoveryErrors: discovery.errors }
    writeJson(path.resolve(options["--out"]), plan)
    process.stdout.write(`${JSON.stringify(plan)}\n`)
    return
  }
  const receipts = readHarnessRobotReceipts(path.resolve(options["--receipts"]))
  const decision = assembleHarnessManifestInputs({ published, baseline, ...receipts, npmKey: compiledNpmRegistryKey(), nowMs,
    runLabel: options["--run-id"] ? `GitHub Actions run ${options["--run-id"]}` : "local run" })
  const out = path.resolve(options["--out-dir"]), { npmPins, codexPack, ...summary } = decision
  writeJson(path.join(out, "npm-pins.json"), npmPins)
  if (codexPack) writeJson(path.join(out, "codex-pack.json"), codexPack)
  writeJson(path.join(out, "decision.json"), summary)
  process.stdout.write(`${JSON.stringify(summary)}\n`)
}

if (process.argv[1] && pathToFileURL(path.resolve(process.argv[1])).href === import.meta.url) {
  main(process.argv.slice(2)).catch((error) => {
    process.stderr.write(`${error instanceof Error && error.message.startsWith("Usage:") ? error.message : safeCode(error)}\n`)
    process.exitCode = 1
  })
}
