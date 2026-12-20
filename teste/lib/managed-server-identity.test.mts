import assert from "node:assert/strict"
import test from "node:test"
import { assertSameManagedServer, managedServerIdentity } from "./managed-server-identity.ts"

const session = {
  workspaceId: "test-workspace", status: "running", url: "http://127.0.0.1:43133/", port: 43133,
  pid: 1234, logPath: "test-preview.log", startedAt: "2026-11-06T01:00:00.000Z",
  updatedAt: "2026-11-06T01:00:01.000Z", error: null,
}
const snapshot = (value: unknown) => managedServerIdentity(value, session.workspaceId)

test("T033: running managed server keeps its identity across ordinary session updates", () => {
  const before = snapshot(session)
  assert.doesNotThrow(() => assertSameManagedServer(before, snapshot({ ...session, updatedAt: "2026-11-06T01:01:00.000Z" })))
  assert.doesNotThrow(() => assertSameManagedServer(snapshot({ ...session, launchId: "launch-a" }), snapshot({ ...session, launchId: "launch-a" })))
})

test("T033: a restarted server cannot pass using the same port, URL and HTML marker", () => {
  const before = snapshot(session)
  for (const change of [{ pid: 1235 }, { startedAt: "2026-11-06T01:01:00.000Z" }, { launchId: "launch-b" }, { url: "http://127.0.0.1:43134/", port: 43134 }]) {
    assert.throws(() => assertSameManagedServer(before, snapshot({ ...session, ...change })))
  }
  assert.throws(() => assertSameManagedServer(snapshot({ ...session, launchId: "launch-a" }), snapshot(session)))
  assert.throws(() => assertSameManagedServer(snapshot({ ...session, launchId: "launch-a" }), snapshot({ ...session, launchId: "launch-b" })))
})

test("T033: inactive, unowned or unidentified managed sessions are rejected", () => {
  for (const change of [{ status: "stopped" }, { workspaceId: "other-workspace" }, { pid: null }, { startedAt: null },
    { url: null }, { port: null }, { url: "http://127.0.0.1:3000/", port: 3000 }, { url: "http://example.invalid:43133/" },
    { url: "https://127.0.0.1:43133/" }, { port: 43134 }]) {
    assert.throws(() => snapshot({ ...session, ...change }))
  }
  assert.throws(() => snapshot(null))
})
