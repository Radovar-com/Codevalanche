import { isDeepStrictEqual } from "node:util"

const schema = "codevalanche.installer-guest-execution@1"
const sha256 = value => typeof value === "string" && /^[0-9a-f]{64}$/iu.test(value)
const version = /\d+\.\d+\.\d+(?:[.+]\d+)?/u.source
const mutex = /^mutex=Local\\Codevalanche\.Installer\.([1-9]\d*)\.-?\d+$/u
const from = new RegExp("^from=(?:" + version + ")?$", "u")
const to = new RegExp("^to=" + version + "$", "u")
const events = new Set(["armed", "writing", "committed", "revoked", "failed", "boot-failed", "rolled-back", "rb-incomplete"])
const changedJournal = new Set(["created", "replaced", "appended"])

const assert = (condition, suffix) => {
  if (!condition) throw new Error("bench_execution_" + suffix)
}

function validUtc(value) {
  return typeof value === "string" && /^\d{4}-\d\d-\d\dT\d\d:\d\d:\d\d\.\d{7}Z$/u.test(value)
    && Number.isFinite(Date.parse(value)) && new Date(value).toISOString().slice(0, 19) === value.slice(0, 19)
}

function checkJournal(journal, processId, guestVersion) {
  const { change, beforeSha256, afterSha256, newRecords, matchesLaunchedInstaller } = journal ?? {}
  assert(typeof change === "string" && (beforeSha256 === null || sha256(beforeSha256)) && (afterSha256 === null || sha256(afterSha256))
    && Array.isArray(newRecords) && typeof matchesLaunchedInstaller === "boolean", "journal_mismatch")
  const same = beforeSha256?.toLowerCase() === afterSha256?.toLowerCase()
  const validChange = {
    absent: beforeSha256 === null && afterSha256 === null,
    unchanged: Boolean(beforeSha256) && same,
    removed: Boolean(beforeSha256) && afterSha256 === null,
    created: beforeSha256 === null && Boolean(afterSha256),
    appended: Boolean(beforeSha256 && afterSha256) && !same,
    replaced: Boolean(beforeSha256 && afterSha256) && !same,
    incomplete: Boolean(afterSha256) && !same,
    unavailable: true,
  }
  assert(Object.hasOwn(validChange, change) && validChange[change]
    && (changedJournal.has(change) || (newRecords.length === 0 && matchesLaunchedInstaller === false))
    && newRecords.every(record => typeof record === "string"
      && (from.test(record) || to.test(record) || mutex.test(record) || events.has(record))), "journal_mismatch")
  const attempts = newRecords.filter(record => mutex.test(record))
  assert(attempts.every(record => mutex.exec(record)[1] === String(processId)), "journal_mismatch")
  if (matchesLaunchedInstaller) {
    assert(attempts.length === 1 && from.test(newRecords[0]) && newRecords[0] !== "from=" && to.test(newRecords[1])
      && newRecords[1].slice(3).replace("+", ".") === guestVersion.replace("+", ".")
      && newRecords[2] === attempts[0] && newRecords[3] === "armed", "journal_mismatch")
  }
  return { change, beforeSha256, afterSha256, newRecords, matchesLaunchedInstaller }
}

export function checkGuestInstallerExecution(guest, host, installer, { previous = false } = {}) {
  const field = previous ? "previousInstallerExecution" : "installerExecution"
  const installStep = previous ? "install-previous" : "install"
  const productVersion = previous ? guest.previousVersion : guest.version
  if (!Object.hasOwn(guest, field) && !Object.hasOwn(host, field)) return
  const execution = guest[field]
  assert(execution?.schema === schema && execution.attemptId === guest.attemptId
    && isDeepStrictEqual(execution, host[field]), "attempt_mismatch")
  const { attemptId, setupSha256, installedExecutableSha256, requestedAtUtc, exitCode, exitObservedAtUtc, process } = execution
  assert(sha256(setupSha256) && setupSha256.toLowerCase() === installer.sha256, "setup_hash_mismatch")
  assert(sha256(installedExecutableSha256), "installed_hash_invalid")
  const guestSteps = Array.isArray(guest.outsideAppSteps) ? guest.outsideAppSteps.filter(step => step?.id === installStep) : []
  const hostSteps = Array.isArray(host.outsideAppSteps) ? host.outsideAppSteps.filter(step => step?.id === installStep) : []
  const [step] = guestSteps
  assert(guestSteps.length === 1 && isDeepStrictEqual(guestSteps, hostSteps)
    && step.status === "passed" && step.detail?.productVersion === productVersion
    && step.detail.exitCode === 0 && exitCode === 0, "attempt_mismatch")
  const timeline = [requestedAtUtc, process?.startedAtUtc, process?.observedAtUtc, exitObservedAtUtc]
  assert(Number.isSafeInteger(process?.id) && process.id > 0
    && timeline.every((stamp, index) => validUtc(stamp) && (index === 0 || timeline[index - 1] <= stamp))
    && Number.isSafeInteger(step.startMs) && Number.isSafeInteger(step.endMs) && step.startMs >= 0 && step.endMs >= step.startMs
    // The guest serializes the two ends of its Stopwatch step as integer milliseconds.
    && Date.parse(exitObservedAtUtc) - Date.parse(requestedAtUtc) <= step.endMs - step.startMs + 1, "time_mismatch")
  return { schema, attemptId, setupSha256: installer.sha256, installedExecutableSha256: installedExecutableSha256.toLowerCase(),
    requestedAtUtc, exitCode, exitObservedAtUtc,
    process: { id: process.id, startedAtUtc: process.startedAtUtc, observedAtUtc: process.observedAtUtc },
    journal: checkJournal(execution.journal, process.id, productVersion) }
}
