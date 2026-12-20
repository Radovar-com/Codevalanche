/**
 * Checkpoints around the canonical gate's real phase producer. This is not a
 * release engine: selection, execution and verdict still belong to that gate.
 * Source/command identity and terminal test evidence use the existing owner.
 */
import { createHash, randomUUID } from "node:crypto"
import { closeSync, existsSync, lstatSync, mkdirSync, openSync, readFileSync, readdirSync, realpathSync, renameSync, statSync, writeFileSync, writeSync } from "node:fs"
import path from "node:path"
import { fileURLToPath } from "node:url"
import {
  assertFullTestRunReceipt, collectTestRunSource, parseTapCounters, recordTestExecution, testRunSourceStability, validateTestRunReceipt,
} from "../super-regression/lib/exec.mjs"
import { parseTestSummary } from "../canonical-gate-lib.mjs"

const SCHEMA = "codevalanche.canonical-phase-checkpoint@1"
const sha256 = bytes => createHash("sha256").update(bytes).digest("hex")
const CLEAN = sha256("")
// Same ceilings as production-readiness-internal.mjs. These restrict cache
// reuse only; no checkpoint grants build/install/release authority.
const MAX_AGE = 24 * 60 * 60 * 1000
const SKEW = 5 * 60 * 1000
const MAX_LOG = 32 * 1024 * 1024
const MAX_JSON = 8 * 1024 * 1024
const OWNER_INPUTS = [
  fileURLToPath(import.meta.url),
  fileURLToPath(new URL("../super-regression/lib/exec.mjs", import.meta.url)),
  fileURLToPath(new URL("../canonical-gate-lib.mjs", import.meta.url)),
]
const VERIFICATION_INPUTS = [
  "scripts/testing/doar-schimbarea.mjs",
  "scripts/testing/verification-suites.json",
  "scripts/testing/verification-suites.mjs",
]
function inside(root, file) {
  const relative = path.relative(root, file)
  return relative !== ".." && !relative.startsWith(".." + path.sep) && !path.isAbsolute(relative)
}
function safeFile(root, file) {
  const absolute = path.resolve(file)
  if (!inside(root, absolute) || lstatSync(absolute).isSymbolicLink() || !inside(realpathSync(root), realpathSync(absolute))) throw Error("checkpoint artifact escapes its owner")
  if (!statSync(absolute).isFile()) throw Error("checkpoint artifact is not a file")
  return absolute
}
function digestFile(root, file) {
  const absolute = safeFile(root, file)
  const bytes = statSync(absolute).size
  if (bytes > MAX_LOG) throw Error("checkpoint artifact exceeds bounded evidence size")
  const metadata = statSync(absolute)
  return { path: absolute, bytes, sha256: sha256(readFileSync(absolute)),
    createdAt: metadata.birthtime.toISOString(), modifiedAt: metadata.mtime.toISOString() }
}
function atomic(file, value) {
  const body = { ...value }
  body.recordSha256 = sha256(JSON.stringify(value))
  const bytes = JSON.stringify(body, null, 2) + "\n"
  if (Buffer.byteLength(bytes) > MAX_JSON) throw Error("checkpoint record too large")
  const temporary = file + "." + randomUUID() + ".tmp"
  writeFileSync(temporary, bytes, { flag: "wx" })
  renameSync(temporary, file)
}
function load(root, file) {
  safeFile(root, file)
  if (statSync(file).size > MAX_JSON) throw Error("checkpoint record too large")
  const parsed = JSON.parse(readFileSync(file, "utf8"))
  const { recordSha256, ...body } = parsed
  if (recordSha256 !== sha256(JSON.stringify(body)) || body.schema !== SCHEMA) throw Error("checkpoint digest/schema mismatch")
  return body
}
function matchesArtifact(owner, artifact) {
  const actual = digestFile(owner, artifact.path)
  return actual.sha256 === artifact.sha256 && actual.bytes === artifact.bytes
    && actual.createdAt === artifact.createdAt && actual.modifiedAt === artifact.modifiedAt
}
function sourceMatchesProducer(current, producer) {
  return ["rootSha256", "commit", "tree", "reviewedSurface", "policyDigest", "inventoryDigest", "census", "tools", "dependencies"]
    .every(key => JSON.stringify(current[key]) === JSON.stringify(producer[key]))
}
function processIsAlive(pid) {
  if (!Number.isSafeInteger(pid) || pid <= 0) return false
  try { process.kill(pid, 0); return true } catch (error) { return error.code !== "ESRCH" }
}
function producerEvidence(root, file, current, phase, output) {
  try {
    const bytes = readFileSync(file)
    if (bytes.length > MAX_JSON) return false
    const receipt = JSON.parse(bytes)
    validateTestRunReceipt(receipt)
    if (!sourceMatchesProducer(current, receipt.source) || receipt.sourceStable !== true || receipt.selection.sourceScope !== null) return false
    for (const input of receipt.source.selectedInputs) {
      if (!input.sha256 || input.path.startsWith("[external]/")) return false
      if (digestFile(root, path.resolve(root, input.path)).sha256 !== input.sha256) return false
    }
    for (const artifact of receipt.artifacts) {
      if (artifact.path.startsWith("[external]/") || !matchesArtifact(root, { ...artifact, path: path.resolve(root, artifact.path) })) return false
    }
    const empty = phase.id === "test:uncovered" && receipt.selection.mode === "release-complement-node"
      && receipt.selection.plannedFiles.length === 0 && receipt.execution.length === 0
      && typeof phase.emptyIsHonestWhen === "string" && output.includes(phase.emptyIsHonestWhen)
    if (!empty) {
      assertFullTestRunReceipt(receipt)
      if (phase.id === "test:uncovered" && receipt.execution.some(entry => entry.testOutcomes?.completed !== true)) return false
    }
    return empty ? "passed-empty-complement" : "passed"
  } catch { return false }
}
function evidenceStatus(result, phase, output, producer, sourceStable, truncated, directSyntaxProof) {
  if (result.status === "TIMEOUT") return "timed-out"
  const counters = parseTestSummary(output)
  if ((counters.fail ?? 0) > 0) return "failed"
  if (parseTapCounters(output.replace(/^ℹ /gm, "# ")).cancelled > 0) return "cancelled"
  if (phase.kind === "tap" && counters.pass === 0) return (counters.skipped ?? 0) > 0 ? "skipped" : producer === "passed-empty-complement" ? producer : "not-run"
  if (result.exitCode === null) return "not-run"
  if (result.status !== "PASS" || result.exitCode !== 0 || (counters.fail ?? 0) > 0) return "failed"
  if (!sourceStable || truncated) return "unknown"
  if (["tsc", "eslint"].includes(phase.kind)) return directSyntaxProof ? "passed" : "unknown"
  return producer || "unknown"
}

export function createCanonicalPhaseSession({
  root, outputRoot, phases, scripts, commandForPhase, resume = false, scope = "all",
  inputPaths = [], observerVariant = "canonical-default@1", executionPolicy = {}, environment = process.env, now = Date.now,
}) {
  root = path.resolve(root)
  if (!path.isAbsolute(outputRoot)) throw Error("checkpoint output root must be explicit and absolute")
  outputRoot = path.resolve(outputRoot)
  if (inside(root, outputRoot)) throw Error("checkpoint evidence must be outside the source tree")
  mkdirSync(outputRoot, { recursive: true })
  if (lstatSync(outputRoot).isSymbolicLink()) throw Error("checkpoint output root cannot be a link")
  outputRoot = realpathSync(outputRoot)
  if (inside(realpathSync(root), outputRoot)) throw Error("checkpoint evidence resolves inside the source tree")
  const verificationInputs = VERIFICATION_INPUTS.map(file => path.join(root, file)).filter(existsSync)
  const sourceOptions = { root, inputPaths: [...new Set([...OWNER_INPUTS, ...verificationInputs, ...inputPaths])] }
  const unsupportedPreload = /(?:^|\s)(?:-r|--(?:require|import|(?:experimental-)?loader))(?:=|\s|$)/u.test(environment.NODE_OPTIONS ?? "")
  if (!Array.isArray(phases) || phases.length === 0 || new Set(phases.map(p => p.id)).size !== phases.length) throw Error("canonical checkpoint plan must be nonempty and unique")
  if (typeof commandForPhase !== "function") throw Error("canonical producer command port is required")
  const results = [], denied = []
  let physicalExecutions = 0
  const observe = () => collectTestRunSource(sourceOptions)
  const describe = phase => {
    const actual = phases.find(p => p.id === phase.id)
    if (!actual || JSON.stringify(actual) !== JSON.stringify(phase) || typeof scripts[phase.script] !== "string") throw Error("phase is not in the canonical selected plan")
    const invocation = commandForPhase(phase)
    const command = recordTestExecution({ files: [], command: invocation.command, args: invocation.args, cwd: root, env: environment }).command
    return { phase, scriptSha256: sha256(scripts[phase.script]), scope, observerVariant, executionPolicy, command, isolation: "canonical-fresh-ledger-per-physical-phase@1" }
  }
  function reusable(variant, current) {
    const prefix = sha256(JSON.stringify(variant)) + "-"
    const starts = readdirSync(outputRoot).filter(file => file.startsWith(prefix) && file.endsWith(".started.json")).sort().reverse()
    if (starts.length > 10000) throw Error("checkpoint attempt history exceeds bounded reader")
    if (!starts.length) return null
    try {
      const started = load(outputRoot, path.join(outputRoot, starts[0]))
      const finishedPath = path.join(outputRoot, starts[0].replace(".started.json", ".finished.json"))
      if (!existsSync(finishedPath) && processIsAlive(started.pid)) {
        const error = Error("canonical phase already running under this checkpoint root")
        error.code = "CANONICAL_PHASE_ACTIVE"
        throw error
      }
      const finished = load(outputRoot, finishedPath)
      if (JSON.stringify(started.variant) !== JSON.stringify(variant) || finished.executionId !== started.executionId
        || finished.sequence !== started.sequence) throw Error("checkpoint variant binding mismatch")
      const age = now() - Date.parse(finished.endedAt)
      if (!Number.isFinite(age) || age > MAX_AGE || age < -SKEW) throw Error("checkpoint freshness mismatch")
      if (current.gitStatusSha256 !== CLEAN || started.source.gitStatusSha256 !== CLEAN
        || testRunSourceStability(started.source, current) !== true || finished.sourceStable !== true
        || testRunSourceStability(started.source, finished.sourceAfter) !== true) throw Error("checkpoint source/tool/dependency mismatch")
      if (!finished.reusable || !["passed", "passed-empty-complement"].includes(finished.evidenceStatus)) throw Error("latest attempt has no reusable pass")
      if (!matchesArtifact(outputRoot, finished.log)) throw Error("checkpoint log digest mismatch")
      if (finished.producer && !matchesArtifact(outputRoot, finished.producer)) throw Error("producer receipt digest mismatch")
      const output = readFileSync(finished.log.path, "utf8")
      if (finished.producer && !producerEvidence(root, finished.producer.path, current, variant.phase, output)) throw Error("producer evidence is no longer valid")
      return { ...finished, recordPath: finishedPath }
    } catch (error) {
      if (error.code === "CANONICAL_PHASE_ACTIVE") throw error
      denied.push({ phase: variant.phase.id, reason: error.message }); return null
    }
  }
  return {
    async run(phase, executeProducer, { blockedReason = null } = {}) {
      const variant = describe(phase), source = observe()
      const prior = resume && !blockedReason ? reusable(variant, source) : null
      if (prior) {
        const evidence = { kind: "reused", executionId: prior.executionId, startedAt: prior.startedAt, endedAt: prior.endedAt,
          status: prior.evidenceStatus, reusable: true, recordPath: prior.recordPath, reason: "original verified execution; matching source/tool/command/observer" }
        results.push({ phase: phase.id, evidence })
        return { ...prior.result, summary: prior.result.summary + " [reused verified execution " + prior.executionId + "; original duration]", evidence }
      }
      const executionId = randomUUID(), startedAt = new Date(now()).toISOString()
      const prefix = sha256(JSON.stringify(variant)) + "-"
      const priorStarts = readdirSync(outputRoot).filter(file => file.startsWith(prefix) && file.endsWith(".started.json")).sort().reverse()
      if (priorStarts.length > 10000) throw Error("checkpoint attempt history exceeds bounded writer")
      const sequence = priorStarts.length ? Number(priorStarts[0].slice(prefix.length).split("-")[0]) + 1 : 1
      if (!Number.isSafeInteger(sequence) || sequence <= 0) throw Error("checkpoint attempt sequence is invalid")
      const stem = prefix + String(sequence).padStart(16, "0") + "-" + executionId
      const logPath = path.join(outputRoot, stem + ".log"), recordPath = path.join(outputRoot, stem + ".finished.json")
      const producerPath = phase.id === "test:uncovered" ? path.join(outputRoot, stem + ".producer.json") : null
      atomic(path.join(outputRoot, stem + ".started.json"), { schema: SCHEMA, executionId, sequence, pid: process.pid, startedAt, variant, source })
      const fd = openSync(logPath, "wx")
      let bytes = 0, truncated = false, result, failure
      const onOutput = value => {
        const chunk = Buffer.isBuffer(value) ? value : Buffer.from(String(value ?? ""))
        if (bytes + chunk.length > MAX_LOG) { truncated = true; return }
        writeSync(fd, chunk); bytes += chunk.length
      }
      let spawned = false
      const onStarted = () => { if (!spawned) { spawned = true; physicalExecutions++ } }
      try { result = await executeProducer({ onOutput, onStarted, producerReceipt: producerPath }) }
      catch (error) { failure = error; result = { id: phase.id, status: "FAIL", exitCode: null, seconds: 0, summary: "producer interrupted", failures: [] } }
      finally { closeSync(fd) }
      // Synchronous producer ports can prove a completed child with its exit
      // code; blocked phases with no child must not count as physical work.
      if (!spawned && Number.isInteger(result.exitCode)) onStarted()
      const endedAt = new Date(now()).toISOString(), after = observe()
      const sourceStable = source.gitStatusSha256 === CLEAN && after.gitStatusSha256 === CLEAN && testRunSourceStability(source, after) === true
      const output = readFileSync(logPath, "utf8")
      const producerStatus = producerPath && existsSync(producerPath) ? producerEvidence(root, producerPath, after, phase, output) : false
      // Opaque package compilers/native prerequisites need their own producer
      // artifact closure. Exit zero alone is not a reusable proof. The small
      // direct Node syntax-check variant has a completely captured executable
      // and declared input, without an inherited loader.
      const directSyntaxProof = variant.command.args.length === 2 && variant.command.args[0] === "--check"
        && variant.command.nodeOptionsSha256 === sha256("")
        && variant.command.executable.sha256 === source.tools.node.executable.sha256
        && source.selectedInputs.some(input => input.path === variant.command.args[1] && input.sha256)
      let status = evidenceStatus(result, phase, output, producerStatus, sourceStable, truncated, directSyntaxProof)
      // Environment preloads can live outside the reviewed source. Until a
      // loader-specific producer closes those bytes, never cache their pass.
      if (unsupportedPreload && status.startsWith("passed")) status = "unknown"
      const reusablePass = sourceStable && !truncated && ["passed", "passed-empty-complement"].includes(status)
      const record = { schema: SCHEMA, executionId, sequence, startedAt, endedAt, sourceStable, sourceAfter: after,
        evidenceStatus: status, reusable: reusablePass, outputTruncated: truncated,
        unsupportedInputs: unsupportedPreload ? ["NODE_OPTIONS preload artifact closure"] : [],
        result, log: digestFile(outputRoot, logPath), producer: producerPath && existsSync(producerPath) ? digestFile(outputRoot, producerPath) : null }
      atomic(recordPath, record)
      const evidence = { kind: "executed", executionId, startedAt, endedAt, status, reusable: reusablePass, recordPath }
      results.push({ phase: phase.id, evidence })
      if (failure) throw failure
      return { ...result, evidence }
    },
    report() {
      return { schema: "codevalanche.canonical-phase-session@1", requiredPhases: phases.map(p => p.id), rows: results,
        missingPhases: phases.filter(p => !results.some(row => row.phase === p.id)).map(p => p.id),
        logicalPhases: phases.length, physicalExecutions, reusedExecutions: results.filter(row => row.evidence.kind === "reused").length,
        reuseDenied: denied, releaseAuthority: false }
    },
  }
}
