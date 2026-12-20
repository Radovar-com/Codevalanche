// L6a step 0: Node <-> Rust round trip of a Projects control stream in the
// signed agent journal. Called by codevalanche-agent-runtime/tests/projects_journal.rs
// (FN3_NODE). Never touches a real profile: the root is the test's temp dir.
//   write <root>             Node's real store + control journal write a run and a control stream.
//   verify <root> <intended> Node re-reads what Rust appended: events, whole-log verdict,
//                            journal read, Node's own masking of the records Rust meant
//                            to write, and a Node append after Rust (lease takeover).
import fs from "node:fs"
import { createJsonlCodevalancheAgentEventStore, readCodevalancheAgentDurableEventLogManifest, resolveCodevalancheAgentDurableEventLogPaths } from "../../lib/agent/codevalancheAgentDurableEventLog.ts"
import { readCodevalancheAgentDurableEventLogAuditSecret } from "../../lib/agent/codevalancheAgentDurableEventLogAudit.ts"
import { validateCodevalancheAgentEventLog } from "../../lib/agent/codevalancheAgentEventLogValidation.ts"
import { createCodevalancheJournalSecretMasker } from "../../lib/agent/codevalancheAgentJournalSecretMask.ts"
import { createCodevalancheProjectsControlJournal } from "../../lib/projects/codevalancheProjectsControlJournal.ts"
import { maskCodevalancheProjectsControlEvent } from "../../lib/projects/codevalancheProjectsControlValidation.ts"

const [mode, root, intendedPath] = process.argv.slice(2)
const scope = { tenantId: "tenant-l6a", principalId: "guest", projectId: "workspace-l6a" }
const createdAt = "2026-01-01T00:00:00.000Z"
const out = (value: unknown) => process.stdout.write(JSON.stringify(value) + "\n")
if (mode === "write") {
  const store = createJsonlCodevalancheAgentEventStore({ rootDir: root, createdAt, leaseOwnerId: "node-writer", leaseNow: () => "2026-01-01T00:00:00.000Z" })
  store.append({ v: 1, runId: "run_1", seq: 1, ts: "2026-01-01T00:00:00.000Z", kind: "run.started", payloadV: 1,
    payload: { actor: { id: "guest", kind: "local_user" }, workspace: { id: "workspace-l6a" }, permissionSnapshot: [] } } as never)
  const journal = createCodevalancheProjectsControlJournal({ store, scope, now: () => "2026-01-01T00:00:01.000Z" })
  journal.append({ operationId: "configure:1", expectedRevision: 0, expectedControllerTerm: 0,
    data: { kind: "projects.transition", change: { project: { mode: "coordinator", lifecycle: "active", lifecycleRevision: 1, coordinatorThreadId: "thread:lead", generation: 1, initialGoal: "Ship the release" } } } })
  journal.append({ operationId: "thread:worker", expectedRevision: 1, expectedControllerTerm: 1,
    data: { kind: "projects.transition", change: { threads: { "thread:w1": { threadId: "thread:w1", role: "worker", status: "working", note: "token sk-proj-abcdefghij0123456789KLMNOPQRSTUV and Bearer abcdef0123456789ABCDEFghijkl" } } } } })
  out({ streamId: journal.streamId, events: store.list(journal.streamId), run: store.list("run_1") })
} else if (mode === "verify") {
  const store = createJsonlCodevalancheAgentEventStore({ rootDir: root, createdAt, leaseOwnerId: "node-after", leaseNow: () => "2030-01-01T00:00:00.000Z" })
  const journal = createCodevalancheProjectsControlJournal({ store, scope, now: () => "2030-01-01T00:00:00.000Z" })
  const events = store.list(journal.streamId)
  const paths = resolveCodevalancheAgentDurableEventLogPaths(root)
  const manifest = readCodevalancheAgentDurableEventLogManifest(root)
  const masker = createCodevalancheJournalSecretMasker(readCodevalancheAgentDurableEventLogAuditSecret(paths, manifest, manifest.audit!.keyId))
  const intended = JSON.parse(fs.readFileSync(intendedPath!, "utf8")) as never[]
  const masked = intended.map((event) => masker.maskEvent(maskCodevalancheProjectsControlEvent(event, masker.maskText)))
  const read = journal.read()
  const tail = read.at(-1)!
  const grant = journal.prepareLeaseTakeover()
  const after = journal.append({ operationId: "node-after-rust", expectedRevision: tail.revision, expectedControllerTerm: tail.controllerTerm,
    data: { kind: "projects.transition", change: {} }, leaseGrant: grant })
  const final = store.list(journal.streamId)
  out({ events, verdict: validateCodevalancheAgentEventLog(events), read, masked, after, finalVerdict: validateCodevalancheAgentEventLog(final),
    runs: store.list("run_1").length })
} else throw new Error(`unknown mode ${mode}`)
