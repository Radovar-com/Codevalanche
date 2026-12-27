import assert from "node:assert/strict"
import { createHash } from "node:crypto"
import { execFileSync } from "node:child_process"
import { mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import path from "node:path"
import test from "node:test"
import { publicRootCommit, addSources, collectCorpusSources, expectedConversations, readBank, verifyBank, verifyOracleRoot, writeBank } from "../../scripts/astra123/replay-bank.mts"
import { createConversation } from "../../scripts/astra123/conversations.mts"
import { foldCodevalancheAgentRunSteps } from "../../lib/agent/codevalancheAgentRunSteps.ts"

test("Astra123 corpus inventories repository CLI fixtures and provider-test frames without executing them", () => {
  const sources = collectCorpusSources()
  assert.ok(sources.length > 10)
  assert.ok(sources.some(source => source.source.includes("claude-2.1.287-real-frames")))
  assert.ok(sources.some(source => source.source.includes("codex-cli-provider")))
  assert.ok(sources.some(source => source.source.includes("local-engine-facade/captured")))
  assert.deepEqual(collectCorpusSources(), sources)
  assert.ok(sources.some(source => source.reconstructed.length > 0))
  for (const source of sources) {
    assert.equal(source.reconstructed.length, source.unresolved.length)
    assert.match(source.sha256, /^[a-f0-9]{64}$/u)
    assert.ok(source.frames.length > 0 || source.unresolved.length > 0 || source.fixture)
  }
})

test("Astra123 deterministic semi-synthetic bank covers every extracted source and required scenario", () => {
  const sources = collectCorpusSources()
  const { conversations, unrecorded } = expectedConversations(sources)
  assert.deepEqual(unrecorded.map(source => source.source), [], "a new test with wire frames is recorded with: node scripts/astra123/replay-bank.mts add")
  assert.ok(conversations.length >= 300)
  assert.equal(new Set(conversations.map(item => item.id)).size, conversations.length)
  assert.deepEqual(expectedConversations(sources).conversations.map(item => item.id), conversations.map(item => item.id))
  assert.deepEqual([...new Set(conversations.map(item => item.provider))].sort(), ["claude", "codex", "local"])
  for (const scenario of ["tools", "error", "stop", "limit", "resume", "large_3mb"]) assert.ok(conversations.some(item => item.scenarios.includes(scenario)))
  assert.ok(conversations.some(item => item.events.some(event => JSON.stringify(event).length >= 3 * 1024 * 1024)))
  const included = new Set(conversations.flatMap(item => item.sources))
  const digest = value => createHash("sha256").update(JSON.stringify(value)).digest("hex")
  const frameHashes = new Set(conversations.flatMap(item => item.nativeFrames.map(digest)))
  assert.deepEqual(readBank().filter(item => item.provenance === "semi-synthetic").map(digest), conversations.map(digest), "the committed bank is exactly the deterministic generator output")
  for (const source of sources) {
    if (source.excludedReason) { assert.ok(!included.has(source.source), source.source); continue }
    assert.ok(included.has(source.source), source.source)
    for (const frame of [...source.frames, ...source.reconstructed]) {
      assert.ok(frameHashes.has(digest(frame.value)), `${source.source}:${frame.line}`)
    }
  }
  for (const item of conversations) assert.equal(item.provenance, "semi-synthetic")
})

test("Astra123 a new source gets a conversation of its own and leaves the others as they are", async () => {
  const directory = mkdtempSync(path.join(tmpdir(), "astra123-bank-"))
  try {
    const sources = collectCorpusSources()
    const recorded = readBank().filter(item => item.provenance === "semi-synthetic")
    writeFileSync(path.join(directory, "manifest.json"), JSON.stringify({ format: "astra123.chat-replay.v1", baseline: "public-root", conversations: [] }))
    writeFileSync(path.join(directory, "sources.json"), readFileSync(new URL("../../scripts/astra123/bank/sources.json", import.meta.url)))
    const extra = { ...sources.find(source => source.frames.length > 0)!, source: "tests/aaa-first-by-name.test.mts", excludedReason: undefined }
    const before = expectedConversations([extra, ...sources], directory)
    assert.deepEqual(before.unrecorded.map(source => source.source), [extra.source], "it is named until it is recorded")
    assert.deepEqual(await addSources(directory, [extra, ...sources]), [extra.source])
    const after = expectedConversations([extra, ...sources], directory)
    assert.deepEqual(after.unrecorded, [])
    assert.deepEqual(after.conversations.slice(0, -1).map(item => JSON.stringify(item)), recorded.map(item => JSON.stringify(item)))
    assert.deepEqual(JSON.stringify(after.conversations.at(-1)), JSON.stringify(readBank(directory)[0]))
    assert.deepEqual(after.conversations.at(-1)!.sources, [extra.source])
    assert.deepEqual(await addSources(directory, [extra, ...sources]), [], "nothing is recorded twice")
    assert.equal((await verifyBank(directory)).conversations, 1)
  } finally { rmSync(directory, { recursive: true, force: true }) }
})

test("Astra123 frozen bank verifies every prefix and refuses a changed reference or conversation", async () => {
  const result = await verifyBank()
  assert.ok(result.conversations >= 300)
  assert.ok(result.prefixes > result.conversations)
  const directory = mkdtempSync(path.join(tmpdir(), "astra123-bank-"))
  try {
    const entries = readBank().slice(0, 1)
    await writeBank(directory, entries, { captureReferences: true })
    assert.equal((await verifyBank(directory)).conversations, 1)
    const dataFile = path.join(directory, `${entries[0].id}.json.gz`)
    const original = readFileSync(dataFile)
    rmSync(dataFile)
    const outside = path.join(directory, "outside.gz")
    writeFileSync(outside, original)
    symlinkSync(outside, dataFile)
    await assert.rejects(verifyBank(directory), /bank_symlink/u)
    rmSync(dataFile)
    writeFileSync(dataFile, original)
    const manifest = JSON.parse(readFileSync(path.join(directory, "manifest.json"), "utf8"))
    manifest.conversations[0].referenceSha256 = "0".repeat(64)
    writeFileSync(path.join(directory, "manifest.json"), JSON.stringify(manifest))
    await assert.rejects(verifyBank(directory), /reference_digest/u)
  } finally { rmSync(directory, { recursive: true, force: true }) }
})

test("Astra123 adapts recorded Codex exec-json command items into replayed tool steps", () => {
  const conversation = createConversation("recorded-exec", "codex", [
    { type: "item.started", item: { id: "cmd", type: "command_execution", command: "printf fixture", status: "in_progress" } },
    { type: "item.completed", item: { id: "cmd", type: "command_execution", command: "printf fixture", aggregated_output: "fixture", status: "completed", exit_code: 0 } },
  ], ["tools"])
  const steps = foldCodevalancheAgentRunSteps(conversation.events)
  assert.ok(steps.totalStepCount > 0)
})

test("Astra123 includes all three Codex rollout streams and classifies non-wire fixtures explicitly", () => {
  const sources = collectCorpusSources()
  const rollouts = sources.filter(source => source.source.includes("codex-rollout-01561") && source.source.endsWith(".jsonl"))
  assert.equal(rollouts.length, 3)
  for (const source of rollouts) assert.ok(source.frames.length >= 13)
  for (const source of sources) if (source.frames.length + source.reconstructed.length === 0) assert.ok(source.excludedReason, source.source)
})

test("Astra123 reconstructs source-local Codex item bindings and spreads as actual item shapes", () => {
  const source = collectCorpusSources().find(source => source.source === "tests/codevalanche-desktop-codex-answer-journal-writes.test.mts")!
  const frames = source.reconstructed.filter(({ value }) => value.method === "item/started" || value.method === "item/completed")
  assert.equal(frames.length, 4)
  for (const { value } of frames) {
    const item = (value.params as any).item
    assert.equal(typeof item.id, "string")
    assert.ok(["commandExecution", "agentMessage"].includes(item.type))
  }
})

test("Astra123 baseline capture refuses a modified oracle instead of labeling it as the public root", () => {
  const directory = mkdtempSync(path.join(tmpdir(), "astra123-oracle-"))
  try {
    const baseline = publicRootCommit()
    const first = execFileSync("git", ["ls-tree", "-r", baseline, "lib"], { encoding: "utf8" }).split("\n")[0].split("\t")[1]
    const target = path.join(directory, first)
    mkdirSync(path.dirname(target), { recursive: true })
    writeFileSync(target, execFileSync("git", ["show", `${baseline}:${first}`]).toString() + "\n// changed oracle\n")
    assert.throws(() => verifyOracleRoot(directory), /oracle_source_mismatch/u)
  } finally { rmSync(directory, { recursive: true, force: true }) }
})

test("Astra123 reconstruction includes dynamic Codex error-method frames in sign-in and quota fixtures", () => {
  const sources = collectCorpusSources()
  for (const name of ["tests/codevalanche-codex-usage-limit-pause-f2.test.mts", "tests/codevalanche-codex-sign-in-refusal-f5.test.mts"]) {
    const source = sources.find(source => source.source === name)!
    assert.ok(source.reconstructed.some(({ value }) => value.method === "error"), name)
  }
})

test("Astra123 preserves slash-type native Codex frames and creator semantic history", () => {
  const conversation = createConversation("native-slash", "codex", [{ type: "item/completed", item: { id: "command", type: "commandExecution", command: "printf fixture", status: "completed", exitCode: 0 } }], ["tools"])
  assert.ok(foldCodevalancheAgentRunSteps(conversation.events).totalStepCount > 0)
})
