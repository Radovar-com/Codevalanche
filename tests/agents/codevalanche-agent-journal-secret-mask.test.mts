import { CODEVALANCHE_TEST_ISOLATED_ROOT } from "../_helpers/codevalancheTestSandboxIsolate.mts"
/**
 * #142 (owner, 12 Oct 2026): clear secret patterns are masked AT SAVE.
 *
 *  - each pattern the owner named (JWT, `Bearer <token>`, `password=`,
 *    `"password": "..."`, `sk-...`) and the few prefixes that are secrets by
 *    construction, in the `eyJ…[masked·<hash>]` shape with a stable short hash;
 *  - masking is idempotent, keyed per journal, and leaves look-alikes alone;
 *  - the store persists the masked copy (what `/events` -- and so the phone
 *    mirror -- reads), while the desktop's live stream view gets the original
 *    back for the run it is showing.
 */
import assert from "node:assert/strict"
import fs from "node:fs"
import path from "node:path"
import test, { type TestContext } from "node:test"

import {
  createJsonlCodevalancheAgentEventStore,
  readCodevalancheAgentDurableEvents,
  resolveCodevalancheAgentDurableEventLogPaths,
  verifyCodevalancheAgentDurableEventLogAudit,
} from "../../lib/agent/codevalancheAgentDurableEventLog.ts"
import {
  createCodevalancheJournalSecretMasker,
  isCodevalancheJournalMaskedText,
  observeCodevalancheAgentJournalMasking,
  resetCodevalancheAgentLiveOriginalsForTests,
  restoreCodevalancheAgentLiveOriginals,
} from "../../lib/agent/codevalancheAgentJournalSecretMask.ts"
import type { CodevalancheAgentEvent } from "../../lib/agent/codevalancheAgentPlatformKernel.ts"
import { SYNTHETIC_SECRETS } from "../_helpers/codevalancheSyntheticAgentJournal.mts"

const masker = createCodevalancheJournalSecretMasker("journal-key-a")
const TAG = /…\[masked·[0-9a-f]{8}\]/u

test("each named pattern is masked in place, keeping its recognisable prefix", () => {
  const cases: Array<[string, RegExp]> = [
    [`token=${SYNTHETIC_SECRETS.jwt} end`, /^token=eyJ…\[masked·[0-9a-f]{8}\] end$/u],
    [`Authorization: ${SYNTHETIC_SECRETS.bearer}`, /^Authorization: Bearer …\[masked·[0-9a-f]{8}\]$/u],
    [SYNTHETIC_SECRETS.password, /^password=…\[masked·[0-9a-f]{8}\]$/u],
    [`DB_PASSWORD = s3cr3t-value`, /^DB_PASSWORD = …\[masked·[0-9a-f]{8}\]$/u],
    [`{"password": "hunter2"}`, /^\{"password": "…\[masked·[0-9a-f]{8}\]"\}$/u],
    [`{"input":"{\\"db_password\\":\\"hunter2\\"}"}`, /^\{"input":"\{\\"db_password\\":\\"…\[masked·[0-9a-f]{8}\]\\"\}"\}$/u],
    [`key ${SYNTHETIC_SECRETS.openai}`, /^key sk-…\[masked·[0-9a-f]{8}\]$/u],
    [`ghp_${"a1".repeat(18)}`, /^ghp_…\[masked·[0-9a-f]{8}\]$/u],
    [`AKIAABCDEFGHIJKLMNOP`, /^AKIA…\[masked·[0-9a-f]{8}\]$/u],
    ["-----BEGIN RSA PRIVATE KEY-----\nMIIEpAIBAAKCAQEA1234567890abcdef\n-----END RSA PRIVATE KEY-----",
      /^-----BEGIN RSA PRIVATE KEY-----…\[masked·[0-9a-f]{8}\]-----END RSA PRIVATE KEY-----$/u],
  ]
  for (const [input, expected] of cases) assert.match(masker.maskText(input), expected, input.slice(0, 24))
})

test("masking is idempotent, stable per secret, distinct per secret and keyed per journal", () => {
  const once = masker.maskText(`a ${SYNTHETIC_SECRETS.openai} b ${SYNTHETIC_SECRETS.openai} c sk-other0123456789abcdefghij`)
  assert.equal(masker.maskText(once), once)
  const tags = once.match(/masked·[0-9a-f]{8}/gu)!
  assert.equal(tags.length, 3)
  assert.equal(tags[0], tags[1], "the same secret masks to the same tag")
  assert.notEqual(tags[0], tags[2], "two secrets can be told apart")
  const other = createCodevalancheJournalSecretMasker("journal-key-b").maskText(`a ${SYNTHETIC_SECRETS.openai}`)
  assert.notEqual(other.match(/masked·[0-9a-f]{8}/u)![0], tags[0], "the tag is keyed by the journal")
  assert.ok(isCodevalancheJournalMaskedText(once))
})

test("what is written now masks every vendor key of the shared list; a compaction keeps to its older patterns", () => {
  const compaction = createCodevalancheJournalSecretMasker("journal-key-a", false)
  for (const [prefix, length] of [["xai-", 80], ["gsk_", 52], ["hf_", 34], ["npm_", 36], ["ya29.", 60], ["GOCSPX-", 28]] as const) {
    const text = `Use ${prefix}${"aB3xQ9mK2pL7vR4t".repeat(6).slice(0, length)} here`
    const once = masker.maskText(text)
    assert.match(once, /^Use \S+…\[masked·[0-9a-f]{8}\] here$/u, prefix)
    assert.ok(once.startsWith(`Use ${prefix}…`), prefix)
    assert.equal(masker.maskText(once), once)
    assert.equal(compaction.maskText(text), text, prefix)
  }
})

test("look-alikes are left alone: prose, placeholders, variables, the shell's pwd, short keys", () => {
  for (const text of [
    "Use Bearer authentication for the API",
    "password: required",
    "password=$PASSWORD",
    "password=${DB_PASSWORD}",
    "password=<your password>",
    "password=true",
    "pwd=/home/user/project",
    "sk-short",
    "a task-list sk-learning-module-overview",
    "eyJ alone is not a token",
    "the passwords table has 3 rows",
  ]) assert.equal(masker.maskText(text), text, text)
})

// CV-024 (security audit, 17 Oct 2026): a diff/artifact CARRYING a clear secret
// is now stored as a redacted display copy (contentMasked + contentSha256); one
// without a secret still keeps its bytes and stays the same object.
test("raw output fields are masked; a secret-free diff, artifact or structure keeps its bytes; untouched events stay the same object", () => {
  const base = { v: 1, runId: "run_mask", ts: "2026-10-12T00:00:00.000Z", payloadV: 1 } as const
  const tool = { toolCallId: "tool_1", capabilityId: "external_agent.run", providerId: "claude-cli" }
  const secret = `Authorization: ${SYNTHETIC_SECRETS.bearer}`
  const mk = (seq: number, kind: string, payload: Record<string, unknown>) => ({ ...base, seq, kind, payload } as unknown as CodevalancheAgentEvent)
  const stdout = mk(1, "tool.stdout", { ...tool, chunk: secret })
  const stderr = mk(2, "tool.stderr", { ...tool, chunk: secret })
  const stream = mk(3, "evidence.added", { ...tool, kind: "stream_json", content: secret, line: secret })
  const summary = mk(4, "evidence.added", { ...tool, kind: "summary", content: secret })
  const diff = mk(5, "evidence.added", { ...tool, kind: "diff", content: "+const answer = 42" })
  const artifact = mk(8, "evidence.added", { ...tool, kind: "artifact", content: JSON.stringify({ receipt: "delivered", files: 2 }) })
  const requested = mk(6, "tool.requested", { ...tool, input: { header: secret } })
  const clean = mk(7, "tool.stdout", { ...tool, chunk: "nothing here" })
  for (const event of [stdout, stderr, stream, summary]) {
    const masked = masker.maskEvent(event)
    assert.notEqual(masked, event)
    assert.ok(!JSON.stringify(masked).includes(SYNTHETIC_SECRETS.bearer), event.kind)
    assert.match(JSON.stringify(masked), TAG)
  }
  assert.equal((masker.maskEvent(stream).payload as { line: string }).line, (masker.maskEvent(stream).payload as { content: string }).content)
  for (const event of [diff, artifact, requested, clean]) assert.equal(masker.maskEvent(event), event, event.kind)
})

function tempRoot(t: TestContext): string {
  const base = fs.mkdtempSync(path.join(CODEVALANCHE_TEST_ISOLATED_ROOT, "journal-secret-mask-"))
  t.after(() => fs.rmSync(base, { recursive: true, force: true }))
  return path.join(base, "journal")
}

test("the store saves the masked copy (what the mirror reads) and the desktop's live view gets the original back", (t) => {
  resetCodevalancheAgentLiveOriginalsForTests()
  t.after(resetCodevalancheAgentLiveOriginalsForTests)
  const rootDir = tempRoot(t)
  const store = createJsonlCodevalancheAgentEventStore({ rootDir, createdAt: "2026-10-12T00:00:00.000Z", leaseOwnerId: "owner-mask" })
  const tool = { toolCallId: "tool_live", capabilityId: "external_agent.run", providerId: "claude-cli" }
  const at = "2026-10-12T00:00:00.000Z"
  const events: CodevalancheAgentEvent[] = [
    { v: 1, runId: "run_live", seq: 1, ts: at, kind: "run.started", payloadV: 1,
      payload: { actor: { id: "local-user", kind: "local_user" }, workspace: { id: "workspace_live", rootRef: "local:C:/repo" }, permissionSnapshot: [] } },
    { v: 1, runId: "run_live", seq: 2, ts: at, kind: "tool.requested", payloadV: 1, payload: { ...tool, input: {}, cancelPolicy: "boundary_only" } },
    { v: 1, runId: "run_live", seq: 3, ts: at, kind: "tool.started", payloadV: 1, payload: { ...tool } },
    { v: 1, runId: "run_live", seq: 4, ts: at, kind: "tool.stdout", payloadV: 1, payload: { ...tool, chunk: `export TOKEN=${SYNTHETIC_SECRETS.jwt}\n` } },
  ] as CodevalancheAgentEvent[]
  for (const event of events) store.append(event)
  // The streamed path masks the same way.
  void store.appendStreamed?.({ v: 1, runId: "run_live", seq: 5, ts: at, kind: "tool.stdout", payloadV: 1,
    payload: { ...tool, chunk: `${SYNTHETIC_SECRETS.password}\n` } } as CodevalancheAgentEvent)
  return store.settleStreamedAppends!().then(() => {
    const raw = fs.readFileSync(resolveCodevalancheAgentDurableEventLogPaths(rootDir).eventsPath, "utf8")
    assert.ok(!raw.includes(SYNTHETIC_SECRETS.jwt) && !raw.includes("hunter2"), "nothing secret reaches the disk")
    assert.match(raw, TAG)
    assert.equal(verifyCodevalancheAgentDurableEventLogAudit(rootDir).verified, true, "the masked copy is what is signed")
    const persisted = readCodevalancheAgentDurableEvents(rootDir, "run_live").events
    assert.ok(!JSON.stringify(persisted).includes(SYNTHETIC_SECRETS.jwt), "the /events read (the mirror) is masked")
    const live = restoreCodevalancheAgentLiveOriginals(persisted)
    assert.equal((live[3]!.payload as { chunk: string }).chunk, `export TOKEN=${SYNTHETIC_SECRETS.jwt}\n`, "live on screen: the original")
    assert.equal((live[4]!.payload as { chunk: string }).chunk, `${SYNTHETIC_SECRETS.password}\n`)
    assert.deepEqual(live.slice(0, 3), persisted.slice(0, 3))
  })
})

test("the live overlay never answers for different bytes, and forgets a run shortly after it ends", () => {
  resetCodevalancheAgentLiveOriginalsForTests()
  const at = "2026-10-12T00:00:00.000Z"
  const tool = { toolCallId: "tool_x", capabilityId: "c", providerId: "p" }
  const original = { v: 1, runId: "run_overlay", seq: 2, ts: at, kind: "tool.stdout", payloadV: 1, payload: { ...tool, chunk: SYNTHETIC_SECRETS.openai } } as CodevalancheAgentEvent
  const persisted = masker.maskEvent(original)
  observeCodevalancheAgentJournalMasking(original, persisted, 1_000)
  assert.equal(restoreCodevalancheAgentLiveOriginals([persisted], 1_001)[0], original)
  const other = { ...persisted, payload: { ...(persisted.payload as object), chunk: "something else" } } as CodevalancheAgentEvent
  assert.equal(restoreCodevalancheAgentLiveOriginals([other], 1_001)[0], other, "a different persisted copy is shown as it is")
  const finished = { v: 1, runId: "run_overlay", seq: 3, ts: at, kind: "run.finished", payloadV: 1, payload: {} } as CodevalancheAgentEvent
  observeCodevalancheAgentJournalMasking(finished, finished, 2_000)
  assert.equal(restoreCodevalancheAgentLiveOriginals([persisted], 2_000 + 60_000)[0], original, "still shown during the final flush")
  assert.equal(restoreCodevalancheAgentLiveOriginals([persisted], 2_000 + 3 * 60_000)[0], persisted, "then forgotten")
  resetCodevalancheAgentLiveOriginalsForTests()
})
