import assert from "node:assert/strict"
import test from "node:test"
import { registerHooks } from "node:module"
import { readFileSync } from "node:fs"
import { resolveRoute } from "../../desktop/bridge/policy.mjs"
import { agentMessageRoutes } from "../../lib/generated/contracts/agent-message/index.ts"
import { createBrowserRemoteFetch } from "../../lib/browser-remote/browserRemoteFetch.ts"
import { readStudioComposerPastedAttachmentText } from "../../app/studio/_components/codevalancheStudioComposerPasteModel.ts"

const origin = "https://studio.invalid"
const row = { batchId: "batch_1", id: "ack", fileName: "note.txt", mimeType: "text/plain", sizeBytes: 2, kind: "document" }
const remote = (request, getBinding) => createBrowserRemoteFetch({
  origin, transport: { request }, getBinding,
  localFetch: () => assert.fail("files cannot fall back to loopback"),
  resolveOperation: () => assert.fail("files cannot fall through to JSON"),
})

test("pasted attachment reads use the generated GET through the mirror and reject partial or foreign data", async () => {
  const calls = []
  let binding = "A"
  const paste = async respond => readStudioComposerPastedAttachmentText({
    workspaceId: "ws-2", attachment: { id: row.id, largePaste: { charCount: 2, lineCount: 1, byteCount: 3 } },
    fetchImpl: remote(async message => {
      calls.push(message)
      return respond()
    }, () => binding),
  })
  const reply = { status: 200, headers: { "content-type": "text/plain; charset=utf-8", "content-length": "3" },
    body: new TextEncoder().encode("aé") }
  assert.equal(await paste(() => reply), "aé")
  assert.equal(await paste(() => ({ ...reply, headers: { "content-type": "text/markdown" } })), "aé")
  for (const patch of [{ status: 202 }, { status: 206 }, { status: 404 }, { body: { ok: false } },
    { headers: { ...reply.headers, "content-length": "4" } },
    { headers: { "content-type": "application/json" }, body: new TextEncoder().encode("{}") },
    { body: Uint8Array.of(0x61, 0x62), headers: { "content-type": "text/plain" } },
    { body: Uint8Array.of(0x61, 0xe2, 0x82), headers: { "content-type": "text/plain" } }]) {
    assert.equal(await paste(() => ({ ...reply, ...patch })), null, JSON.stringify(patch))
  }
  for (const reason of ["AbortError", "TimeoutError"]) {
    assert.equal(await paste(() => { throw new DOMException("late", reason) }), null)
  }
  assert.equal(await paste(() => { binding = "B"; return reply }), null)
  assert.equal(calls.length, 13)
  const route = agentMessageRoutes["chatAttachments.read"]
  for (const call of calls) {
    assert.equal(call.method, route.method)
    assert.equal(call.responseMode, "bytes")
    assert.equal(resolveRoute(call.method, call.path).upstreamPath, route.path + "?workspaceId=ws-2&attachmentId=ack")
  }
})

test("remote composer and transient uploads never confirm a pending, wrong-size or unbound receipt", async t => {
  const mock = registerHooks({ resolve(id, ctx, next) {
    if (id === "react" && ctx.parentURL?.endsWith("/useStudioChatAttachments.ts")) {
      return next("data:text/javascript,export const useRef=current=>({current}),useState=x=>[x,()=>{}]", ctx)
    }
    return next(id, ctx)
  } })
  t.after(() => mock.deregister())
  const { useStudioChatAttachments } = await import("../../app/studio/_components/containers/useStudioChatAttachments.ts")
  const old = Object.getOwnPropertyDescriptor(globalThis, "FileReader")
  t.after(() => old ? Object.defineProperty(globalThis, "FileReader", old) : Reflect.deleteProperty(globalThis, "FileReader"))
  globalThis.FileReader = class {
    readAsDataURL() { this.result = "data:text/plain;base64,aGk="; this.onload() }
  }
  const actions = [], calls = []
  const file = new File(["hi"], row.fileName, { type: row.mimeType })
  const hook = useStudioChatAttachments({
    conversationKey: "chat", workspaceId: "ws-2", hasWorkspace: true,
    getAttachmentInputs: () => ({ pendingChatAttachments: [], attachmentBatchId: row.batchId }),
    dispatch: action => actions.push(action), setError: () => {}, updateActiveComposerDraftAttachments: () => [],
  })
  let binding = "A"
  let send
  t.mock.method(globalThis, "fetch", remote(async message => {
    calls.push(message)
    return send()
  }, () => binding))
  const good = { status: 201, headers: {}, body: { ok: true, attachment: row } }
  for (send of [() => ({ ...good, status: 202 }), () => ({ ...good, status: 409 }),
    () => ({ ...good, body: { ok: true, attachment: { ...row, sizeBytes: 1 } } }),
    () => ({ ...good, body: { ...good.body, delivery: "unknown" } }),
    () => ({ ...good, body: { ...good.body, error: "refused" } }),
    () => ({ ...good, body: "{" }), () => { binding += "B"; return good },
    () => { throw new DOMException("late", "AbortError") }, () => { throw new DOMException("late", "TimeoutError") }]) {
    await hook.handleAddChatAttachmentFiles([file])
    assert.equal(actions.at(-1)?.patch?.status, "error")
    await assert.rejects(hook.uploadTransientChatAttachmentFile(file, row.batchId))
  }
  for (send of [() => good, () => ({ ...good, status: 200, body: { attachment: row } })]) {
    await hook.handleAddChatAttachmentFiles([file])
    assert.equal(actions.at(-1)?.patch?.status, "ready")
    assert.equal((await hook.uploadTransientChatAttachmentFile(file, row.batchId)).id, row.id)
  }
  assert.equal(calls.length, 22)
  for (const [i, call] of calls.entries()) {
    assert.equal(call.path, "/companion/browser/attachments/upload")
    assert.equal(call.method, "POST")
    assert.deepEqual(call.body, { operationId: "attachments.upload", params: { workspaceId: "ws-2" },
      payload: { batchId: row.batchId, fileName: row.fileName, mimeType: row.mimeType, contentBase64: "aGk=",
        ...(i % 2 ? {} : { removedAttachmentIds: [] }) } })
  }
})

test("the project parser, companion mirror and generated attachment client agree on the wire", async t => {
  const { attachmentsOperations } = await import("../../scripts/contracts/render-run-attachments.mjs")
  const { renderWorkspaceAttachments } = await import("../../scripts/contracts/render-workspace-attachments.mjs")
  const read = file => readFileSync(file, "utf8").replaceAll("\r", "")
  const expected = readFileSync(new URL("../../lib/agent/codevalancheWorkspaceAttachments.ts", import.meta.url), "utf8").replaceAll("\r", "")
  const project = read => renderWorkspaceAttachments(read, attachmentsOperations(read))
  assert.equal(project(read), expected)
  const native = "desktop/native/rust/"
  const http = native + "codevalanche-conversations/src/conversation_http.rs"
  const routes = native + "codevalanche-conversations/src/routes.rs"
  const phone = native + "codevalanche-phone-bridge/src/policy.rs"
  const service = native + "codevalanche-agent-runtime/src/http/metadata/service.rs"
  const browser = "desktop/bridge/browser/operations.json"
  const cases = [
    [routes, "14 * 1024 * 1024", "13 * 1024 * 1024"],
    [routes, 'chat-attachments",methods:&["GET", "POST"]', 'chat-attachments",methods:&["GET", "PUT"]'],
    [http, 'ChatAttachments, "GET"', 'ChatAttachments, "PATCH"'],
    [http, 'ChatAttachments, "POST"', 'ChatAttachments, "PUT"'],
    [http, 'txt("batchId", 1, 96, false)', 'txt("batchId", 1, 94, false)'],
    [http, 'txt("fileName", 1, 1024, false)', 'txt("fileName", 1, 1000, false)'],
    [http, 'txt("mimeType", 1, 160, false)', 'txt("mimeType", 1, 120, false)'],
    [http, 'txt("contentBase64", 1, usize::MAX, false)', 'txt("contentBase64", 1, 200, false)'],
    [http, 'Some((1, 96))', 'Some((1, 95))'],
    [http, /("removedAttachmentIds",\s+0,\s+)64,/u, "$163,"],
    [http, 'Response::json(201, &Uploaded { ok: true, attachment })', 'Response::json(202, &Uploaded { ok: true, attachment })'],
    [http, 'get("attachmentId")', 'get("otherId")'],
    [service, "body: bytes,", "body: shortened,"],
    [service, "upload::created(&row)", "upload::created(&other)"],
    [phone, '["mirror", "attachments", workspace, attachment]', '["mirror", "files", workspace, attachment]'],
    [phone, "workspaceId={}&attachmentId={}", "attachmentId={}&workspaceId={}"],
    [browser, "/companion/browser/attachments/upload", "/companion/browser/attachments/write"],
    [browser, "/mirror/attachments/{workspaceId}/{attachmentId}", "/mirror/attachments/{attachmentId}/{workspaceId}"],
    [browser, '"removedAttachmentIds": "array"', '"removedAttachmentIds": "string"'],
  ]
  let rejected = 0
  for (const [file, from, to] of cases) {
    const changed = read(file).replace(from, to)
    assert.notEqual(changed, read(file), String(from))
    let output
    try { output = project(key => key === file ? changed : read(key)) }
    catch (error) {
      assert.match(error.message, /^(?:Workspace attachment mismatch:|Unsupported attachment owner: (?:GET channels|POST summary)$)/u)
      rejected++
      continue
    }
    assert.notEqual(output, expected, String(from))
  }
  t.diagnostic("WORKSPACE_ATTACHMENT " + JSON.stringify({ cases: cases.length, rejected, changed: cases.length - rejected }))
})
