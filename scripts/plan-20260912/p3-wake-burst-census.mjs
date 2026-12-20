/**
 * THE WAKE BURST, COUNTED FROM THE SOURCE.
 *
 * The owner's criterion P3, point 3: optional probes must not all start at once
 * without bound when the machine wakes. To decide whether they do, the burst
 * has to be a number rather than an impression, and the only honest number that
 * can be produced without a packaged EXE and a real suspend is a STATIC one:
 * how many places register a wake trigger, how many of them fire for the SAME
 * wake, and how many polling loops resume with no visibility gate.
 *
 * This is a census, not a simulation. It is exact about what it counts and says
 * nothing about latency. The dynamic half — how many of these actually issue a
 * request on one resume of the installed application — is NOT measured here and
 * is declared unmeasured in the lane's report.
 *
 * Run: node scripts/plan-20260912/p3-wake-burst-census.mjs [--json <path>]
 */
import { globSync, mkdirSync, readFileSync, writeFileSync } from "node:fs"
import path from "node:path"

const REPO_ROOT = path.resolve(import.meta.dirname, "..", "..")

/** The three events a resume delivers, as a page sees them. */
export const CODEVALANCHE_WAKE_EVENTS = ["focus", "visibilitychange", "online", "focusin", "pageshow"]

const SOURCE_GLOBS = ["app/**/*.ts", "app/**/*.tsx", "lib/**/*.ts", "lib/**/*.tsx", "components/**/*.tsx"]

/** Text that means "this callback talks to the network". */
const NETWORK_MARKERS = [
  "fetch(",
  "router.refresh(",
  "mutateConversation(",
  "invoke(",
  "loadCodevalancheChatModels(",
  "refreshCodevalancheSession(",
]

function listSourceFiles() {
  const seen = new Set()
  for (const pattern of SOURCE_GLOBS) {
    for (const file of globSync(pattern, { cwd: REPO_ROOT })) {
      const normalized = file.split(path.sep).join("/")
      if (normalized.includes("/__tests__/") || normalized.endsWith(".test.ts") || normalized.endsWith(".test.tsx")) continue
      seen.add(normalized)
    }
  }
  return [...seen].sort()
}

/**
 * A registration site: the file, the 1-based line, the event, and the handler
 * expression as written. Two sites in one file that name the SAME handler are
 * the duplication this criterion is about: one wake, two calls.
 */
function collectWakeRegistrations(file, text) {
  const found = []
  const lines = text.split(/\r?\n/)
  const pattern = /(window|document|globalThis)\s*\.\s*addEventListener\s*\(\s*["']([a-zA-Z]+)["']\s*,\s*([A-Za-z_$][\w$]*)/
  for (let index = 0; index < lines.length; index += 1) {
    // A line whose first non-space character starts a comment is prose. The
    // census counts code, and the modules that explain what they replaced quote
    // the call they removed.
    if (/^\s*(\/\/|\/\*|\*)/.test(lines[index])) continue
    const match = pattern.exec(lines[index])
    if (!match) continue
    const [, target, event, handler] = match
    if (!CODEVALANCHE_WAKE_EVENTS.includes(event)) continue
    found.push({ file, line: index + 1, target, event, handler })
  }
  return found
}

/**
 * A polling loop and whether the file it lives in knows about `hidden`. The
 * gate is checked per FILE rather than per loop: a file that never mentions
 * visibility certainly has no gate, and one that does is reported as "declares
 * a gate" for a human to confirm — the census never claims a gate is correct.
 */
function collectPollingLoops(file, text, reachesNetwork) {
  if (!reachesNetwork) return []
  const lines = text.split(/\r?\n/)
  const declaresVisibilityGate = /visibilityState\s*===?\s*["']hidden["']|visibilityState\s*!==?\s*["']visible["']|document\.hidden/.test(text)
  const loops = []
  for (let index = 0; index < lines.length; index += 1) {
    if (/^\s*(\/\/|\/\*|\*)/.test(lines[index])) continue
    if (!/\bsetInterval\s*\(/.test(lines[index])) continue
    loops.push({ file, line: index + 1, declaresVisibilityGate })
  }
  return loops
}

export function censusCodevalancheWakeBurst() {
  const registrations = []
  const loops = []
  for (const file of listSourceFiles()) {
    const text = readFileSync(path.join(REPO_ROOT, file), "utf8")
    if (!text.includes("addEventListener") && !text.includes("setInterval")) continue
    const fileRegistrations = collectWakeRegistrations(file, text)
    // A registration counts as a network wake trigger when the file it lives in
    // reaches the network at all. Narrower than per-callback analysis and
    // stated as such: it over-counts a file whose wake handler is local-only.
    const reachesNetwork = NETWORK_MARKERS.some((marker) => text.includes(marker))
    for (const registration of fileRegistrations) registrations.push({ ...registration, reachesNetwork })
    loops.push(...collectPollingLoops(file, text, reachesNetwork))
  }

  /** Handlers registered for more than one wake event in the same file. */
  const duplicated = []
  const byHandler = new Map()
  for (const registration of registrations) {
    const key = `${registration.file}::${registration.handler}`
    const bucket = byHandler.get(key) ?? []
    bucket.push(registration)
    byHandler.set(key, bucket)
  }
  for (const [key, bucket] of byHandler) {
    const events = [...new Set(bucket.map((entry) => entry.event))]
    if (events.length < 2) continue
    const [file, handler] = key.split("::")
    duplicated.push({
      file,
      handler,
      events: events.sort(),
      lines: bucket.map((entry) => entry.line).sort((a, b) => a - b),
      reachesNetwork: bucket[0].reachesNetwork,
    })
  }

  const networkRegistrations = registrations.filter((entry) => entry.reachesNetwork)
  return {
    wakeEvents: CODEVALANCHE_WAKE_EVENTS,
    registrationSites: registrations.length,
    networkRegistrationSites: networkRegistrations.length,
    /** Every file that registers a raw wake event, network or not. */
    registrationFiles: [...new Set(registrations.map((entry) => entry.file))].sort(),
    /** Files that react to a wake and reach the network. */
    networkWakeFiles: [...new Set(networkRegistrations.map((entry) => entry.file))].sort(),
    /** One wake, several calls to the same handler. */
    duplicatedHandlers: duplicated.sort((a, b) => a.file.localeCompare(b.file) || a.handler.localeCompare(b.handler)),
    duplicatedHandlerCount: duplicated.length,
    duplicatedNetworkHandlerCount: duplicated.filter((entry) => entry.reachesNetwork).length,
    /** Extra calls one wake costs, beyond one per handler. */
    redundantWakeCalls: duplicated
      .filter((entry) => entry.reachesNetwork)
      .reduce((total, entry) => total + (entry.lines.length - 1), 0),
    networkPollingLoops: loops.length,
    networkPollingLoopsWithoutVisibilityGate: loops.filter((entry) => !entry.declaresVisibilityGate).length,
    pollingLoops: loops.sort((a, b) => a.file.localeCompare(b.file) || a.line - b.line),
  }
}

if (process.argv[1] && path.resolve(process.argv[1]) === path.resolve(import.meta.filename)) {
  const census = censusCodevalancheWakeBurst()
  const jsonFlag = process.argv.indexOf("--json")
  const summary = {
    registrationSites: census.registrationSites,
    networkRegistrationSites: census.networkRegistrationSites,
    networkWakeFiles: census.networkWakeFiles.length,
    duplicatedNetworkHandlerCount: census.duplicatedNetworkHandlerCount,
    redundantWakeCalls: census.redundantWakeCalls,
    networkPollingLoops: census.networkPollingLoops,
    networkPollingLoopsWithoutVisibilityGate: census.networkPollingLoopsWithoutVisibilityGate,
  }
  console.log(JSON.stringify(summary, null, 2))
  for (const entry of census.duplicatedHandlers) {
    console.log(`${entry.reachesNetwork ? "NET " : "    "}${entry.file}:${entry.lines.join(",")} ${entry.handler} <- ${entry.events.join(" + ")}`)
  }
  if (jsonFlag > 0 && process.argv[jsonFlag + 1]) {
    const target = path.resolve(process.argv[jsonFlag + 1])
    mkdirSync(path.dirname(target), { recursive: true })
    writeFileSync(target, JSON.stringify(census, null, 2))
    console.log(`census written to ${target}`)
  }
}
