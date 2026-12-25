// P31 T2 (execuție 36, 5 Dec 2026): a change to the update or rollback path cannot land while the
// "return to the previous version when the new one fails to start" chain is broken.
//
// The chain: lib.rs starts every non-probe launch with the interrupted-update recovery and the boot
// health watch (install_rollback_recovery.rs, update_boot_health.rs) -> after two failed starts the
// third launch journals `boot-failed` and starts `.cvprev\setup.exe /S /ROLLBACK /R` -> the installer
// reads `boot-failed` like `armed` and restores the previous payload (installer-rollback*.nsh).
//
// This file pins that every file of the chain triggers the rollback workflow, that the workflow AND
// the local gate (`npm run ci:local`) run both the Node proofs and the native unit tests of the
// chain, and that the chain itself is still wired the way the owner decided (two failed starts).
import assert from "node:assert/strict"
import { readFileSync } from "node:fs"
import path from "node:path"
import test from "node:test"

import { parse } from "yaml"

import { STEPS } from "../../scripts/ci/run-local-ci.mjs"

const repoRoot = process.cwd()
const read = (file: string) => readFileSync(path.join(repoRoot, file), "utf8").replace(/\r\n/gu, "\n")
const WORKFLOW = ".github/workflows/codevalanche-update-rollback.yml"

/** Every source the boot-failure rollback lives in. */
const CHAIN_SOURCES = [
  "desktop/src-tauri/installer-rollback.nsh",
  "desktop/src-tauri/installer-rollback-restore.nsh",
  "desktop/src-tauri/src/commands/authorities/update_boot_health.rs",
  "desktop/src-tauri/src/commands/authorities/update_boot_health_tests.rs",
  "desktop/src-tauri/src/commands/authorities/install_rollback_recovery.rs",
  "desktop/src-tauri/src/commands/authorities/install_rollback_recovery_tests.rs",
  "desktop/src-tauri/src/window/page_watchdog.rs",
  "desktop/src-tauri/src/lib.rs",
  "scripts/codevalanche-tauri-install-rollback-scenarios.mjs",
  "scripts/codevalanche-update-rollback-windows-scenario.mjs",
  "scripts/codevalanche-update-rollback-profile.mjs",
  "scripts/codevalanche-update-rollback-inventory.mjs",
  "scripts/stage-codevalanche-rehearsal-payload-from-installer.mjs",
  "desktop/native/rust/codevalanche-conversations/tests/profile_rollback.rs",
  "tests/updates/codevalanche-desktop-update-boot-failure-rollback.test.mts",
  "tests/updates/codevalanche-update-rollback-gate.test.mts",
  "tests/updates/codevalanche-update-rollback-windows-scenario.test.mts",
  "tests/updates/codevalanche-update-rollback-inventory.test.mts",
]
const NODE_PROOFS = [
  "tests/updates/codevalanche-desktop-installer-rollback-phase2.test.mts",
  "tests/updates/codevalanche-desktop-update-boot-failure-rollback.test.mts",
  "tests/updates/codevalanche-update-rollback-gate.test.mts",
  "tests/updates/codevalanche-update-rollback-windows-scenario.test.mts",
  "tests/updates/codevalanche-update-rollback-inventory.test.mts",
]
const NATIVE_FILTERS = ["update_boot_health", "install_rollback_recovery"]

function globToRegExp(glob: string): RegExp {
  let source = ""
  for (let index = 0; index < glob.length; index += 1) {
    const char = glob[index]
    if (char === "*" && glob[index + 1] === "*") { source += ".*"; index += 1 }
    else if (char === "*") source += "[^/]*"
    else source += char.replace(/[.+?^${}()|[\]\\]/gu, "\\$&")
  }
  return new RegExp(`^${source}$`, "u")
}

function workflow() {
  return parse(read(WORKFLOW)) as {
    on: { pull_request?: { paths?: string[] }; push?: { paths?: string[] } }
    jobs: Record<string, { steps: { run?: string }[] }>
  }
}

function workflowRuns(): string {
  return Object.values(workflow().jobs).flatMap((job) => job.steps.map((step) => step.run ?? "")).join("\n")
}

test("every file of the boot-failure rollback chain triggers the rollback workflow on a pull request", () => {
  const paths = (workflow().on.pull_request?.paths ?? []).map(globToRegExp)
  const missing = CHAIN_SOURCES.filter((file) => !paths.some((pattern) => pattern.test(file)))
  assert.deepEqual(missing, [], "these chain files can change without the rollback proofs running")
})

test("the rollback workflow runs the Node proofs and the native unit tests of the chain", () => {
  const runs = workflowRuns()
  for (const proof of NODE_PROOFS) assert.ok(runs.includes(proof), `${proof} is not run by ${WORKFLOW}`)
  const cargo = runs.split("\n").find((line) => /cargo test\b/u.test(line) && line.includes("desktop/src-tauri/Cargo.toml"))
  assert.ok(cargo, `${WORKFLOW} must run the desktop crate's unit tests`)
  for (const filter of NATIVE_FILTERS) assert.ok(cargo.includes(filter), `the native run must include the ${filter} tests`)
})

test("the local gate mirrors the rollback workflow, so the same check stops a local change", () => {
  const steps = STEPS.filter((step: { workflow?: string }) => step.workflow === path.basename(WORKFLOW))
  assert.equal(steps.length, 1, "npm run ci:local has exactly one step for the rollback workflow")
  const [step] = steps as { command: string; inputs: string[]; full?: boolean }[]
  assert.notEqual(step.full, true, "the rollback step runs in the default local gate, not only with --full")
  for (const proof of NODE_PROOFS) assert.ok(step.command.includes(proof), `local step misses ${proof}`)
  for (const filter of NATIVE_FILTERS) assert.ok(step.command.includes(filter), `local step misses the ${filter} tests`)
  const inputs = step.inputs.map(globToRegExp)
  const missing = CHAIN_SOURCES.filter((file) => !inputs.some((pattern) => pattern.test(file)))
  assert.deepEqual(missing, [], "a change to these files would reuse a cached local verdict")
})

test("the chain is still wired: recovery and the start watch run before any window, two failed starts roll back", () => {
  const lib = read("desktop/src-tauri/src/lib.rs")
  const recover = lib.indexOf("install_rollback_recovery::recover_interrupted_update_at_boot()")
  const watch = lib.indexOf("update_boot_health::watch_boot_health_after_update(&user_data_path)")
  const window = lib.indexOf("let window_user_data = user_data_path.clone()")
  assert.ok(recover > 0 && watch > recover && window > watch, "recovery, then the start watch, then the window")

  const health = read("desktop/src-tauri/src/commands/authorities/update_boot_health.rs")
  assert.match(health, /pub\(crate\) const FAILED_STARTS_BEFORE_ROLLBACK: u32 = 2;/u, "owner rule: two failed starts")
  const recovery = read("desktop/src-tauri/src/commands/authorities/install_rollback_recovery.rs")
  assert.match(recovery, /args: \["\/S", "\/ROLLBACK", "\/R"\]/u, "the executor is started silently, in rollback mode, with a relaunch")

  // The installer reopens a committed attempt on `boot-failed` exactly like `armed`.
  const forward = read("desktop/src-tauri/installer-rollback.nsh")
  assert.match(forward, /"boot-failed"/u)
})
