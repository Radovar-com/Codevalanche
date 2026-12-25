import assert from "node:assert/strict"
import { spawnSync } from "node:child_process"
import { existsSync, globSync, readFileSync } from "node:fs"
import path from "node:path"
import test from "node:test"
import { fileURLToPath } from "node:url"

import {
  AUTHORITATIVE_PRODUCT_TEST_LANES,
  enumerateCodevalancheProductTests,
} from "../../scripts/codevalanche-product-test-inventory.mjs"
import { listUncoveredProductTests } from "../../scripts/test-uncovered.mjs"
import { readVerificationScripts } from "../../scripts/testing/verification-suites.mjs"

const REPO_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "../..")

const RETIRED_ELECTRON_EXECUTABLE_PATHS = [
  "playwright.codevalanche-session-recovery.config.ts",
  "scripts/attest-codevalanche-desktop-packaged-codex.mjs",
  "scripts/codevalanche-auth-standalone-evidence.mjs",
  "scripts/codevalanche-desktop-unpacked-smoke-payload.mjs",
  "scripts/codevalanche-session-recovery-packaged-artifact.mjs",
  "scripts/super-regression/drill-packaged.mjs",
  "scripts/super-regression/run-e2e.mjs",
  "scripts/verify-codevalanche-desktop-kernel-host-unpacked.mjs",
  "scripts/verify-codevalanche-desktop-packaged-artifact.mjs",
  "scripts/verify-codevalanche-session-recovery-packaged-app.mjs",
  "tests/codevalanche-desktop-packaged-artifact-policy.test.mts",
  "tests/codevalanche-desktop-unpacked-smoke-payload.test.mts",
  "tests/codevalanche-kernel-host-unpacked-verify.test.mts",
  "tests/e2e/codevalanche-session-recovery-packaged.spec.ts",
  "tests/super-regression/e2e/journeys-live.mjs",
  "tests/super-regression/e2e/journeys.mjs",
  "tests/super-regression/e2e/packaged-app.mjs",
  "tests/super-regression-journey-wiring.test.mts",
] as const

/**
 * `node --test` is silent about arguments it cannot resolve: a named file that
 * does not exist prints "Could not find" and the run still exits 0, and a glob
 * that matches nothing simply contributes no files. Both make a lane quietly
 * smaller than its author believes, and CI stays green over the gap.
 *
 * These tests make the lane manifest self-checking: every file a lane names
 * must exist, and every pattern a lane carries must match something.
 */

/** The verification recipes that actually execute tests. */
const TEST_LANES = [
  "test:typescript-strict",
  "pretest",
  "test",
  "test:conexiuni-ai",
  // `pretest` invokes both of these, so a file named only here WAS running
  // while being invisible to this gate — a lane that executes tests but is not
  // declared cannot be checked.
  "test:current-contracts",
  "test:motion-remediation",
  "test:desktop-customization",
  // The measured-fast half of the release complement, moved out of
  // `npm run regression` and chained from `pretest`. Split in two because the
  // fast lane had reached the Windows command-line limit: `npm test` failed
  // outright with "The command line is too long" at 21k characters of file
  // names, against an 8191-character ceiling.
  "test:complement-fast-1",
  "test:complement-fast-2",
  // The third leaf, added when the 31 release-complement files nothing ran were
  // repaired: 20 of them are deterministic and finish in well under five
  // seconds, and there was no room left in the other two lanes (fast-1 sits at
  // 7,155 characters and fast-2 at 6,818, against Windows' 8,191-character
  // ceiling). A leaf that executes tests and is not declared here cannot be
  // checked, which is this suite's whole rule.
  "test:complement-fast-3",
  "test:codevalanche-v2",
  "regression",
  "test:accounts",
  "test:diagnostics",
  "test:onboarding",
  "test:recovery",
  "test:desktop-mobile-contracts",
  "test:local-ai-vendor-acquisition",
  "test:local-architecture",
] as const

const FAST_TEST_LANES = TEST_LANES.filter(
  (lane) => lane !== "test:codevalanche-v2" && lane !== "regression",
)

/**
 * Regression files whose fast-lane ownership must remain literal. A broad
 * family glob would let a rename silently remove the test while the lane stayed
 * green, so each entry names both the file and its one expected owner.
 */
const REQUIRED_FAST_LANE_OWNERS = {
  "tests/agents/codevalanche-queue-permission-claim.test.mts": "test:desktop-customization",
  "tests/chat/codevalanche-queue-permission-composer.test.mts": "test:desktop-customization",
  "tests/adapters/codevalanche-native-run-publication.test.mts": "test:desktop-customization",
  "tests/agents/codevalanche-desktop-computer-use-approval-lifetime.test.mts": "test:complement-fast-1",
  "tests/codevalanche-studio-permission-catalog-mounted.test.mts": "test:complement-fast-3",
  "tests/updates/codevalanche-desktop-app-update-preference.test.mts": "test:desktop-customization",
  "tests/components/codevalanche-about-update-preference.test.mts": "test:desktop-customization",
  "tests/updates/codevalanche-desktop-app-update-lifecycle.test.mts": "test:desktop-customization",
  "tests/updates/codevalanche-desktop-cli-update-package.test.mts": "test:desktop-customization",
  // codevalanche-desktop-app-update-restart-authority and
  // codevalanche-desktop-windows-power RETIRED 2026-08-30 with the Electron
  // shell they drove (staged-install.cjs / windows-power.cjs); the update
  // restart and power authorities are Rust, pinned by the shell crate's tests.
  "tests/codevalanche-studio-queued-steer-compact-mounted.test.mts": "test:desktop-customization",
  // QA lot 2026-09-13 (fix/qa-queue-settings-20260913) + the two run-history
  // patches: owned by desktop-customization; the dispatch-pause test stays with
  // `npm test`, which already selects it (a second owner made npm test pay twice).
  "tests/chat/codevalanche-conversation-delete-selection.test.mts": "test:desktop-customization",
  // codevalanche-desktop-runtime-inventory-presentation-pressure RETIRED
  // 2026-11-04 (c0c9923c0) with the Node runtime-inventory owner it drove.
  "tests/settings/codevalanche-desktop-settings-read-cancellation.test.mts": "test:desktop-customization",
} as const

/**
 * These are intentionally literal rather than family globs. A product test is
 * a release contract, and deleting or forgetting one must make this guard red
 * instead of shrinking a pattern's match set. All of these files are
 * host-independent hermetic contracts: their requirement set is therefore
 * explicitly empty. Physical-device acceptance belongs to the receipt
 * coordinator, not to these loopback/model contracts.
 */
const NEW_OFFICIAL_LANES = {
  "test:desktop-customization": {
    requirements: [] as const,
    files: [
      "tests/agents/codevalanche-queue-permission-claim.test.mts",
      "tests/chat/codevalanche-queue-permission-composer.test.mts",
      "tests/adapters/codevalanche-native-run-publication.test.mts",
      // Lot 4 / 4D: the Settings sections' deferral and the single Local AI
      // status resource. Both are about what the dialog costs per visit, which
      // is what this lane grades.
      // P5 (2026-09-12): what the models route waits for before it answers, and
      // what it publishes while a provider is still being read. Same question
      // this lane already grades for Settings — the cost of the first answer —
      // measured for the composer instead of the dialog.
      "tests/settings/codevalanche-studio-settings-change-isolation.test.mts",
      "tests/git/codevalanche-studio-navigation-isolation.test.mts",
      // Lot 3 (2026-09-12): the conversation resource and the deferred project
      // switch joined the lane with the navigation isolation they extend.
      "tests/chat/codevalanche-studio-conversation-switch-cache.test.mts",
      "tests/chat/codevalanche-studio-peer-message-presentation.test.mts",
      // Lane P6 (2026-09-12): what a poll of the Running route costs. The row
      // cache is keyed per RUN so one append rebuilds one row instead of all 27,
      // and the answer carries a validator so an unchanged list is a 304 -- and
      // one tenant's validator can never revalidate another's request. Both
      // belong in the lane that grades what a surface costs per visit.
      "tests/chat/codevalanche-studio-submit-concurrency.test.mts",
      "tests/chat/codevalanche-studio-async-conversation-isolation.test.mts",
      "tests/codevalanche-studio-background-run-continuity.test.mts",
      // H08 (mandate 13.2, lot D18): what an external LM Studio / OpenAI-
      // compatible endpoint is asked, how often, and how its silence is
      // classified. It grades the cost of a surface per visit exactly as the
      // rest of this lane does - the models answer pays this probe.
      // codevalanche-app-icon (components), codevalanche-keyboard-keymap and
      // codevalanche-desktop-cli-update-ipc RETIRED 2026-08-30 with the
      // Electron modules they drove (app-icon.cjs, menu-keymap.cjs,
      // cli-update.cjs); their authorities are Rust (AppIconStore, the menu
      // keymap store, cli_update.rs), pinned in the shell crate.
      "tests/chat/codevalanche-desktop-composer-shortcuts.test.mts",
      "tests/components/codevalanche-archive-automation-save-failure.test.mts",
      "tests/updates/codevalanche-desktop-app-update-preference.test.mts",
      "tests/components/codevalanche-about-update-preference.test.mts",
      "tests/updates/codevalanche-desktop-app-update-lifecycle.test.mts",
      // H26 (mandate 12.5, lot D18): one owner of the update state, monotonic
      // snapshots, and what the surfaces cost per minute. It sits beside the
      // lifecycle it ticks, in the lane that grades per-visit cost.
      "tests/updates/codevalanche-desktop-update-state-owner.test.mts",
      "tests/codevalanche-studio-queued-steer-compact-mounted.test.mts",
      "tests/updates/codevalanche-desktop-cli-update-availability.test.mts",
      "tests/updates/codevalanche-desktop-cli-update-package.test.mts",
      // Lot C — C3: CLI sign-in in the bottom terminal (Q21).
      // Lot D — D5 (Q82): the terminal's real requests are the fixture the Rust
      // validator checks (desktop/src-tauri/tests/pty_client_request_composition.rs).
      "tests/agents/codevalanche-studio-steer-pickup-proof.test.mts",
      "tests/chat/codevalanche-studio-composer-follow-up-notice.test.mts",
      // Lane P4: what an EXISTING profile does across this wave's upgrade, and
      // what the installed 0.2.7187 reader does with the files this wave writes.
      // Named literally because it carries the only two durable-shape changes of
      // the wave; a rename that silently dropped it would take the rollback
      // proofs with it.
      "tests/codevalanche-profile-upgrade-rollback.test.mts",
      "tests/voice/codevalanche-annotate-composer-chips-mounted.test.mts",
      // Plan P3 (2026-09-12): return from sleep and reconnection, driven as one
      // timeline. The mounted half joins the lane that already grades what a
      // resume costs the Studio; the resource and burst halves are plain Node
      // and sit beside it so a single lane answers the whole criterion.
      "tests/chat/codevalanche-wake-reconnect-timeline.test.mts",
      // QA lot 2026-09-13 (fix/qa-queue-settings-20260913): queue Clear/Retry,
      // conversation delete selection, Settings read cancellation, hidden Setup
      // Guide observation, inventory presentation pressure, and the two run-
      // history patches (scoped+authorized replay; refresh bound to state changes).
      // The inventory presentation pressure test RETIRED 2026-11-04 (c0c9923c0)
      // with the Node runtime-inventory owner it drove.
      "tests/chat/codevalanche-conversation-delete-selection.test.mts",
      "tests/settings/codevalanche-desktop-settings-read-cancellation.test.mts",
      // Reviewer N1 (2026-09-13): Stop aborts before the queue pause; a pause failure is reported, not a 500.
      "tests/updates/codevalanche-codex-engine-update-retry.test.mts",
      "tests/adapters/codevalanche-desktop-power-sources.test.mts",
      "tests/voice/codevalanche-voice-host-speaker.test.mts",
      "tests/settings/codevalanche-desktop-menu-keyboard-mounted.test.mts",
      "tests/localization/codevalanche-settings-live-locale-mounted.test.mts",
    ],
  },
  "test:diagnostics": {
    requirements: [] as const,
    // 2026-11-04 (7779b7aaf, item 29): the diagnostics report service, the pack
    // and their Node twins were deleted for one "Export logs" action, and 17 of
    // this lane's files went with the code they tested. The lane runs the rest.
    files: [
      "tests/diagnostics/astra54-logging-privacy.test.mts",
      "tests/diagnostics/codevalanche-diagnostics-redaction-hardening.test.mts",
      "tests/diagnostics/codevalanche-diagnostics-redaction.test.mts",
    ],
  },
  "test:onboarding": {
    requirements: [] as const,
    files: [
      "tests/chat/codevalanche-onboarding-composer-permission-wiring.test.mts",
      "tests/agents/codevalanche-onboarding-navigation-recovery.test.mts",
      "tests/settings/codevalanche-onboarding-permissions.test.mts",
      "tests/localization/codevalanche-onboarding-locale-accessibility-mounted.test.mts",
    ],
  },
  "test:recovery": {
    requirements: [] as const,
    files: [
      "tests/agents/codevalanche-recovery-autosave-coordinator.test.mts",
      "tests/codevalanche-recovery-forced-crash.test.mts",
      "tests/agents/codevalanche-recovery-interrupted-run-report.test.mts",
      "tests/agents/codevalanche-recovery-restore-route.test.mts",
      "tests/agents/codevalanche-recovery-run-pointer-carry.test.mts",
      "tests/agents/codevalanche-recovery-runtime-adapters.test.mts",
      "tests/agents/codevalanche-recovery-session-snapshot-store.test.mts",
      "tests/agents/codevalanche-recovery-stale-restore-degrades.test.mts",
      "tests/agents/codevalanche-recovery-state-machine.test.mts",
      "tests/codevalanche-recovery-stop-verification.test.mts",
      "tests/agents/codevalanche-recovery-view-model.test.mts",
      "tests/agents/codevalanche-recovery-writer-identity.test.mts",
    ],
  },
  "test:desktop-mobile-contracts": {
    requirements: [] as const,
    files: [
      "desktop/bridge/__tests__/lan-pairing.test.mjs",
      "tests/settings/codevalanche-desktop-settings-backup-field-survival.test.mts",
    ],
  },
  "test:local-ai-vendor-acquisition": {
    requirements: [] as const,
    files: ["tests/local-models/codevalanche-desktop-llama-server-vendor-acquisition.test.mts"],
  },
  // 2026-10-14: the local-model architecture contracts (terminal contract,
  // managed preparation, the
  // native Codex replay against the npm-installed codex binary, and the local
  // performance/capacity/receipt readers). Chained from `npm test`.
  "test:local-architecture": {
    requirements: [] as const,
    files: [
      "tests/adapters/astra90-local-stream-terminal.test.mts",
      "tests/chat/codevalanche-conversation-discovery-snapshot-hydration.test.mts",
      "tests/chat/codevalanche-handoff-coverage-gaps.test.mts",
      // codevalanche-runtime-inventory-cache-write-failure RETIRED 2026-11-04
      // (c0c9923c0) with the Node runtime-inventory owner it drove.
      "tests/agents/codevalanche-studio-model-discovery-failure-recovery.test.mts",
      "tests/local-models/codevalanche-managed-local-round-lease.test.mts",
      "tests/local-models/codevalanche-managed-local-preparation.test.mts",
    ],
  },
} as const

type LaneArg = { lane: string; token: string; isPattern: boolean }

function escapeRegExp(value: string): string {
  return value.replace(/[|\\{}()[\]^$+*?.]/gu, "\\$&")
}

function readScripts(): Record<string, string> {
  return readVerificationScripts(REPO_ROOT)
}

/** Internal descendants execute as their existing public owner, not new lanes. */
function commandsForLane(lane:string,scripts:Record<string,string>,owner=lane,stack:string[]=[]):string[] {
  assert.ok(scripts[lane],`missing internal test script: ${lane}`)
  assert.ok(!stack.includes(lane),`cyclic internal test scripts: ${[...stack,lane].join(" -> ")}`)
  return scripts[lane].split(/\s*&&\s*/u).flatMap(command=>{
    const batch = /^node scripts\/testing\/run-batches\.mjs (.+)$/u.exec(command.trim())
    if (batch) return batch[1]!.split(/\s+/u).flatMap(target => commandsForLane(target, scripts, owner, [...stack, lane]))
    const target=/^npm run ([A-Za-z0-9:_.-]+)$/u.exec(command.trim())?.[1]
    return target&&(target===owner||target.startsWith(`${owner}:part-`))
      ? commandsForLane(target,scripts,owner,[...stack,lane]) : [command]
  })
}

test("the build-time ip-address overlay source is exact and lockfile-backed", () => {
  const pkg = JSON.parse(readFileSync(path.join(REPO_ROOT, "package.json"), "utf8")) as {
    devDependencies?: Record<string, string>
  }
  const lock = JSON.parse(readFileSync(path.join(REPO_ROOT, "package-lock.json"), "utf8")) as {
    packages?: Record<string, {
      version?: string
      resolved?: string
      integrity?: string
      devDependencies?: Record<string, string>
    }>
  }

  assert.equal(pkg.devDependencies?.["ip-address"], "10.7.4", "the build overlay cannot float to another version")
  assert.equal(lock.packages?.[""]?.devDependencies?.["ip-address"], "10.7.4")
  assert.equal(lock.packages?.["node_modules/ip-address"]?.version, "10.7.4")
  assert.match(lock.packages?.["node_modules/ip-address"]?.resolved ?? "", /\/ip-address-10\.7\.4\.tgz$/u)
  assert.match(lock.packages?.["node_modules/ip-address"]?.integrity ?? "", /^sha512-/u)
})

/**
 * Every test-path argument a lane passes to `node --test`, quoted or bare.
 * Quoted arguments are globs the runner expands itself; bare ones are paths
 * the shell already expanded (or failed to).
 */
function laneArgs(): LaneArg[] {
  const scripts = readScripts()
  const args: LaneArg[] = []
  for (const lane of FAST_TEST_LANES) {
    const command = scripts[lane]
    if (!command) continue
    // Test files do not all live under `tests/`. The bridge suite is at
    // `desktop/bridge/__tests__/*.test.mjs`, and requiring the literal `tests/`
    // prefix made every one of them invisible here — so a lane naming a DELETED
    // bridge test would have slipped through this gate entirely.
    for (const leaf of commandsForLane(lane,scripts)) for (const match of leaf.matchAll(
      /"([^"]*(?:tests\/|__tests__\/)[^"]*)"|(?<![\w"/-])((?:tests|desktop)\/\S*\.test\.\w+)/g,
    )) {
      const token = match[1] ?? match[2]
      if (!token) continue
      args.push({ lane, token, isPattern: token.includes("*") })
    }
  }
  return args
}

function expand(pattern: string): string[] {
  return globSync(pattern, { cwd: REPO_ROOT })
    .map((entry) => entry.replace(/\\/gu, "/"))
    .sort()
}

function expandedFilesForLane(lane: string): string[] {
  return laneArgs()
    .filter((arg) => arg.lane === lane)
    .flatMap((arg) => (arg.isPattern ? expand(arg.token) : [arg.token]))
    .sort()
}

function nodeTestInvocationPrefix(lane: string): string[] {
  const prefixes=commandsForLane(lane,readScripts()).filter(command=>/^node\s/u.test(command.trim())).map(command=>{
    const tokens=command.trim().split(/\s+/u)
    const firstTestPath=tokens.findIndex(token=>/^(?:tests|desktop)\/.+\.test\.\w+$/u.test(token))
    assert.ok(firstTestPath>0,`${lane} must invoke node --test with an explicit test path`)
    return tokens.slice(0,firstTestPath)
  })
  assert.ok(prefixes.length>0)
  for(const prefix of prefixes)assert.deepEqual(prefix,prefixes[0],`${lane} internal invocation flags diverged`)
  return prefixes[0]
}

test("current contracts use two internal bounded commands with the exact canonical flags",()=>{
  const scripts=readScripts(),owner="test:current-contracts"
  assert.equal(scripts[owner],`npm run ${owner}:part-1 && npm run ${owner}:part-2`)
  const leaves=commandsForLane(owner,scripts)
  assert.equal(leaves.length,2)
  assert.deepEqual(nodeTestInvocationPrefix(owner),nodeTestInvocationPrefix("test"))
  for(const command of leaves){assert.ok(command.length<=8000);assert.match(command,/^node\s.*\s--test\s/u)}
  const files=expandedFilesForLane(owner)
  assert.equal(files.length,new Set(files).size,"internal aliases must not duplicate a public lane file")
})

test("internal lane resolution refuses missing/cyclic targets and does not broaden other public owners",()=>{
  const scripts={owner:"npm run owner:part-1 && npm run owner:part-2","owner:part-1":"node --test tests/a.test.mts","owner:part-2":"node --test tests/b.test.mts",other:"node --test tests/other.test.mts"}
  assert.deepEqual(commandsForLane("owner",scripts),[scripts["owner:part-1"],scripts["owner:part-2"]])
  assert.deepEqual(commandsForLane("owner",{...scripts,owner:"npm run other"}),["npm run other"])
  assert.throws(()=>commandsForLane("owner",{...scripts,owner:"npm run owner:part-missing"}),/missing internal/u)
  assert.throws(()=>commandsForLane("owner",{...scripts,"owner:part-1":"npm run owner"}),/cyclic internal/u)
  assert.throws(()=>commandsForLane("owner",{...scripts,"owner:part-1":"npm run owner:part-2","owner:part-2":"npm run owner:part-1"}),/cyclic internal/u)
})

test("every lane is declared and non-empty", () => {
  const scripts = readScripts()
  for (const lane of TEST_LANES) {
    assert.ok(scripts[lane], `the verification catalog must declare the ${lane} lane`)
  }
  assert.ok(laneArgs().length > 0, "no lane passes a test path — the parser is wrong, not the lanes")
})

test("npm commands leave room under the Windows shell command-line limit", () => {
  // npm invokes cmd.exe on Windows. Its quoting/wrapper consumes part of the
  // 8191-character budget; an 8190-character test script already fails before
  // Node starts. Keep a small margin and distribute tests across existing lanes.
  const oversized = Object.entries(readScripts())
    .filter(([, command]) => command.length > 8_000)
    .map(([lane, command]) => `${lane}: ${command.length} characters`)
  assert.deepEqual(oversized, [], "Move test arguments to an existing shorter lane before adding more.")
})

test("the Tauri-only product exposes no executable Electron test or evidence lane", () => {
  const scripts = readScripts()
  for (const retired of [
    "superreg:packaged",
    "superreg:e2e",
    "test:e2e:macos-packaged-recovery",
  ]) {
    assert.equal(scripts[retired], undefined, `${retired} still advertises the deleted Electron shell`)
  }
  for (const retired of RETIRED_ELECTRON_EXECUTABLE_PATHS) {
    assert.equal(existsSync(path.join(REPO_ROOT, retired)), false, `${retired} still executes a deleted Electron path`)
  }

  const superRegression = readFileSync(path.join(REPO_ROOT, "scripts/super-regression/run.mjs"), "utf8")
  assert.doesNotMatch(superRegression, /packaged-local|packaged-e2e|runPackagedE2E|dist-electron/u)
  // RENAMED 2026-09-05. generate-codevalanche-app-icons.mjs drew only two of
  // the three tiles and left the shipped default as the retired swoosh, so it
  // was replaced by generate-codevalanche-brand-assets.mjs, which renders every
  // identity asset from public/codevalanche-mark.svg. The check is unchanged:
  // the generator writes into the Tauri app-icon directory, never into a
  // resurrected desktop/electron one.
  assert.equal(existsSync(path.join(REPO_ROOT, "scripts/generate-codevalanche-app-icons.mjs")), false)
  const iconGenerator = readFileSync(path.join(REPO_ROOT, "scripts/generate-codevalanche-brand-assets.mjs"), "utf8")
  assert.doesNotMatch(iconGenerator, /desktop\/electron/u)
  assert.match(iconGenerator, /desktop\/src-tauri\/app-icons/u)
})

test("required automation provenance coverage stays in the fast lane", () => {
  const ownership = new Map<string, string[]>()
  for (const lane of TEST_LANES) {
    for (const file of expandedFilesForLane(lane)) {
      ownership.set(file, [...(ownership.get(file) ?? []), lane])
    }
  }
  const mismatches = Object.entries(REQUIRED_FAST_LANE_OWNERS)
    .filter(([file, expectedLane]) => {
      const actual = ownership.get(file) ?? []
      return actual.length !== 1 || actual[0] !== expectedLane
    })
    .map(([file, expectedLane]) =>
      `${file}: expected exactly ${expectedLane}; actual=${(ownership.get(file) ?? []).join(",") || "none"}`)
  assert.deepEqual(mismatches, [], "automation provenance coverage cannot become dark or move to a slower lane")
})

test("new official lane manifest is explicit, complete, and matches its executable lane", () => {
  const allMapped = new Map<string, string[]>()
  const laneMismatches: string[] = []
  for (const [lane, manifest] of Object.entries(NEW_OFFICIAL_LANES)) {
    assert.deepEqual(manifest.requirements, [], `${lane} must declare its host requirements explicitly`)
    assert.ok(manifest.files.length > 0, `${lane} cannot be an empty official lane`)
    assert.equal(new Set(manifest.files).size, manifest.files.length, `${lane} repeats a file in its manifest`)
    for (const file of manifest.files) {
      assert.equal(existsSync(path.join(REPO_ROOT, file)), true, `${lane} manifest names a missing file: ${file}`)
      allMapped.set(file, [...(allMapped.get(file) ?? []), lane])
    }
    const actual = expandedFilesForLane(lane)
    const expected = [...manifest.files].sort()
    if (JSON.stringify(actual) !== JSON.stringify(expected)) {
      laneMismatches.push(`${lane}: expected=${JSON.stringify(expected)} actual=${JSON.stringify(actual)}`)
    }
  }
  assert.deepEqual(laneMismatches, [], "each official lane must execute exactly its checked-in manifest")
  const duplicated = [...allMapped.entries()]
    .filter(([, lanes]) => lanes.length !== 1)
    .map(([file, lanes]) => `${file} -> ${lanes.join(", ")}`)
  assert.deepEqual(duplicated, [], "a newly wired product test must have exactly one official lane")
})

test("every live newly wired file has exactly one owner across every fast lane", () => {
  const owners = new Map<string, string[]>()
  for (const lane of FAST_TEST_LANES) {
    for (const file of expandedFilesForLane(lane)) {
      owners.set(file, [...(owners.get(file) ?? []), lane])
    }
  }
  const mismatches: string[] = []
  for (const [expectedLane, manifest] of Object.entries(NEW_OFFICIAL_LANES)) {
    for (const file of manifest.files) {
      const actual = owners.get(file) ?? []
      if (actual.length !== 1 || actual[0] !== expectedLane) {
        mismatches.push(`${file}: expected exactly ${expectedLane}; actual=${actual.join(",") || "none"}`)
      }
    }
  }
  assert.deepEqual(mismatches, [], "a live newly wired file cannot execute in zero or multiple official lanes")
})

test("every new ordinary lane uses the canonical contained-FS Node invocation", () => {
  const canonical = nodeTestInvocationPrefix("test")
  const mismatches = Object.keys(NEW_OFFICIAL_LANES)
    .filter((lane) => JSON.stringify(nodeTestInvocationPrefix(lane)) !== JSON.stringify(canonical))
    .map((lane) => `${lane}: ${JSON.stringify(nodeTestInvocationPrefix(lane))}`)
  assert.deepEqual(
    mismatches,
    [],
    `new ordinary lanes must retain the canonical invocation ${JSON.stringify(canonical)}`,
  )
})

test("every test file a lane NAMES exists on disk", () => {
  const missing = laneArgs()
    .filter((arg) => !arg.isPattern && !existsSync(path.join(REPO_ROOT, arg.token)))
    .map((arg) => `${arg.lane} -> ${arg.token}`)

  assert.deepEqual(
    missing,
    [],
    "node --test prints 'Could not find' for these and still exits 0, so the lane silently shrank",
  )
})

test("every glob a lane carries matches at least one file", () => {
  const empty = laneArgs()
    .filter((arg) => arg.isPattern && expand(arg.token).length === 0)
    .map((arg) => `${arg.lane} -> ${arg.token}`)

  assert.deepEqual(empty, [], "a pattern that matches nothing is a lane believing it covers something")
})

test("no lane names the same test file twice", () => {
  const seen = new Map<string, string[]>()
  for (const arg of laneArgs()) {
    if (arg.isPattern) continue
    const key = `${arg.lane}::${arg.token}`
    seen.set(key, [...(seen.get(key) ?? []), arg.lane])
  }
  const duplicated = [...seen.entries()].filter(([, lanes]) => lanes.length > 1).map(([key]) => key)
  assert.deepEqual(duplicated, [], "a file named twice in one lane runs twice for no added coverage")
})

test("the npm test execution graph selects every file exactly once", () => {
  const owners = new Map<string, string[]>()
  for (const lane of ["pretest", "test", "test:current-contracts", "test:desktop-customization", "test:complement-fast-1", "test:complement-fast-2", "test:complement-fast-3"]) {
    for (const file of new Set(expandedFilesForLane(lane))) {
      owners.set(file, [...(owners.get(file) ?? []), lane])
    }
  }
  const duplicated = [...owners.entries()]
    .filter(([, lanes]) => lanes.length > 1)
    .map(([file, lanes]) => `${file} -> ${lanes.join(", ")}`)
  assert.deepEqual(duplicated, [], "npm test must not pay twice for the same product test file")
})

test("authoritative lanes plus release complements partition the product inventory exactly once", () => {
  const census = spawnSync(
    process.execPath,
    [
      path.join(REPO_ROOT, "scripts", "r300-gate-census.mjs"),
      "--json",
      "--show-covered",
      "--ignore-complement-runners",
      "--lanes",
      AUTHORITATIVE_PRODUCT_TEST_LANES.join(","),
    ],
    { cwd: REPO_ROOT, encoding: "utf8", windowsHide: true, maxBuffer: 256 * 1024 * 1024 },
  )
  assert.ok(census.status === 0 || census.status === 1, `authoritative census failed:\n${census.stderr}`)
  const record = JSON.parse(census.stdout) as {
    coveredTestFiles?: readonly { file: string; scripts: string[] }[]
  }
  const owners = new Map(
    (record.coveredTestFiles ?? []).map((entry) => [entry.file, [...entry.scripts]]),
  )
  for (const file of listUncoveredProductTests()) {
    owners.set(file, [...(owners.get(file) ?? []), "release-complement"])
  }

  const inventory = enumerateCodevalancheProductTests(REPO_ROOT)
  const missing = inventory.filter((file) => !owners.has(file))
  const duplicated = [...owners.entries()]
    .filter(([, lanes]) => lanes.length !== 1)
    .map(([file, lanes]) => `${file} -> ${lanes.join(", ")}`)
  const outsideInventory = [...owners.keys()].filter((file) => !inventory.includes(file))

  assert.deepEqual(missing, [], "every product test must have an authoritative owner")
  assert.deepEqual(duplicated, [], "authoritative owners and complements must be disjoint")
  assert.deepEqual(outsideInventory, [], "the partition cannot invent product tests")
  assert.equal(owners.size, inventory.length)
})

test("every test file on disk is covered by at least one lane, or is a KNOWN dark file", () => {
  // THE REVERSE DIRECTION, which is the one that was missing. The three checks
  // above all run lane -> disk: they catch a lane naming something that is gone.
  // Nothing ran disk -> lane, so a file that simply appeared and was never
  // named went dark by default and silently — which is exactly how fourteen
  // passing test files came to run in no lane at all.
  //
  // The dark BASELINE is the allow-list, deliberately: it may only shrink
  // (scripts/r300-dark-baseline.mjs), so this cannot be satisfied by adding
  // entries to it without that ratchet noticing.
  const baseline = JSON.parse(
    readFileSync(path.join(REPO_ROOT, "scripts", "r300-dark-baseline.json"), "utf8"),
  ) as { darkTestFiles: readonly string[] }
  const known = new Set(baseline.darkTestFiles)

  const census = spawnSync(
    process.execPath,
    [path.join(REPO_ROOT, "scripts", "r300-gate-census.mjs"), "--json", "--show-covered"],
    { cwd: REPO_ROOT, encoding: "utf8", windowsHide: true, maxBuffer: 256 * 1024 * 1024 },
  )
  assert.ok(census.status === 0 || census.status === 1, `gate census failed:\n${census.stderr ?? ""}`)
  const record = JSON.parse(census.stdout) as {
    coveredTestFiles?: readonly { file: string }[]
  }
  const covered = new Set((record.coveredTestFiles ?? []).map((entry) => entry.file))
  const onDisk = enumerateCodevalancheProductTests(REPO_ROOT)

  const uncovered = onDisk.filter((file) => !covered.has(file) && !known.has(file))
  assert.deepEqual(
    uncovered,
    [],
    "these test files run in no lane and are not in the dark baseline, so they execute nowhere and "
      + "nobody is told. Wire them into a lane — do NOT regenerate the baseline to hide them.",
  )
})
