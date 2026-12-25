import { getEnvironment } from "../../lib/config/environment.ts"
import "../_helpers/codevalancheTestSandboxIsolate.mts"
import assert from "node:assert/strict"
import fs from "node:fs/promises"
import os from "node:os"
import path from "node:path"
import test from "node:test"

import {
  prepareRustSatellite,
  resolveCargoExecutable,
  runProcessToCompletion,
} from "../helpers/rustSatelliteHarness.mts"
import {
  createCodevalancheDesktopAutomationDeliveryClient,
  type CodevalancheDesktopAutomationDeliveryAuthorityProjection,
} from "../../lib/desktop/codevalancheDesktopAutomationDeliveryClient.ts"

const ROOT = path.resolve(import.meta.dirname, "../..")
const WORKSPACE = path.join(ROOT, "desktop/native/rust")
const TEST_PATH = "tests/automations/codevalanche-automation-native-schedule.test.mts"

function requireExecutedRustTarget(log: string, requiredNames: readonly string[]): number {
  const summaries = [...log.matchAll(/test result: ok\. (\d+) passed; (\d+) failed; (\d+) ignored;/g)]
  assert.equal(summaries.length, 1, "one selected integration target must produce one readable receipt")
  const [, passed, failed, ignored] = summaries[0]!
  assert.ok(Number(passed) > 0, "zero matching Cargo cases must never qualify CF13")
  assert.equal(Number(failed), 0)
  assert.equal(Number(ignored), 0, "the selected schedule authority has no ignored-case exception")
  for (const name of requiredNames) {
    assert.ok(log.includes(`test ${name} ... ok`), `required live Rust case absent: ${name}`)
  }
  return Number(passed)
}

test("CF13-slot points to the live Rust calendar and delivery authority", async () => {
  const catalog = JSON.parse(await fs.readFile(path.join(ROOT, "tests/super-regression/manifest/feature-contracts.json"), "utf8"))
  const contract = catalog.contracts.find((entry: { id: string }) => entry.id === "CF13")
  const slot = contract.criticalScenarios.find((entry: { scenarioId: string }) => entry.scenarioId === "CF13-slot")
  assert.equal(slot.test, TEST_PATH)
  assert.equal(slot.level, "native")
  assert.ok(contract.sourcePaths.includes("desktop/native/rust/codevalanche-automation-delivery/src/schedule.rs"))
  assert.ok(contract.sourcePaths.includes("desktop/native/rust/codevalanche-automation-delivery/src/authority.rs"))
})

test("CF13 native grading refuses missing, zero, ignored or incomplete Rust receipts", () => {
  const healthy = "test actual_authority ... ok\ntest result: ok. 1 passed; 0 failed; 0 ignored; 0 measured; 0 filtered out;"
  assert.equal(requireExecutedRustTarget(healthy, ["actual_authority"]), 1)
  for (const log of ["", healthy.replace("1 passed", "0 passed"), healthy.replace("0 ignored", "1 ignored"), healthy.replace("actual_authority", "wrong_case"), `${healthy}\n${healthy}`]) {
    assert.throws(() => requireExecutedRustTarget(log, ["actual_authority"]))
  }
})

test("CF13 executes source-built Rust slot, high-water, DST and misfire cases plus the public JSON door", async (t) => {
  const binaries = await prepareRustSatellite("automation-delivery")
  const cargo = resolveCargoExecutable()
  const targets = [
    { name: "authority_transitions", required: ["schedule_high_water_and_lease_land_before_a_duplicate_can_claim", "identical_upsert_preserves_activation_and_schedule_high_water_while_change_requires_cutover"] },
    { name: "clock_and_activation", required: ["control_ordinary_week_daily_once_per_day", "daily_0330_fires_once_over_the_25_oct_2026_fall_back", "daily_0330_fires_once_over_the_28_mar_2027_spring_forward", "control_a_week_asleep_catches_up_once_with_run_once_and_skips_once_with_skip"] },
  ]
  for (const target of targets) {
    const result = await runProcessToCompletion(cargo, ["test", "--release", "--locked", "--offline", "--all-features", "-p", "codevalanche-automation-delivery", "--test", target.name, "--", "--test-threads=1"], {
      cwd: WORKSPACE,
      deadlineMs: 180_000,
      label: `CF13 live Rust ${target.name}`,
      extraEnv: { CARGO_TARGET_DIR: getEnvironment().CARGO_TARGET_DIR ?? path.join(WORKSPACE, "target"), CARGO_NET_OFFLINE: "true", CARGO_BUILD_JOBS: "2" },
    })
    assert.equal(result.exitCode, 0, result.log)
    // Standard capture keeps native println output out of each case's status
    // line. Only stdout grades the native receipt; stderr stays diagnostic.
    t.diagnostic(`${target.name}: ${requireExecutedRustTarget(result.stdout, target.required)} executed cases`)
  }

  const scratch = await fs.mkdtemp(path.join(os.tmpdir(), "cf13-native-json-"))
  t.after(() => fs.rm(scratch, { recursive: true, force: true }))
  const priorMinute = new Date(Date.now() - 60_000)
  const projection: CodevalancheDesktopAutomationDeliveryAuthorityProjection = {
    authorityId: `adv1:${"a".repeat(64)}:atm_cf13`, automationId: "atm_cf13",
    workspaceRootDigest: "a".repeat(64), revision: 1, fingerprint: "f".repeat(64),
    createdAtMs: 0, enabled: true, timeZone: "UTC",
    schedule: { preset: "daily", hour: priorMinute.getUTCHours(), minute: priorMinute.getUTCMinutes(), weekday: null },
    misfirePolicy: "run_once", retryPolicy: { strategy: "fixed", maxAttempts: 3, baseDelayMs: 1000, maxDelayMs: 1000, retryCanceled: false },
    cooldownUntilMs: null, definitionFingerprint: "d".repeat(64),
  }
  const client = createCodevalancheDesktopAutomationDeliveryClient({
    host: { kind: "explicit", executablePath: binaries["codevalanche-automation-delivery-host"]! },
    env: { CODEVALANCHE_DESKTOP_USER_DATA_DIR: scratch },
  })
  assert.equal((await client.upsertAuthority({ projection, legacyRunningRunIds: [] })).kind, "authority_upserted")
  assert.equal((await client.activateAuthority({ authorityId: projection.authorityId, fingerprint: projection.fingerprint, reconciledLegacyRunIds: [] })).kind, "authority_activated")
  assert.equal((await client.claimDue({ authorityId: projection.authorityId, fingerprint: projection.fingerprint, leaseOwnerId: "cf13-json-owner" })).kind, "no_due", "activation advances native high-water; past slots are not manufactured by TS")
  assert.equal((await client.claimDue({ authorityId: projection.authorityId, fingerprint: projection.fingerprint, leaseOwnerId: "cf13-json-owner-2" })).kind, "no_due")
})
