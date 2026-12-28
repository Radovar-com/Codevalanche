import { FileHistory } from "../../lib/generated/contracts/workspace-routes/artifact-replies.ts"
import assert from "node:assert/strict"
import test from "node:test"
import { readFileSync } from "node:fs"
import { stripRustComments } from "../../scripts/contracts/wire-constant-readers.mjs"
import { readResultDetails, restoreResultVersion, ResultError } from "../../app/studio/_components/codevalancheStudioResultVersions.ts"
import {
  WORKSPACE_RESULT_QUESTION_SCALARS, WORKSPACE_RESULT_VERSION_LIMIT,
} from "../../lib/generated/contracts/wire-constants/wire-constants.ts"

const row = { path: "a/file.md", conversationId: "c", fromAgentCopy: true,
  missing: false, modifiedAt: null, size: 12, agent: "", createdAt: "" }
const version = { digest: "a".repeat(64), atMs: 42, turn: null }
const legacy = { ok: true, workspaceId: "w", path: row.path, missing: false, size: 12, modifiedAtMs: 42,
  current: version.digest, versions: [version], asked: null }
const current = { ...legacy, conversationId: "c", fromAgentCopy: true, historyUnread: false }
const read = () => readResultDetails("w", { row, version: version.digest })

test("version bounds and echoed identities follow the native HTTP description", () => {
  const native = stripRustComments(readFileSync(new URL("../../desktop/src-tauri/src/native_route_extensions/artifact_versions.rs", import.meta.url), "utf8"))
  const code = native.replace(/\s+/gu, "")
  assert.ok(code.includes("versions.truncate(MAX_VERSIONS)"))
  assert.ok(code.includes("value.len()==VERSION_HEX_DIGITS&&value.bytes().all(|b|b.is_ascii_hexdigit()&&!b.is_ascii_uppercase())"))
  assert.ok(code.includes("text.chars().take(ASKED_MAX)"))
  assert.deepEqual(FileHistory.parse(current), current)
  assert.equal(FileHistory.safeParse(legacy).success, false)
  assert.equal(FileHistory.safeParse({ ...current, historyUnread: "false" }).success, false)
  assert.equal(WORKSPACE_RESULT_VERSION_LIMIT, 50)
  assert.equal(WORKSPACE_RESULT_QUESTION_SCALARS, 4000)
})

test("result metadata accepts old replies without echoes and current replies for the requested copy", async t => {
  let payload: unknown = legacy
  t.mock.method(globalThis, "fetch", async () => Response.json(payload))
  const old = await read()
  assert.equal(old.current, version.digest)
  assert.equal(old.of, version.digest)
  payload = current
  assert.deepEqual(await read(), old)
  payload = { ...current, missing: true, size: null, modifiedAtMs: null, current: null, versions: [], historyUnread: true }
  assert.equal((await read()).historyUnread, true)
})

test("a refusal or the same path from another copy cannot answer for this result", async t => {
  let payload: unknown
  t.mock.method(globalThis, "fetch", async () => Response.json(payload))
  payload = current
  await assert.rejects(readResultDetails("w", { row: { ...row, fromAgentCopy: false }, version: null }), ResultError)
  payload = { ...legacy, historyUnread: false }
  await assert.rejects(read(), ResultError)
  for (const change of [{ ok: false }, { error: "bad" }, { workspaceId: "x" }, { path: "other.md" },
    { fromAgentCopy: false }, { conversationId: "other" }, { size: -1 }, { missing: "false" }]) {
    payload = { ...current, ...change }
    await assert.rejects(read(), (error: unknown) => error instanceof ResultError && error.refusal === "failed")
  }
})

test("an unreadable version keeps its neighbours and makes the incomplete history explicit", async t => {
  const other = { ...version, digest: "b".repeat(64), atMs: -1 }
  const versions = [version, null, { ...version, atMs: 1.5 }, other]
  t.mock.method(globalThis, "fetch", async () => Response.json({ ...current, versions }))
  const details = await read()
  assert.deepEqual(details.versions, [version, other])
  assert.equal(details.historyUnread, true)
})

test("the native question bound counts astral text once and the history limit counts rows", async t => {
  const text = "🚀".repeat(WORKSPACE_RESULT_QUESTION_SCALARS)
  const versions = Array.from({ length: WORKSPACE_RESULT_VERSION_LIMIT }, (_, atMs) => ({ ...version, atMs }))
  const payload = { ...current, versions, asked: { text, messageId: "m" } }
  t.mock.method(globalThis, "fetch", async () => Response.json(payload))
  assert.equal((await read()).asked.text, text)
  payload.asked.text += "x"
  assert.equal((await read()).asked.text, null)
  versions.push(version)
  await assert.rejects(read(), ResultError)
})

test("native result refusal codes remain available to the caller", async t => {
  let code = "artifact_version_gone"
  t.mock.method(globalThis, "fetch", async () => Response.json({ ok: false, code }, { status: 404 }))
  await assert.rejects(read(), { refusal: "versionGone" })
  code = "other"
  await assert.rejects(read(), { refusal: "failed" })
})

test("current version identifiers follow the native shape without hiding older rows", async t => {
  let payload: unknown = { ...current, current: "A".repeat(64) }
  t.mock.method(globalThis, "fetch", async () => Response.json(payload))
  await assert.rejects(read(), ResultError)
  for (const digest of ["a", "a".repeat(65), "g".repeat(64), "A".repeat(64)]) {
    payload = { ...current, versions: [version, { ...version, digest }] }
    const result = await read()
    assert.deepEqual(result.versions, [version])
    assert.equal(result.historyUnread, true)
  }
  payload = { ...legacy, current: "v1", versions: [{ ...version, digest: "v1" }] }
  assert.equal((await read()).versions[0].digest, "v1")
})

test("a restore is confirmed only for the requested version, preserving native refusals", async t => {
  const restore = () => restoreResultVersion("w", row, version.digest, null, "request")
  let reply = () => Response.json({ ok: true, current: version.digest })
  t.mock.method(globalThis, "fetch", async () => reply())
  await restore()
  for (const body of [null, {}, { ok: false, current: version.digest }, { ok: true, current: "b".repeat(64) },
    { ok: true, current: version.digest, error: "conflict" }, { ok: true, current: version.digest, code: "artifact_changed" }]) {
    reply = () => Response.json(body)
    await assert.rejects(restore(), { refusal: "failed" })
  }
  reply = () => new Response("{")
  await assert.rejects(restore(), { refusal: "failed" })
  reply = () => Response.json({ ok: true, current: version.digest }, { status: 202 })
  await assert.rejects(restore(), { refusal: "failed" })
  reply = () => Response.json({ code: "artifact_changed" }, { status: 409 })
  await assert.rejects(restore(), { refusal: "changed" })
  reply = () => Response.json({ ok: false, code: "artifact_in_use" }, { status: 409 })
  await assert.rejects(restore(), { refusal: "inUse" })
  reply = () => Response.json(current, { status: 206 })
  await assert.rejects(read(), { refusal: "failed" })
})
