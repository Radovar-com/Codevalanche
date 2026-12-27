import assert from "node:assert/strict"
import test from "node:test"
import { readFileSync } from "node:fs"
import { registerHooks } from "node:module"

const read = file => readFileSync(new URL("../../" + file, import.meta.url), "utf8").replaceAll("\r", "")
const load = () => import("../../lib/agent/codevalancheChatAttachments.ts")
const row = { batchId: "batch_1", id: "ack", fileName: "note.txt", mimeType: "text/plain", sizeBytes: 2, kind: "document" }
const post = async (value, status = 201, batch = row.batchId) =>
  (await load()).readWorkspaceAttachment(Response.json(value, { status }), batch, row)

test("an explicit refusal or an unrelated upload cannot mark a pending or a transient file ready", async t => {
  const mock = registerHooks({ resolve(id, ctx, next) {
    if (id === "react" && ctx.parentURL?.endsWith("/useStudioChatAttachments.ts")) {
      return next("data:text/javascript,export const useRef=current=>({current}),useState=x=>[x,()=>{}]",ctx)
    }
    return next(id,ctx)
  } })
  t.after(() => mock.deregister())
  const { useStudioChatAttachments } = await import("../../app/studio/_components/containers/useStudioChatAttachments.ts")
  const old = Object.getOwnPropertyDescriptor(globalThis, "FileReader")
  t.after(() => old ? Object.defineProperty(globalThis, "FileReader", old) : Reflect.deleteProperty(globalThis, "FileReader"))
  globalThis.FileReader = class {
    readAsDataURL() { this.result = "data:text/plain;base64,aGk="; this.onload() }
  }
  const file = new File(["hi"], row.fileName, { type: row.mimeType })
  const actions = []
  const hook = useStudioChatAttachments({
    conversationKey: "chat", workspaceId: "ws", hasWorkspace: true,
    getAttachmentInputs: () => ({ pendingChatAttachments: [], attachmentBatchId: row.batchId }),
    dispatch: action => actions.push(action), setError: () => {}, updateActiveComposerDraftAttachments: () => [],
  })
  let reply
  const calls = []
  t.mock.method(globalThis, "fetch", async (path, init) => {
    calls.push({ path, method: init.method, request: JSON.parse(init.body) })
    return Response.json(reply)
  })
  for (reply of [{ ok: false, attachment: row }, { ok: true, attachment: { ...row, batchId: "other" } },
    { ok: true, attachment: {} }]) {
    await hook.handleAddChatAttachmentFiles([file])
    assert.equal(actions.at(-1)?.patch?.status, "error")
    await assert.rejects(hook.uploadTransientChatAttachmentFile(file, row.batchId))
  }
  reply = { attachment: row }
  await hook.handleAddChatAttachmentFiles([file])
  assert.equal(actions.at(-1).patch.status, "ready")
  assert.equal((await hook.uploadTransientChatAttachmentFile(file, row.batchId)).id, row.id)
  assert.equal(calls.length, 8)
  for (const [i, call] of calls.entries()) {
    assert.equal(call.path, "/api/codevalanche/workspaces/ws/chat-attachments")
    assert.equal(call.method, "POST")
    assert.deepEqual(call.request, { batchId: row.batchId, fileName: row.fileName, mimeType: row.mimeType,
      contentBase64: "aGk=", ...(i % 2 ? {} : { removedAttachmentIds: [] }) })
  }
})

test("an upload confirms only complete, bounded metadata for the matching batch and content type", async () => {
  for (const value of [{ attachment: row }, { ok: true, attachment: row }]) {
    const reply = await post(value)
    assert.equal(reply.ok, true)
    assert.deepEqual(reply.attachment, row)
  }
  const native = { ok: true, attachment: row }
  const { readWorkspaceAttachment } = await load()
  const stem = "x".repeat(239)
  const clipped = { ...row, fileName: stem + "\ufffd" }
  assert.equal((await readWorkspaceAttachment(Response.json({ attachment: clipped }), row.batchId,
    { ...row, fileName: "folder/" + stem + "🐈.txt" })).ok, true)
  assert.equal((await post(native, 409)).ok, false)
  assert.equal((await post(native, 201, "other")).ok, false)
  for (const value of [null, [], {}, { ...native, ok: 1 }, { ...native, error: "bad" }, { ...native, code: "refused" }]) {
    assert.equal((await post(value)).ok, false)
  }
  for (const key of Object.keys(row)) {
    assert.equal((await post({ attachment: { ...row, [key]: undefined } })).ok, false)
  }
  for (const patch of [{ id: "" }, { batchId: "other" }, { fileName: "foreign.txt" }, { fileName: "x".repeat(241) }, { sizeBytes: -1 },
    { mimeType: "image/png" }, { sizeBytes: 1.5 }, { sizeBytes: 10485761 }, { kind: "image" }]) {
    assert.equal((await post({ attachment: { ...row, ...patch } })).ok, false)
  }
})

test("invalid JSON fails cleanly and a rate limit keeps its public error", async () => {
  const { readWorkspaceAttachment } = await load()
  assert.equal((await readWorkspaceAttachment(new Response("bad"), row.batchId, row)).ok, false)
  const errorInfo = { area: "limits", messageKey: "errors.limits.exceeded", retryable: true, code: "rate_limit_exceeded" }
  const reply = await post({ error: "rate_limit_exceeded", errorInfo }, 429)
  assert.equal(reply.ok, false)
  assert.equal(reply.error, "rate_limit_exceeded")
  assert.deepEqual(reply.errorInfo, errorInfo)
})

test("the project and desktop routes agree on the summary and share the composer byte and count caps", async () => {
  const { attachmentPolicy } = await load()
  const { STUDIO_CHAT_ATTACHMENT_MAX_BYTES, STUDIO_CHAT_ATTACHMENT_MAX_COUNT } =
    await import("../../app/studio/_components/containers/studioChatAttachmentModel.ts")
  const { CODEVALANCHE_ROUTE_WRITE_TIMEOUT_MS } = await import("../../lib/client-runtime/codevalancheRouteRequest.ts")
  assert.equal(CODEVALANCHE_ROUTE_WRITE_TIMEOUT_MS, 300000)
  assert.equal(attachmentPolicy.upload.limits.count.value, STUDIO_CHAT_ATTACHMENT_MAX_COUNT)
  assert.equal(attachmentPolicy.read.limits.file.value, STUDIO_CHAT_ATTACHMENT_MAX_BYTES)
  assert.equal(attachmentPolicy.upload.limits.file.value, STUDIO_CHAT_ATTACHMENT_MAX_BYTES)
  assert.deepEqual(attachmentPolicy.upload.summary.slice().sort(), Object.keys(row).sort())
  assert.deepEqual(attachmentPolicy.read.channels, ["limits", "bytes"])
  const { attachmentsOperations } = await import("../../scripts/contracts/render-run-attachments.mjs")
  const owner = "desktop/native/rust/codevalanche-conversations/src/attachments/mod.rs"
  for (const [key, value] of [["MAX_BYTES", "1"], ["MAX_COUNT", "13"], ["BATCH_BYTES", "97"], ["FILE_NAME_UTF16", "239"]]) {
    assert.throws(() => attachmentsOperations(file => file !== owner ? read(file) : read(file)
      .replace(new RegExp("const " + key + ": usize = [^;]+;"), "const " + key + ": usize = " + value + ";")), /Attachment owners disagree/u)
  }
})

test("attachments operation projections detect changes in their declarations", async t => {
  const { attachmentsOperations, renderChatAttachments } = await import("../../scripts/contracts/render-run-attachments.mjs")
  const { planMutations, mutateDeclaration } = await import("../../scripts/contracts/agent-action-mutation-plan.mjs")
  const ops = attachmentsOperations(read)
  const client = read("lib/agent/codevalancheChatAttachments.ts")
  const wire = JSON.parse(read("desktop/native/rust/codevalanche-agent-runtime/src/http/message_contract.json")).operations
  for (const operation of Object.keys(ops)) {
    const projection = op => {
      const { policy, ...publicWire } = op
      return { client: renderChatAttachments({ ...ops, [operation]: op }), wire: publicWire }
    }
    const expected = { client, wire: wire[operation] }
    assert.deepEqual(projection(ops[operation]), expected)
    const cases = planMutations(operation, ops[operation])
    const refused = []
    for (const item of cases) {
      let candidate
      const changed = mutateDeclaration(ops[operation], item)
      try { candidate = projection(changed) } catch (error) {
        assert.match(error.message, /^Unsupported attachments operation declaration$/u, item.id)
        refused.push(item.id)
        continue
      }
      assert.notDeepEqual(candidate, expected, item.id)
    }
    assert.deepEqual(projection(attachmentsOperations(read)[operation]), expected)
    t.diagnostic(JSON.stringify({ operation, total: cases.length, refused, changed: cases.filter(c => !refused.includes(c.id)).map(c => c.id) }))
  }
})

test("typed attachment owners retain the revision-2 wire and distinguish phone queries, uploads and replies", async () => {
  const { attachmentsOperations, renderChatAttachments } = await import("../../scripts/contracts/render-run-attachments.mjs")
  const root = "desktop/native/rust/codevalanche-agent-runtime/src/http/"
  const operations = attachmentsOperations(read)
  const wire = JSON.parse(read(root + "message_contract.json")).operations
  for (const [id, op] of Object.entries(operations)) {
    const { policy, ...route } = op
    assert.deepEqual(Object.keys(policy).slice(0, 2), ["request", "response"])
    assert.deepEqual(Object.keys(route), ["method", "path", "action"])
    assert.deepEqual(route, wire[id])
    if (id === "chatAttachments.read") {
      const owner = JSON.parse(read("contracts/agent-replies/chatAttachments.read.json"))
      assert.deepEqual(Object.keys(owner), ["method", "path", "action", "policy"])
      assert.deepEqual(op, owner)
      continue
    }
    const file = root + "metadata/attachments/" + id.split(".")[1] + "_contract.rs"
    const owner = read(file)
    assert.match(owner, /const fn operation_contract\(\) -> crate::http::runs::message_contract::Message/u)
    assert.match(owner, /crate::http::runs::message_contract::declare!\(/u)
  }
  const lookup = operations["chatAttachments.read"].policy
  const send = operations["chatAttachments.upload"].policy
  assert.deepEqual([lookup.request.empty, lookup.request.pair], ["limits", "bytes"])
  assert.equal(lookup.response.limits.maxBytes, send.limits.file.value)
  assert.equal(lookup.response.limits.maxCount, send.limits.count.value)
  assert.deepEqual(send.request.optionalNullish, ["workspaceId"])
  assert.deepEqual(send.request.raw, ["contentBase64"])
  assert.deepEqual(send.response.attachment, send.summary)
  assert.deepEqual([lookup.response.status, send.response.status], [200, 201])
  const generated = renderChatAttachments(operations)
  assert.equal(generated, read("lib/agent/codevalancheChatAttachments.ts"))
  assert.ok(generated.includes('UploadPolicy["response"]["kinds"][number]'))
})

test("attachment projection detects unilateral native parser and response changes and follows shared bounds", async () => {
  const { attachmentsOperations, renderChatAttachments } = await import("../../scripts/contracts/render-run-attachments.mjs")
  const root = "desktop/native/rust/codevalanche-agent-runtime/src/http/metadata/"
  const source = file => read(root + file + ".rs")
  const edit = (file, before, after) => {
    const original = source(file)
    const changed = original.replace(before, after)
    assert.notEqual(changed, original, before)
    return path => path === root + file + ".rs" ? changed : read(path)
  }
  for (const [file, before, after] of [
    ["service", 'field("attachmentId")', 'field("fileId")'],
    ["service", "wid.is_empty() && aid.is_empty()", "wid.is_empty() || aid.is_empty()"],
    ["service", "body: bytes,", "body: vec![],"],
    ["service", "upload::coded(status, error.code", "upload::coded(status, other.code"],
    ["service", 'required("contentBase64")', 'required("content")'],
    ["service", 'trimmed("batchId", attachments::IDENTIFIER_MAX)', 'trimmed("batchId", attachments::BATCH_BYTES)'],
    ["service", ".nullish().optional()", ".optional()"],
    ["service", "Ok(row) => upload::created(&row)", "Ok(row) => upload::created(&other)"],
    ["route_input", "codevalanche_ai_connections::zod_len(text)", "text.len()"],
    ["attachments", "batch.len() > BATCH_BYTES", "batch.len() >= BATCH_BYTES"],
    ["attachments", '"sizeBytes":item.bytes.len()', '"sizeBytes":0'],
    ["attachments", "Ok(serde_json::Value::Object(summary))", "Ok(row)"],
  ]) {
    const changed = edit(file, before, after)
    assert.throws(() => attachmentsOperations(changed), /Unsupported attachment owner/u, before)
  }
  const get = "contracts/agent-replies/chatAttachments.read.json"
  const post = "contracts/agent-replies/chatAttachments.upload.json"
  const projected = (change, fallback = read, file = get) => {
    const source = JSON.parse(read(file))
    const result = structuredClone(source)
    change(result.policy)
    assert.notDeepEqual(result, source)
    return path => path === file ? JSON.stringify(result) : fallback(path)
  }
  for (const [label, mutate] of [
    ["maxCount", policy => { policy.response.limits.maxCount = 1 }],
    ["pair", policy => { policy.request.pair = "json" }],
  ]) {
    assert.throws(() => attachmentsOperations(projected(mutate)), /Unsupported attachment owner/u, label)
  }
  for (const change of [
    policy => { policy.response.status = 200 },
    policy => { policy.limits.workspaceRoot.value = 512 },
    policy => { policy.errors[0] = "unknown" },
  ]) assert.throws(() => attachmentsOperations(projected(change, read, post)), /Unsupported attachment owner/u)
  const identifier = edit("attachments", "IDENTIFIER_MAX: usize = 512", "IDENTIFIER_MAX: usize = 513")
  const bounds = projected(policy => { policy.limits.identifier.value = 513 }, identifier)
  assert.throws(() => attachmentsOperations(bounds), /Unsupported attachment owner/u)
  const changed = attachmentsOperations(projected(policy => {
    policy.limits.workspaceId.value = 513
    policy.request.batchInputMax = 513
  }, bounds, post))
  assert.equal(changed["chatAttachments.read"].policy.limits.identifier.value, 513)
  assert.equal(changed["chatAttachments.upload"].policy.request.batchInputMax, 513)
  assert.equal(changed["chatAttachments.upload"].policy.limits.batchId.value, 96)
  assert.notEqual(renderChatAttachments(changed), read("lib/agent/codevalancheChatAttachments.ts"))
})

test("visual files use the exact raw POST, byte cap and cancellation from Rust", async () => {
  const { uploadStudioVisual, visualUpload } = await import("../../lib/agent/codevalancheVisualAttachments.ts")
  assert.equal(visualUpload.maxBytes, 5_000_000)
  assert.deepEqual(visualUpload.mimeTypes, ["image/png", "image/jpeg", "image/webp"])
  const frames = []
  const controller = new AbortController()
  const send = async (url, init) => { frames.push({ url, init }); return Response.json({ ok: false }, { status: 413 }) }
  const sendFile = file => uploadStudioVisual("ws / 2", file, controller.signal, send)
  for (const file of [{ type: "image/png", size: 5_000_001 }, { type: "image/jpeg", size: 0 }, { type: "image/gif", size: 4 }]) {
    assert.equal((await sendFile(file)).kind, "invalid")
  }
  assert.equal(frames.length, 0)
  for (const type of visualUpload.mimeTypes) {
    const file = { type, size: 5_000_000 }
    assert.equal((await sendFile(file)).kind, "refused")
    const { url, init } = frames.at(-1)
    assert.equal(url, "/api/codevalanche/workspaces/ws%20%2F%202/chat-attachments/generated")
    assert.equal(init.method, "POST")
    assert.deepEqual(init.headers, { "Content-Type": type })
    assert.equal(init.signal, controller.signal)
    assert.equal(init.body, file)
  }
  controller.abort()
  assert.equal((await sendFile({ type: "image/png", size: 1 })).kind, "canceled")
  assert.equal(frames.length, 3)
})

test("visual receipts match both native and legacy readers and reject contradictory replies", async () => {
  const { uploadStudioVisual } = await import("../../lib/agent/codevalancheVisualAttachments.ts")
  const { sanitizeStudioAppearance } = await import("../../app/studio/_components/codevalancheStudioVisualAppearance.ts")
  const bytes = Uint8Array.of(137, 80, 78, 71, 13, 10, 26, 10)
  const file = new File([bytes], "test.png", { type: "image/png" })
  const { createHash } = await import("node:crypto")
  const id = createHash("sha256").update(bytes).digest("hex")
  const controller = new AbortController()
  const upload = reply => uploadStudioVisual("w", file, controller.signal, async () => reply)
  assert.deepEqual(await upload(Response.json({ ok: true, id })), { ok: true, id })
  assert.deepEqual(sanitizeStudioAppearance({ kind: "image", id }), { kind: "image", id })
  assert.deepEqual(await upload(Response.json({ ok: true, id, future: 1 })), { ok: true, id })
  for (const bad of [id.toUpperCase(), id.slice(1), id + "a", id + "\n", "z".repeat(64), [], 1]) {
    assert.equal(sanitizeStudioAppearance({ kind: "image", id: bad }), null)
    assert.equal((await upload(Response.json({ ok: true, id: bad }))).kind, "invalid")
  }
  for (const reply of [{ id }, { ok: true }, { ok: 1, id }, { ok: false, id }, { ok: true, id: "a".repeat(64) },
    { ok: true, id, error: "failed" }, { ok: true, id, reason: "write_failed" }, { ok: true, id, code: 404 }]) {
    assert.equal((await upload(Response.json(reply))).kind, "invalid")
  }
  for (const status of [201, 400, 413, 503]) assert.equal((await upload(Response.json({ ok: true, id }, { status }))).kind, "invalid")
  assert.equal((await upload(new Response("{"))).kind, "invalid")
  assert.equal((await upload(new Response(new ReadableStream({ start(c) { c.error(new DOMException("late", "TimeoutError")) } })))).kind, "invalid")
  assert.equal((await uploadStudioVisual("w", file, controller.signal, async () => {
    controller.abort()
    return Response.json({ ok: true, id })
  })).kind, "canceled")
})

test("visual picker keeps a good selection through a failed upload and only saves a valid retry", async () => {
  const { createHookHost, loadWholeModule } = await import("../_helpers/repair-r13/searchReplaceHookHarness.mts")
  const { createHash } = await import("node:crypto")
  const file = "app/studio/_components/CodevalancheStudioVisualPicker.tsx"
  const specifiers = [...read(file).matchAll(/from ['"]([^'"]+)['"]/g)].map(match => match[1])
  const host = createHookHost()
  const saved = { projects: { w: { kind: "image", id: "b".repeat(64) } } }
  const writes = []
  const bytes = Uint8Array.of(137, 80, 78, 71, 13, 10, 26, 10)
  const id = createHash("sha256").update(bytes).digest("hex")
  const picked = new File([bytes], "test.png", { type: "image/png" })
  let reply = async () => Response.json({ ok: true, id: "not-an-image-id" })
  const { VisualPicker } = loadWholeModule(file, {
    ...Object.fromEntries(specifiers.map(key => [key, {}])),
    react: { ...host.react, useSyncExternalStore: () => saved },
    "./codevalancheStudioVisualAppearance.ts": await import("../../app/studio/_components/codevalancheStudioVisualAppearance.ts"),
    "./codevalancheStudioVisualAppearanceStore.ts": { writeVisualAppearance: (...args) => { writes.push(args); return true } },
    "../../../lib/agent/codevalancheVisualAttachments.ts": await import("../../lib/agent/codevalancheVisualAttachments.ts"),
    "../../../lib/generated/contracts/workspace-routes/index.ts": await import("../../lib/generated/contracts/workspace-routes/index.ts"),
    "@/lib/client-runtime/codevalancheRouteRequest": { requestCodevalancheRoute: () => reply() },
    "@/lib/localization/codevalancheStudioLocalization": { translateCodevalancheStudio: key => key },
    "@/components/ui/button": { Button: "button" },
    "@/components/ui/radio-cards": { RadioCards: "radio" },
    "@/components/ui/banner": { Banner: "banner" },
  })
  const view = () => host.render(() => VisualPicker({ open: true, group: "projects", workspaceId: "w", onOpenChange() {} }))
  function* walk(node) {
    if (Array.isArray(node)) { for (const child of node) yield* walk(child); return }
    if (!node?.props) return
    yield node
    yield* walk(node.props.children)
  }
  const find = match => [...walk(view())].find(match)
  const save = () => find(node => node.props.children === "studio.core.save").props
  const selected = () => JSON.parse(find(node => node.type === "radio").props.value)
  const choose = async () => {
    find(node => node.props.type === "file").props.onChange({ target: { files: [picked] } })
    for (let n = 0; n < 2000 && !find(node => node.props.children === "studio.core.save"); n++) {
      await new Promise(resolve => setImmediate(resolve))
    }
  }
  try {
    view()
    await choose()
    assert.deepEqual(selected(), saved.projects.w)
    assert.ok(find(node => node.type === "banner"))
    assert.equal(save().disabled, true)
    save().onClick()
    assert.deepEqual(writes, [])
    reply = async () => { throw new DOMException("late", "TimeoutError") }
    await choose()
    assert.deepEqual(selected(), saved.projects.w)
    assert.equal(save().disabled, true)
    reply = async () => Response.json({ ok: true, id })
    await choose()
    assert.equal(save().disabled, false)
    assert.deepEqual(selected(), { kind: "image", id })
    save().onClick()
    assert.deepEqual(writes, [["projects", "w", { kind: "image", id }]])
  } finally { host.dispose() }
})

test("visual projection detects changed native routes, receipts, limits and identifiers", async () => {
  const { renderVisualUpload } = await import("../../scripts/contracts/render-run-attachments.mjs")
  const current = renderVisualUpload(read)
  assert.equal(current, read("lib/agent/codevalancheVisualAttachments.ts"))
  const mutate = (source, before, after) => renderVisualUpload(file =>
    file.endsWith("/" + source) ? read(file).replace(before, after) : read(file))
  const owner = "attachments/generated.rs"
  assert.notEqual(mutate("routes.rs", "GENERATED_UPLOAD_BYTES: usize = 5_000_000", "GENERATED_UPLOAD_BYTES: usize = 5_000_001"), current)
  assert.notEqual(mutate(owner, 'Some(("image/png"', 'Some(("image/bmp"'), current)
  assert.throws(() => mutate("conversation_http.rs", 'GeneratedAttachments, "POST"', 'GeneratedAttachments, "PUT"'), /visual upload route/)
  assert.throws(() => mutate(owner, 'PickReply::Saved { ok: true, id }', 'PickReply::Saved { ok: true, image_id: id }'), /visual upload receipt/)
  assert.throws(() => mutate(owner, "IMAGE_ID_LENGTH: usize = 64", "IMAGE_ID_LENGTH: usize = 32"), /visual upload image identifier/)
})
