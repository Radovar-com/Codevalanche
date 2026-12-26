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

/** The environment of one cargo run: the shared one, or the same with the system disk's folder for temporary files. */
export function rustFleetPassEnvironment(passArgs, env, platform = process.platform) {
  if (platform !== "win32" || !env.LOCALAPPDATA || passArgs[passArgs.indexOf("--package") + 1] !== ON_THE_SYSTEM_DISK) return env
  const temp = path.win32.join(env.LOCALAPPDATA, "codevalanche-ci-temp")
  mkdirSync(temp, { recursive: true })
  return { ...env, TEMP: temp, TMP: temp }
}

/**
 * The cargo runs of one part. The first part has the libraries, the programs and the documentation tests, which
 * take as long as a whole share of the test programs; the other parts share those.
 */
export function rustFleetPartPasses(testArgs, programs, { part, parts }) {
  const sharing = Math.max(parts - 1, 1)
  const mine = programs.filter((_, index) => index % sharing === (parts === 1 ? 0 : part - 2)).flatMap(name => ["--test", name])
  return [
    // Tests start these by path; only a build, never a test run, produces them as plain programs.
    ["build", ...testArgs.slice(1).filter(arg => arg !== "--no-fail-fast"), "--examples"],
    ...(mine.length > 0 ? [[...testArgs, ...mine]] : []),
    ...(part === 1 ? [
      [...testArgs, "--exclude", ON_THE_SYSTEM_DISK, "--lib", "--bins"],
      [...testArgs.filter(arg => arg !== "--workspace"), "--package", ON_THE_SYSTEM_DISK, "--lib", "--bins"],
      [...testArgs, "--doc"],
    ] : []),
  ]
}

export function readRustTestPrograms(cargoPath, cwd) {
  const result = spawnSync(cargoPath, ["metadata", "--no-deps", "--offline", "--format-version", "1"], {
    cwd, encoding: "utf8", windowsHide: true, maxBuffer: 64 * 1024 * 1024,
  })
  if (result.status !== 0) throw new Error(`rust-fleet-gate: cargo metadata failed\n${result.stderr ?? result.error}`)
  return rustTestPrograms(JSON.parse(result.stdout))
}
