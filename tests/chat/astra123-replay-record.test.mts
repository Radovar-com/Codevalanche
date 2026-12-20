import assert from "node:assert/strict"
import { createHash } from "node:crypto"
import { spawnSync } from "node:child_process"
import { chmodSync, readFileSync, mkdtempSync, rmSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import path from "node:path"
import test from "node:test"
import { readBank, verifyBank } from "../../scripts/astra123/replay-bank.mts"
import { anonymizeRecording, recordConversation } from "../../scripts/astra123/record.mts"

test("Astra123 recorder removes keys, user paths, e-mails, file contents and untrusted property names", () => {
  const secrets = ["sk-ant-supersecret12345", "person@example.test", "C:\\Users\\Alice\\project\\secret.txt", "/home/alice/project", "PRIVATE FILE CONTENT", "MY_SECRET_PROPERTY"]
  const input = [
    { type: "assistant", session_id: "person@example.test", message: { content: [{ type: "text", text: secrets.join(" ") }, { type: "tool_use", id: "call-private", name: "Read", input: { file_path: secrets[2], api_key: secrets[0] } }] } },
    { type: "user", message: { content: [{ type: "tool_result", tool_use_id: "call-private", content: secrets[4] }] }, MY_SECRET_PROPERTY: "hidden" },
    { method: "item/agentMessage/delta", params: { delta: secrets.join(" "), threadId: "thread-private" } },
    { type: "system", cwd: secrets[3], apiKey: secrets[0], metadata: { email: secrets[1] } },
  ]
  const output = anonymizeRecording(input)
  const serialized = JSON.stringify(output)
  for (const secret of secrets) assert.ok(!serialized.includes(secret), secret)
  assert.ok(serialized.includes("tool_result"))
  assert.ok(serialized.includes("item/agentMessage/delta"))
  assert.equal((output[0] as any).message.content[1].id, (output[1] as any).message.content[0].tool_use_id)
  assert.deepEqual(anonymizeRecording(input), output)
})

test("Astra123 recorder appends anonymized real-origin captures and refuses fake provenance and duplicate captures", async () => {
  const directory = mkdtempSync(path.join(tmpdir(), "astra123-record-"))
  try {
    const frames = [{ type: "assistant", message: { content: [{ type: "text", text: "person@example.test secret" }] } }, { type: "result", subtype: "success", result: "PRIVATE FILE CONTENT" }]
    const receipt = await recordConversation({ bank: directory, provider: "claude", frames, officialCliVersion: "2.1.296", attestation: "official-cli-human-login" })
    assert.equal(receipt.provenance, "recorded-anonymized")
    const manifest = JSON.parse(readFileSync(path.join(directory, "manifest.json"), "utf8"))
    assert.equal(manifest.conversations[0].referenceOrigin, "current-product-at-recording")
    assert.equal((await verifyBank(directory)).conversations, 1)
    assert.ok(!JSON.stringify(readBank(directory)).includes("person@example.test"))
    await assert.rejects(recordConversation({ bank: directory, provider: "claude", frames, officialCliVersion: "2.1.296", attestation: "fake-login" as any }), /attestation/u)
    await assert.rejects(recordConversation({ bank: directory, provider: "claude", frames, officialCliVersion: "2.1.296", attestation: "official-cli-human-login" }), /duplicate/u)
  } finally { rmSync(directory, { recursive: true, force: true }) }
})

test("Astra123 record command imports fake CLI data with no raw content in its bank or output", async () => {
  const directory = mkdtempSync(path.join(tmpdir(), "astra123-record-cli-"))
  try {
    const input = path.join(directory, "capture.jsonl")
    writeFileSync(input, JSON.stringify({ type: "result", subtype: "success", result: "PRIVATE FILE CONTENT person@example.test sk-secret" }) + "\n")
    const child = spawnSync(process.execPath, ["scripts/astra123/record.mts", "--provider", "claude", "--input", input, "--cli-version", "2.1.296", "--attest-human-login", "--bank", path.join(directory, "bank")], { encoding: "utf8" })
    assert.equal(child.status, 0, child.stderr)
    assert.equal(JSON.parse(child.stdout).provenance, "recorded-anonymized")
    assert.equal((await verifyBank(path.join(directory, "bank"))).conversations, 1)
    assert.doesNotMatch(JSON.stringify(readBank(path.join(directory, "bank"))) + child.stdout + child.stderr, /PRIVATE FILE CONTENT|person@example|sk-secret/u)
  } finally { rmSync(directory, { recursive: true, force: true }) }
})

test("Astra123 record command hides malformed capture contents from diagnostics", () => {
  const directory = mkdtempSync(path.join(tmpdir(), "astra123-record-invalid-"))
  try {
    const input = path.join(directory, "capture.jsonl")
    writeFileSync(input, '{"type":"result", "sk-secret-raw-content-person@example.test"')
    const child = spawnSync(process.execPath, ["scripts/astra123/record.mts", "--provider", "claude", "--input", input, "--cli-version", "2.1.296", "--attest-human-login", "--bank", path.join(directory, "bank")], { encoding: "utf8" })
    assert.notEqual(child.status, 0)
    assert.doesNotMatch(child.stdout + child.stderr, /sk-secret-raw-content|person@example.test/u)
    assert.match(child.stderr, /recording_invalid_json/u)
  } finally { rmSync(directory, { recursive: true, force: true }) }
})

test("Astra123 recorder redacts numeric and boolean file-content leaves while preserving typed usage metadata", () => {
  for (const field of ["content", "result", "output", "delta", "text", "stdout", "stderr", "chunk", "command", "input", "arguments", "partial_json"]) {
    for (const secret of [123456789, true, false]) {
      const output = anonymizeRecording([{ type: "assistant", [field]: secret }])[0]
      assert.notEqual(output[field], secret, `${field}:${secret}`)
    }
  }
  const nested = anonymizeRecording([{ type: "assistant", content: { usage: { input_tokens: 987654321 } } }, { type: "user", message: { content: [{ type: "tool_result", tool_use_id: "r", content: { duration_ms: 987654321 } }] } }])
  assert.ok(!JSON.stringify(nested).includes("987654321"))
  const output = anonymizeRecording([{ type: "result", duration_ms: 123, is_error: false, usage: { input_tokens: 12, output_tokens: 3 } }])[0]
  assert.equal(output.duration_ms, 123)
  assert.equal(output.is_error, false)
  assert.deepEqual(output.usage, { input_tokens: 12, output_tokens: 3 })
})

test("Astra123 recorder preserves provider failure, cancellation and incomplete outcomes", async () => {
  for (const [provider, frames, expected] of [
    ["claude", [{ type: "result", subtype: "error_during_execution", is_error: true, result: "private error" }], "failed"],
    ["codex", [{ type: "turn.failed", error: { message: "private error" } }], "failed"],
    ["codex", [{ type: "turn.completed", status: "interrupted" }], "cancelled"],
    ["claude", [{ type: "assistant", message: { content: [{ type: "text", text: "partial" }] } }], "running"],
  ] as const) {
    const directory = mkdtempSync(path.join(tmpdir(), "astra123-outcome-"))
    try {
      const conversation = await recordConversation({ bank: directory, provider, frames: [...frames], officialCliVersion: "1.2.3", attestation: "official-cli-human-login" })
      const { replayCodevalancheAgentRunState } = await import("../../lib/agent/codevalancheAgentRunStateReducer.ts")
      assert.equal(replayCodevalancheAgentRunState(conversation.events).status, expected)
      assert.ok(!JSON.stringify(conversation).includes("Fixture complete."))
    } finally { rmSync(directory, { recursive: true, force: true }) }
  }
})

test("Astra123 record command keeps nonzero provider outcomes and split UTF-8 identifiers", { skip: process.platform === "win32" }, async () => {
  const directory = mkdtempSync(path.join(tmpdir(), "astra123-official-shape-"))
  try {
    const cli = path.join(directory, "codex")
    const identifier = "command-🙂"
    const script = `#!${process.execPath}
if (process.argv.includes('--version')) { console.log('codex-cli 1.2.3'); process.exit(0) }
const text = JSON.stringify({type:'item.completed',item:{id:'${identifier}',type:'command_execution',status:'failed',command:'PRIVATE',exit_code:1}})+'\\n'+JSON.stringify({type:'turn.failed',error:{message:'PRIVATE'}})+'\\n';
const bytes = Buffer.from(text); const split = bytes.indexOf(Buffer.from('🙂')) + 1;
process.stdout.write(bytes.subarray(0,split)); setTimeout(()=>{process.stdout.write(bytes.subarray(split));process.exitCode=1},5);
`
    writeFileSync(cli, script)
    chmodSync(cli, 0o700)
    const child = spawnSync(process.execPath, ["scripts/astra123/record.mts", "--provider", "codex", "--prompt", "PRIVATE", "--bank", path.join(directory, "bank")], { encoding: "utf8", env: { ...process.env, PATH: directory + path.delimiter + process.env.PATH } })
    assert.equal(child.status, 0, child.stderr)
    const conversation = readBank(path.join(directory, "bank"))[0]
    assert.ok(conversation.scenarios.includes("error"))
    const expected = "anon-" + createHash("sha256").update(identifier).digest("hex").slice(0, 20)
    assert.equal((conversation.nativeFrames[0].item as any).id, expected)
    assert.ok(!JSON.stringify(conversation).includes("PRIVATE"))
  } finally { rmSync(directory, { recursive: true, force: true }) }
})
