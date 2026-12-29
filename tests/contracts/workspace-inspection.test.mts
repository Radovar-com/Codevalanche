import assert from "node:assert/strict"
import test from "node:test"
import { readFileSync } from "node:fs"
import { stripRustComments } from "../../scripts/contracts/wire-constant-readers.mjs"
import { readServerObservation } from "../../lib/codevalanche/workspace/readLocalServers.ts"
import { readWorkspacePreviewLogs } from "../../lib/codevalanche/workspace/schemas/preview.ts"
import { buildCodevalanchePreviewProblemLaunch } from "../../lib/codevalanche/workspace/workspacePreviewProblems.ts"
import { readWorkspaceFileProbe } from "../../app/studio/_components/codevalancheStudioWorkspaceRequest.ts"

const origin = "http://localhost:3000"
const launch = { workspaceId: "a", status: "running", startedAt: "2026-01-01T00:00:00Z", url: origin, launchId: null, error: null }
const logs = { ok: true, log: "one\ntwo", unavailableReason: null, launch }
const path = " folder/file.ts "
const probe = { state: "present", kind: "text", sizeBytes: 3, sha256: "a".repeat(64) }
const file = { ok: true, path, probe }

test("workspace observation readers stay aligned with the native HTTP shapes", () => {
  const native = (file: string) => stripRustComments(readFileSync(new URL("../../desktop/native/rust/" + file + ".rs", import.meta.url), "utf8"))
    .replace(/\s+/gu, "")
  const web = native("codevalanche-workspace-preview/src/lib")
  assert.ok(web.includes("reply::logs_response("))
  const preview = native("codevalanche-workspace-preview/src/preview_replies")
  const members = (name: string) => [...(preview.split("receipt!(" + name + "{")[1]?.split("});")[0] ?? "")
    .matchAll(/=>"(\w+)"/gu)].map(match => match[1]).sort()
  assert.deepEqual(members("Logs"), Object.keys(logs).sort())
  assert.deepEqual(members("Launch"), Object.keys(launch).sort())
  const files = native("codevalanche-projects/src/files")
  assert.ok(files.includes("Writer::<reply::FileStatus>::send(reply::Status{ok:Yes,path:path.clone(),probe:reply::Probe(probe),})"))
  const replies = native("codevalanche-projects/src/files_reply")
  assert.ok(replies.includes('record!(Status{ok:Yes=>"ok",path:String=>"path",probe:Probe=>"probe",})'))
  const tree = native("codevalanche-projects/src/files_tree")
  assert.ok(tree.includes('json!({"state":"absent"})'))
  assert.ok(tree.includes('json!({"state":"present","kind":kind,"sizeBytes":size,"sha256":'))
})

test("a stopped listener is a negative observation and cannot become an openable page", () => {
  const negative = { ok: true, origin, reachable: false }
  const stopped = readServerObservation(negative, origin)
  assert.equal(stopped.kind === "observed" ? stopped.observation.reachable : null, false)
  for (const change of [{ ok: false }, { origin: origin + "/" }, { error: "bad" }, { reachable: 0 }]) {
    assert.deepEqual(readServerObservation({ ...negative, ...change }, origin), { kind: "invalid" })
  }
  const running = readServerObservation({ ...negative, reachable: true }, origin)
  assert.equal(running.kind === "observed" ? running.observation.reachable : null, true)
})

test("preview logs retain launch identity and diagnostics, including a null native launch id", () => {
  const first = readWorkspacePreviewLogs({ ...logs, diagnostic: 3 }, "a")
  assert.ok(first)
  assert.equal(first.log, logs.log)
  assert.equal(first.diagnostic, 3)
  assert.equal(first.launch.launchId, undefined)
  const key = buildCodevalanchePreviewProblemLaunch(first.launch)?.launchKey
  assert.ok(key)
  const next = readWorkspacePreviewLogs({ ...logs, launch: { ...launch, launchId: "next" } }, "a")
  assert.ok(next)
  assert.notEqual(buildCodevalanchePreviewProblemLaunch(next.launch)?.launchKey, key)
  const empty = readWorkspacePreviewLogs({ ...logs, log: "", unavailableReason: "empty_log_file" }, "a")
  assert.equal(empty?.log, "")
})

test("refused, foreign or damaged evidence never speaks for the active launch", () => {
  for (const change of [{ ok: false }, { log: 7 }, { launch: null }, { error: "bad" }]) {
    assert.equal(readWorkspacePreviewLogs({ ...logs, ...change }, "a"), null)
  }
  for (const change of [{ workspaceId: "b" }, { workspaceId: "" }, { status: 1 }, { launchId: [] }, { url: "invalid" }]) {
    assert.equal(readWorkspacePreviewLogs({ ...logs, launch: { ...launch, ...change } }, "a"), null)
  }
})

test("the source inspector checks the exact file and preserves a probe for the stricter editor reader", () => {
  assert.deepEqual(readWorkspaceFileProbe(file, path), { probe, agentCopy: null })
  assert.equal(readWorkspaceFileProbe({ ...file, agentCopy: "c" }, path)?.agentCopy, "c")
  for (const state of ["present", "absent"]) {
    assert.equal(readWorkspaceFileProbe({ ...file, probe: { state } }, path)?.probe.state, state)
  }
  for (const change of [{ path: path.trim() }, { path: "other" }, { ok: false }, { probe: null },
    { probe: { state: "failed" } }, { agentCopy: 3 }, { error: "bad" }]) {
    assert.equal(readWorkspaceFileProbe({ ...file, ...change }, path), null)
  }
})
