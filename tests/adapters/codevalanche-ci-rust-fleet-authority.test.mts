import { prepareRustFleetVoiceFixtures, rustFleetVoiceEnvironment, rustFleetVoiceSteps } from "../../scripts/rust-fleet-voice-fixtures.mjs"
import { parseRustFleetPart, rustFleetPartPasses, rustFleetPassEnvironment, rustTestPrograms } from "../../scripts/rust-fleet-parts.mjs"
import { prepareRustFleetFrameFixtures } from "../../scripts/rust-fleet-frame-fixtures.mjs"
import { cargoRunTimes, stoppedTestRun } from "../../scripts/rust-fleet-test-results.mjs"
import { rustFleetTestEnvironment } from "../../scripts/rust-fleet-test-environment.mjs"
import assert from "node:assert/strict"
import { cpSync, existsSync, mkdtempSync, readFileSync, rmSync } from "node:fs"
import os from "node:os"
import path from "node:path"
import test from "node:test"

const workflow = readFileSync(".github/workflows/codevalanche-ci.yml", "utf8")
const fleetRunner = readFileSync("scripts/rust-fleet-gate.mjs", "utf8")

function job(name: string, nextName: string): string {
  const start = workflow.indexOf(`\n  ${name}:`)
  const end = workflow.indexOf(`\n  ${nextName}:`, start + 1)
  assert.notEqual(start, -1, `${name} job is absent`)
  assert.notEqual(end, -1, `${name} job has no ${nextName} boundary`)
  return workflow.slice(start, end)
}

test("G1: required Codevalanche CI installs the pinned toolchain and runs the whole Rust fleet", () => {
  const rust = job("rust-fleet", "codevalanche-ci-required")
  assert.match(rust, /runs-on: windows-latest/)
  assert.match(rust, /rustup toolchain install 1\.100\.1 --profile minimal/)
  assert.match(rust, /rustup default 1\.100\.1/)
  assert.match(rust, /npm run verifica:schimbarea -- --suita rust:fleet/)
  assert.doesNotMatch(rust, /continue-on-error:\s*true/)

  const required = workflow.slice(workflow.indexOf("\n  codevalanche-ci-required:"))
  assert.match(required, /needs:\s*[\s\S]*- rust-fleet/)
  assert.match(required, /if: always\(\)/)
  assert.match(required, /NEEDS_RESULTS: \$\{\{ join\(needs\.\*\.result, ' '\) \}\}/)
  assert.match(fleetRunner, /cargo \$\{testPass\.args\.join\(" "\)\} FAILED[\s\S]*outputTail\(testResult\)/)
})

test("the fleet prefetches its own locked workspaces before the full offline build and test", () => {
  const rust = job("rust-fleet", "node-pin")
  const selection = rust.indexOf("discoverRustFleet().workspaces")
  const fetch = rust.indexOf("cargo fetch --locked --manifest-path $manifest")
  const verification = rust.indexOf("npm run verifica:schimbarea -- --suita rust:fleet")
  assert.ok(selection >= 0 && selection < fetch && fetch < verification, "fetch each fleet manifest before the existing selector")
  assert.match(rust, /if \(\$LASTEXITCODE -ne 0\) \{ exit \$LASTEXITCODE \}\s*\n\s*if \(\$manifests\.Count -eq 0\)/u)
  assert.match(rust, /foreach \(\$manifest in \$manifests\) \{\s*cargo fetch --locked --manifest-path \$manifest\s*if \(\$LASTEXITCODE -ne 0\) \{ exit \$LASTEXITCODE \}/u)
  const frameTests = readFileSync("desktop/native/rust/browser-cdp/src/frames.rs", "utf8")
  assert.doesNotMatch(frameTests, /feature\s*=\s*"fn5-frame-corpus"/u, "the current frame tests are still included")
  assert.match(frameTests, /#\[cfg\(test\)\]/u)
})

const fleetBase = { outputDirectory: path.resolve("target/release"), root: path.resolve("roots"), node: "node-under-test" }

test("the Rust fleet tests get every fixture they ask for by name", () => {
  const env = rustFleetTestEnvironment({ ...fleetBase, env: { SystemRoot: "C:\\Windows" }, platform: "win32" })
  assert.equal(env.FN3_SYSTEM_ROOT, "C:\\Windows")
  assert.equal(env.FN3_ACTOR_FIXTURE, path.join(fleetBase.outputDirectory, "examples", "fn3_actor_probe.exe"))
  assert.equal(env.FN3_AGENT_HELPER, path.join(fleetBase.outputDirectory, "codevalanche-agent-process-host.exe"))
  assert.equal(env.CARGO_TARGET_DIR, path.resolve("target"))
  assert.equal(env.FN3_TEST_ROOT, fleetBase.root)
  assert.equal(rustFleetTestEnvironment({ ...fleetBase, checkoutRoot: "inside-checkout", env: {} }).FN4_TEST_ROOT, "inside-checkout")
  assert.equal(rustFleetTestEnvironment({ ...fleetBase, projectsRoot: "inside-checkout", env: {} }).FN1_TEST_ROOT, "inside-checkout")
  assert.equal(env.FN6_PROCESS_FIXTURE, path.join(fleetBase.outputDirectory, "examples", "fn6-process-fixture.exe"))
  assert.equal(env.FN4A_NODE_EXE, "node-under-test")
  assert.equal(env.FN3_TEST_NODE, "node-under-test")
})

test("a value the caller set wins, and Linux names no Windows folder", () => {
  const env = rustFleetTestEnvironment({ ...fleetBase, env: { FN3_TEST_NODE: "/pinned/node" }, platform: "linux" })
  assert.equal(env.FN3_TEST_NODE, "/pinned/node")
  assert.equal("FN3_SYSTEM_ROOT" in env, false)
  assert.ok(env.FN3_GEMINI_FIXTURE.endsWith("fn3_gemini_probe"))
})

test("the parts of the Rust fleet together run every test program exactly once", () => {
  const target = (name: string, extra = {}) => ({ name, kind: ["test"], ...extra })
  const programs = rustTestPrograms({ packages: [
    { targets: [target("b"), target("a"), { name: "lib", kind: ["lib"] }] },
    { targets: [target("c"), target("a"), target("d"), target("gated", { "required-features": ["x"] })] },
  ] })
  assert.deepEqual(programs, ["a", "b", "c", "d"])
  const args = ["test", "--release", "--workspace", "--no-fail-fast", "--offline"]
  const passes = [1, 2, 3].map(part => rustFleetPartPasses(args, [...programs, "turn_crashes"], { part, parts: 3 }))
  const whole = passes.map(part => part.filter(pass => !pass.includes("--")))
  const named = whole.flat(2).filter((arg, index, all) => all[index - 1] === "--test")
  assert.deepEqual(named.sort(), programs)
  assert.deepEqual(rustFleetPartPasses(args, programs, { part: 1, parts: 1 }).filter(pass => !pass.includes("--")).flat().filter((arg, index, all) => all[index - 1] === "--test"), programs)
  assert.ok(!whole[0]?.flat().includes("--test"), "the first part has the libraries and shares no test program")
  assert.equal(whole.flat().filter(pass => pass.includes("--doc")).length, 1)
  const excluded = passes[0]?.flatMap(pass => pass.filter((_, index) => pass[index - 1] === "--exclude")) ?? []
  const alone = passes.flat().filter(pass => !pass.includes("--workspace") && pass.includes("--bins")) ?? []
  assert.equal(excluded.length, 2)
  assert.deepEqual(alone.map(pass => pass[pass.indexOf("--package") + 1]), excluded, "what one run leaves out, the next ones have")
  assert.ok(passes.every(part => part[0]?.[0] === "build" && part[0].includes("--examples") && !part[0].includes("--no-fail-fast")))
})

test("the two longest groups of tests are shared case by case, and nothing of them is left out", () => {
  const parts = [1, 2, 3, 4, 5, 6]
  const all = [1, ...parts.map(part => part + 1)].map(part => rustFleetPartPasses(["test", "--workspace"], ["turn_crashes"], { part, parts: 7 }))
  assert.ok(!all[0]?.some(pass => pass.includes("--")), "the first part has the libraries and no share of the cases")
  const passes = all.slice(1)
  const shares = passes.map((part, index) => part.filter(pass => pass.includes("--") && !pass.includes("--skip"))
    .map(pass => ({ pass, env: rustFleetPassEnvironment(pass, {}, { part: index + 2, parts: 7 }) as Record<string, string> })))
  assert.ok(shares.every(share => share.length === 2))
  assert.deepEqual(shares.map(share => share[0]?.env.CV_TURN_PART), parts.map(part => `${part}/6`))
  const journal = readFileSync("desktop/native/rust/kernel/codevalanche-fs-journal/tests/turn_crashes.rs", "utf8")
  const missions = readFileSync("desktop/native/rust/codevalanche-missions/src/engine_level1_tests.rs", "utf8")
  const stories = shares.reduce((sum, share) => sum + Number(share[1]?.env.CODEVALANCHE_MISSIONS_GENERATED_CASES), 0)
  assert.ok(stories >= Number(/return Ok\((2_500)\)/u.exec(missions)?.[1]?.replace("_", "")), `${stories} stories`)
  // Only the tests that read their share may run in every part, and each of them must.
  const reading = (source: string, call: RegExp) => source.split(/^\s*#\[test\]$/mu).slice(1).filter(body => call.test(body)).map(body => /fn (\w+)/u.exec(body)?.[1] ?? "")
  const named = (source: string, start: string) => [...source.matchAll(/^\s*fn (\w+)/gmu)].map(match => match[1] ?? "").filter(name => name.includes(start))
  assert.deepEqual(reading(journal, /in campaign_points\(/u), named(journal, "crashes_"))
  assert.equal(named(journal, "crashes_").length, 3)
  assert.deepEqual(reading(missions, /run_events\(&events\)/u).filter(name => name.startsWith("generated_")), named(missions, "generated_mission_events_shard_"))
  assert.equal(named(missions, "generated_mission_events_shard_").length, 4)
  assert.deepEqual(passes.flat().filter(pass => pass.includes("--skip")).map(pass => pass.at(-1)), shares[0]?.map(share => share.pass.at(-1)), "their other tests run once")
})

test("the test programs are shared by the time they take, and the part with the other mission tests gets fewer", () => {
  const long = ["owned_services", "crash_kill", "n10_h2_compaction", "n10_h2_snapshot_memory", "n10_h2_pass_memory"]
  const programs = [...long, ...Array.from({ length: 620 }, (_, index) => `usual_${index}`)].sort()
  const mine = [2, 3, 4, 5, 6, 7].map(part => rustFleetPartPasses(["test", "--workspace"], programs, { part, parts: 7 })
    .flat().filter((arg, index, all) => all[index - 1] === "--test" && arg !== "turn_crashes"))
  assert.deepEqual(mine.flat().sort(), programs, "each program once")
  assert.ok(mine.every(names => long.filter(name => names.includes(name)).length <= 1), "no part has two of the longest")
  assert.ok(mine.slice(1).every(names => names.length > (mine[0]?.length ?? 0)))
  const sizes = mine.slice(3).map(names => names.length)
  assert.ok(Math.max(...sizes) - Math.min(...sizes) < 50, `uneven: ${sizes}`)
})

test("one component keeps its test files on the system disk, and every other run keeps the shared folder", () => {
  const local = mkdtempSync(path.join(os.tmpdir(), "fleet-system-disk-"))
  const env = { TEMP: "D:\\fast", TMP: "D:\\fast", LOCALAPPDATA: local }
  const passes = rustFleetPartPasses(["test", "--workspace"], [], { part: 1, parts: 5 })
  const own = passes.filter(pass => !pass.includes("--") && rustFleetPassEnvironment(pass, env, { part: 1, parts: 5 }, "win32") !== env)
  assert.equal(own.length, 1)
  assert.equal(rustFleetPassEnvironment(own[0]!, env, { part: 1, parts: 5 }, "win32").TEMP, path.win32.join(local, "codevalanche-ci-temp"))
  assert.equal(rustFleetPassEnvironment(own[0]!, env, { part: 1, parts: 5 }, "linux"), env)
})

test("the hosted parts are the ones the fleet command understands, and a wrong part is refused", () => {
  const rust = job("rust-fleet", "node-pin")
  const parts = /part: \[([\d, ]+)\]/u.exec(rust)?.[1]?.split(", ").map(Number) ?? []
  assert.ok(rust.includes(`CODEVALANCHE_RUST_FLEET_PART: \${{ matrix.part }}/${parts.length}`))
  assert.deepEqual(parts, parts.map((_, index) => index + 1))
  assert.deepEqual(parseRustFleetPart(`${parts.length}/${parts.length}`), { part: parts.length, parts: parts.length })
  assert.equal(parseRustFleetPart(undefined), null)
  assert.match(rust, /Precompile the Windows PowerShell assemblies/u)
  assert.match(rust, /\$fn3Root = Join-Path \$env:TEMP /u)
  for (const wrong of ["5/4", "0/4", "x"]) assert.throws(() => parseRustFleetPart(wrong), /not a part/u)
})

test("a part downloads only the voice models its own test programs use, each one once", () => {
  assert.deepEqual(rustFleetVoiceSteps(["fn1_history"]), [])
  assert.equal(rustFleetVoiceSteps(["fn4-voice-host", "fn4a-voice-native"]).length, 2)
  assert.equal(rustFleetVoiceSteps(["fn4a-voice-whisper", "fn4a-voice-differential"]).length, 2)
  for (const [script] of rustFleetVoiceSteps(["fn4-voice-host", "fn4-voice-real-transcription", "fn4a-voice-whisper"])) assert.ok(existsSync(script ?? ""), script)
  const env = rustFleetVoiceEnvironment(path.resolve("."))
  assert.equal(env.FN4_VOICE_ASSETS, env.CODEVALANCHE_NATURAL_VOICE_TEST_ASSETS)
  const ran: string[] = []
  const spawn = (command: string, args: string[], options: { env: object }) => {
    ran.push([command, ...args].join(" "))
    assert.deepEqual(options.env, { PATH: "kept" }, "another PowerShell's module list is not handed on")
    return { status: 0 }
  }
  prepareRustFleetVoiceFixtures({ programs: ["fn4-voice-real-transcription", "fn4a-voice-differential"], repoRoot: ".", env: { PATH: "kept", PSModulePath: "another" }, node: "node-under-test", spawn: spawn as never })
  assert.match(ran[0] ?? "", /^powershell\.exe .*-File tests\/voice\/fn4-prepare-runtime-assets\.ps1 -WhisperOnly$/u)
  assert.equal(ran[1], "node-under-test tests/voice/fn4a-voice-generate-corpus.mts")
})

test("a voice file whose server is briefly down is fetched again, three times at most", () => {
  const attempts = (answers: (number | null)[]) => {
    const pauses: number[] = []
    let ran = 0
    prepareRustFleetVoiceFixtures({ programs: ["fn4a-voice-native"], repoRoot: ".", env: {}, node: "node",
      spawn: (() => ({ status: answers[ran++], stderr: "Download failed: 503" })) as never, pause: (ms: number) => { pauses.push(ms) } })
    return { ran, pauses }
  }
  assert.deepEqual(attempts([0]), { ran: 1, pauses: [] })
  assert.deepEqual(attempts([1, 0]), { ran: 2, pauses: [15_000] })
  assert.deepEqual(attempts([1, 1, 1, 0]), { ran: 3, pauses: [15_000, 60_000] })
  assert.deepEqual(attempts([null, 0]), { ran: 1, pauses: [] }, "a step stopped by its time limit does not go again")
})

test("a test run stopped by its time limit names the tests that were still running", () => {
  const report = stoppedTestRun({ stdout: "test quick ... ok\ntest slow has been running for over 60 seconds\n",
    stderr: "   Compiling a\n     Running tests/slow.rs (slow.exe)\n", error: { code: "ETIMEDOUT" }, signal: "SIGTERM" }, ["test", "--release", "--lib", "--bins"])
  assert.match(report, /^cargo test --lib --bins was stopped before it ended \(ETIMEDOUT\)/u)
  assert.match(report, /test slow has been running/u)
  assert.match(report, /Running tests\/slow\.rs/u)
  assert.match(fleetRunner, /run\.status === null \? \[stoppedTestRun/u)
})

test("the browser frame tests find the recorded answers, their pages and the full browser", () => {
  const repoRoot = mkdtempSync(path.join(os.tmpdir(), "fleet-frames-"))
  const kept = "tests/adapters/fn5-browser-frames/recorded-baseline.json"
  try {
    cpSync(kept, path.join(repoRoot, kept))
    const env = prepareRustFleetFrameFixtures({ repoRoot, env: { FN5_CHROMIUM_HEADED: "full-browser" } })
    const frames = path.join(repoRoot, "scratchpad/fn5/frames")
    assert.deepEqual(env, { FN5_FRAME_BASELINE_DIR: path.join(frames, "recorded"), FN5_FRAME_CHROMIUM: "full-browser" })
    const recorded = JSON.parse(readFileSync(path.join(frames, "recorded/baseline.json"), "utf8"))
    const pin = JSON.parse(readFileSync("desktop/native/rust/browser-runtime/src/pinned-browser.json", "utf8"))
    assert.equal(recorded.engine.version, pin.browsers.find((browser: { name: string }) => browser.name === "chromium").browserVersion, "record again when the pinned browser changes")
    assert.ok(recorded.oopFrames.length > 0 && recorded.results.length > 0)
    for (const file of ["recorded/fixture.html", ...["main", "popup", "leaf-main", "leaf-popup"].map(name => `diagnostics-source/${name}.html`)]) {
      assert.match(readFileSync(path.join(frames, file), "utf8"), /^<!doctype html>/u, file)
    }
    assert.equal(prepareRustFleetFrameFixtures({ repoRoot, env: { FN5_FRAME_BASELINE_DIR: "mine" } }).FN5_FRAME_BASELINE_DIR, "mine")
  } finally {
    rmSync(repoRoot, { recursive: true, force: true })
  }
})

test("a hosted part says how long it built and which test programs took longest", () => {
  const run = {
    stderr: "   Compiling a\n    Finished `release` profile [optimized] target(s) in 12m 03s\n     Running tests\\quick.rs (quick.exe)\n     Running unittests src\\lib.rs (lib.exe)\n",
    stdout: "test result: ok. 2 passed; 0 failed; 0 ignored; 0 measured; 0 filtered out; finished in 0.50s\ntest result: FAILED. 1 passed; 1 failed; 0 ignored; 0 measured; 0 filtered out; finished in 61.20s\n",
  }
  assert.deepEqual(cargoRunTimes(run, ["test", "--release", "--test", "quick", "--lib"]).split("\n"), [
    "cargo test --release --lib: built in 12m 03s, 2 test programs ran for 62s", "  61.2s  src\\lib.rs", "  0.5s  tests\\quick.rs",
  ])
  const child = "test result: ok. 1 passed; 0 failed; 0 ignored; 0 measured; 4 filtered out; finished in 0.10s\n"
  assert.match(cargoRunTimes({ ...run, stdout: child + run.stdout }, ["test"]), /61\.2s {2}src\\lib\.rs/u, "a program started again by its own test is not counted")
  assert.match(cargoRunTimes({ ...run, stdout: run.stdout.split("\n")[1] + "\n" }, ["test"]), /61\.2s {2}\?/u, "a missing result never puts a time beside the wrong program")
  assert.match(cargoRunTimes({ stdout: null, stderr: null }, ["build"]), /built in unknown, 0 test programs/u)
  assert.match(fleetRunner, /if \(fleetPart\) testRuns\.forEach\(.*cargoRunTimes/u)
})
