import { CODEVALANCHE_TEST_ISOLATED_ROOT } from "../_helpers/codevalancheTestSandboxIsolate.mts"
/**
 * CV-024 (security audit, 17 Oct 2026): `diff` and `artifact` evidence that
 * carries a clear secret is persisted as a redacted display copy with the
 * SHA-256 of the original bytes; secret-free records keep their exact bytes.
 */
import assert from "node:assert/strict"
import { createHash } from "node:crypto"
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
  resetCodevalancheAgentLiveOriginalsForTests,
  restoreCodevalancheAgentLiveOriginals,
} from "../../lib/agent/codevalancheAgentJournalSecretMask.ts"
import type { CodevalancheAgentEvent } from "../../lib/agent/codevalancheAgentPlatformKernel.ts"
import { SYNTHETIC_SECRETS } from "../_helpers/codevalancheSyntheticAgentJournal.mts"

const masker = createCodevalancheJournalSecretMasker("journal-key-cv024")
const TAG = /…\[masked·[0-9a-f]{8}\]/u
const tool = { toolCallId: "tool_1", capabilityId: "external_agent.run", providerId: "claude-cli" }
const base = { v: 1, runId: "run_cv024", ts: "2026-10-17T00:00:00.000Z", payloadV: 1 } as const
const mk = (seq: number, payload: Record<string, unknown>) => ({ ...base, seq, kind: "evidence.added", payload } as unknown as CodevalancheAgentEvent)

test("CV-024: a diff and an artifact with a clear secret become a redacted display copy with the original's digest", () => {
  const diffText = `+OPENAI_API_KEY=${SYNTHETIC_SECRETS.openai}\n+AUTH="${SYNTHETIC_SECRETS.bearer}"\n`
  const artifactText = JSON.stringify({ receipt: "x", header: SYNTHETIC_SECRETS.bearer })
  for (const [kind, content] of [["diff", diffText], ["artifact", artifactText]] as const) {
    const event = mk(1, { ...tool, kind, content })
    const masked = masker.maskEvent(event)
    assert.notEqual(masked, event, kind)
    const payload = masked.payload as { content: string; contentMasked?: boolean; contentSha256?: string }
    assert.ok(!payload.content.includes(SYNTHETIC_SECRETS.openai) && !payload.content.includes(SYNTHETIC_SECRETS.bearer), kind)
    assert.match(payload.content, TAG)
    assert.equal(payload.contentMasked, true)
    assert.equal(payload.contentSha256, createHash("sha256").update(content, "utf8").digest("hex"))
    assert.equal(masker.maskEvent(masked), masked, "idempotent: a display copy is never masked again")
  }
})

test("CV-024: byte fidelity -- a secret-free diff or artifact is the SAME object with the same bytes", () => {
  for (const [kind, content] of [["diff", "+const answer = 42\n-const answer = 41\n"], ["artifact", JSON.stringify({ delivered: ["a.png"], sha256: "a".repeat(64) })]] as const) {
    const event = mk(2, { ...tool, kind, content })
    assert.equal(masker.maskEvent(event), event, kind)
  }
})

function tempRoot(t: TestContext): string {
  const dir = fs.mkdtempSync(path.join(CODEVALANCHE_TEST_ISOLATED_ROOT, "journal-cv024-"))
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }))
  return path.join(dir, "journal")
}

test("CV-024: the durable journal never holds the secret from a diff, stays signed, and the live view gets the original", (t) => {
  resetCodevalancheAgentLiveOriginalsForTests()
  t.after(resetCodevalancheAgentLiveOriginalsForTests)
  const rootDir = tempRoot(t)
  const store = createJsonlCodevalancheAgentEventStore({ rootDir, createdAt: base.ts, leaseOwnerId: "owner-cv024" })
  const diffText = `+TOKEN=${SYNTHETIC_SECRETS.jwt}\n`
  const events = [
    { ...base, seq: 1, kind: "run.started", payload: { actor: { id: "local-user", kind: "local_user" }, workspace: { id: "ws", rootRef: "local:C:/repo" }, permissionSnapshot: [] } },
    { ...base, seq: 2, kind: "tool.requested", payload: { ...tool, input: {}, cancelPolicy: "boundary_only" } },
    { ...base, seq: 3, kind: "tool.started", payload: { ...tool } },
    { ...base, seq: 4, kind: "evidence.added", payload: { ...tool, kind: "diff", content: diffText } },
  ] as unknown as CodevalancheAgentEvent[]
  for (const event of events) store.append(event)
  const raw = fs.readFileSync(resolveCodevalancheAgentDurableEventLogPaths(rootDir).eventsPath, "utf8")
  assert.ok(!raw.includes(SYNTHETIC_SECRETS.jwt), "the secret never reaches the disk")
  assert.equal(verifyCodevalancheAgentDurableEventLogAudit(rootDir).verified, true)
  const persisted = readCodevalancheAgentDurableEvents(rootDir, base.runId).events
  const payload = persisted[3]!.payload as { content: string; contentMasked?: boolean }
  assert.equal(payload.contentMasked, true)
  assert.ok(!payload.content.includes(SYNTHETIC_SECRETS.jwt), "what the phone reads is masked")
  const live = restoreCodevalancheAgentLiveOriginals(persisted)
  assert.equal((live[3]!.payload as { content: string }).content, diffText, "live on the desktop: the original")
})
