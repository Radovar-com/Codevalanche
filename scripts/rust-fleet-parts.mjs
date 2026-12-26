// The hosted fleet runs on several machines at once. Each one tests a fixed share of the test programs,
// and together the shares are the whole `cargo test --workspace`: nothing is left out and nothing is optional.
import { spawnSync } from "node:child_process"
import { mkdirSync } from "node:fs"
import path from "node:path"

/** "2/4" is the second of four; an absent value is the whole fleet, and anything else is refused. */
export function parseRustFleetPart(value) {
  if (!value) return null
  const match = /^([1-9]\d?)\/([1-9]\d?)$/u.exec(value)
  const [part, parts] = match ? [Number(match[1]), Number(match[2])] : [1, 0]
  if (part > parts) throw new Error(`rust-fleet-gate: ${value} is not a part such as 2/4`)
  return { part, parts }
}

/** Integration test programs by name; one that needs a feature is not in a default `cargo test` either. */
export function rustTestPrograms(metadata) {
  const names = metadata.packages.flatMap(entry => entry.targets
    .filter(target => target.kind.includes("test") && target.test !== false && !target["required-features"]?.length)
    .map(target => target.name))
  return [...new Set(names)].sort()
}

/** This component's tests keep their files on the system disk, as before the others moved to the fast one. */
const ON_THE_SYSTEM_DISK = "codevalanche-account-credential-authority"

/**
 * Two groups of tests take about 40 minutes each on one machine, because they walk thousands of cases one after another.
 * Every part after the first runs its own share of the cases, and the shares add up to what one machine ran: the crash
 * tests take every n-th point where a save can be cut, and the mission tests make their share of the random stories.
 */
const SHARED_CASES = [
  { package: "codevalanche-fs-journal", target: ["--test", "turn_crashes"], tests: "crashes_", env: ({ part, parts }) => ({ CV_TURN_PART: `${part}/${parts}` }) },
  { package: "codevalanche-missions", target: ["--lib"], tests: "generated_mission_events_shard_", env: ({ parts }) => ({ CODEVALANCHE_MISSIONS_GENERATED_CASES: String(Math.ceil(2_500 / parts)) }) },
]

/** Seconds measured on a slow hosted machine; every other program takes a few. A stale number only makes the shares less even. */
const LONG_PROGRAMS = {
  owned_services: 667, crash_kill: 474, n10_h2_compaction: 243, n10_h2_snapshot_memory: 191, n10_h2_pass_memory: 188,
  live_control_plane: 96, n10_h2_pass_wait: 88, p13_background_survives_failed_check: 80, run_native_process: 76,
  codex_home_upgrade: 74, stop_returns_unread_message: 73, git_project_programs: 70, workspace_domain: 70,
  interrupted_product_writes: 62, fork_keeps_identity: 55, fn1_history: 42,
}
const USUAL_PROGRAM = 4
/** The other mission tests: one program that cannot be cut, so the second part has it. */
const OTHER_MISSION_TESTS = 1_524

/** The parts that share: all but the first, which has the libraries. A single part has everything. */
const share = ({ part, parts }) => parts === 1 ? { part: 1, parts: 1 } : { part: part - 1, parts: parts - 1 }

/** The longest first, each to the part with the least to do so far. */
function programsOf(programs, { part, parts }) {
  const seconds = name => LONG_PROGRAMS[name] ?? USUAL_PROGRAM
  const load = Array.from({ length: parts }, (_, index) => index === 0 ? OTHER_MISSION_TESTS : 0)
  return programs.toSorted((left, right) => seconds(right) - seconds(left)).filter(name => {
    const least = load.indexOf(Math.min(...load))
    load[least] += seconds(name)
    return least === part - 1
  })
}

/** The environment of one cargo run: the shared one, with this part's share of the cases or the system disk's folder for temporary files. */
export function rustFleetPassEnvironment(passArgs, env, fleetPart, platform = process.platform) {
  const cases = SHARED_CASES.find(entry => passArgs.at(-1) === entry.tests && !passArgs.includes("--skip"))
  if (cases) return { ...env, ...cases.env(share(fleetPart)) }
  if (platform !== "win32" || !env.LOCALAPPDATA || passArgs[passArgs.indexOf("--package") + 1] !== ON_THE_SYSTEM_DISK) return env
  const temp = path.win32.join(env.LOCALAPPDATA, "codevalanche-ci-temp")
  mkdirSync(temp, { recursive: true })
  return { ...env, TEMP: temp, TMP: temp }
}

/**
 * The cargo runs of one part. The first part has the libraries, the programs and the documentation tests, whose
 * build alone takes as long as many tests; the other parts share the test programs and the long groups of cases.
 */
export function rustFleetPartPasses(testArgs, programs, fleetPart) {
  const { part, parts } = fleetPart
  const mine = programsOf(programs.filter(name => !SHARED_CASES.some(entry => entry.target.includes(name))), share(fleetPart))
    .flatMap(name => ["--test", name])
  const one = (name, ...rest) => [...testArgs.filter(arg => arg !== "--workspace"), "--package", name, ...rest]
  const others = entry => one(entry.package, ...entry.target, ...(entry.target.includes("--lib") ? ["--bins"] : []), "--", "--skip", entry.tests)
  const libraries = [ON_THE_SYSTEM_DISK, ...SHARED_CASES.filter(entry => entry.target.includes("--lib")).map(entry => entry.package)]
  return [
    // Tests start these by path; only a build, never a test run, produces them as plain programs.
    ["build", ...testArgs.slice(1).filter(arg => arg !== "--no-fail-fast"), "--examples"],
    ...(mine.length > 0 ? [[...testArgs, ...mine]] : []),
    ...(part === 1 ? [
      [...testArgs, ...libraries.flatMap(name => ["--exclude", name]), "--lib", "--bins"],
      one(ON_THE_SYSTEM_DISK, "--lib", "--bins"),
      [...testArgs, "--doc"],
    ] : []),
    ...(part === Math.min(2, parts) ? SHARED_CASES.map(others) : []),
    ...(part > 1 || parts === 1 ? SHARED_CASES.map(entry => one(entry.package, ...entry.target, "--", entry.tests)) : []),
  ]
}

export function readRustTestPrograms(cargoPath, cwd) {
  const result = spawnSync(cargoPath, ["metadata", "--no-deps", "--offline", "--format-version", "1"], {
    cwd, encoding: "utf8", windowsHide: true, maxBuffer: 64 * 1024 * 1024,
  })
  if (result.status !== 0) throw new Error(`rust-fleet-gate: cargo metadata failed\n${result.stderr ?? result.error}`)
  return rustTestPrograms(JSON.parse(result.stdout))
}
