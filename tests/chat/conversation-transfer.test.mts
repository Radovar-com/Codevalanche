import assert from "node:assert/strict"
import { registerHooks } from "node:module"
import test from "node:test"
import { CODEVALANCHE_ROUTE_LOCAL_READ_TIMEOUT_MS, CODEVALANCHE_ROUTE_WRITE_TIMEOUT_MS } from "../../lib/client-runtime/codevalancheRouteRequest.ts"
import { createConversationTransfer } from "../../lib/desktop/conversation-transfer/conversationTransferClient.ts"
import { loadCodevalancheLocaleBundle } from "../../lib/localization/codevalancheLocaleBundleRegistry.ts"
import { CODEVALANCHE_UI_LOCALE_TAGS } from "../../lib/localization/codevalancheLocaleCatalog.ts"

const transcript = '{"format":"codevalanche.conversation.v1","transcript":{"title":"Synthetic","messages":[{"role":"user","body":"first"},{"role":"assistant","body":"second"}]},"sha256":"test"}'
const pendingMessages = [
  { role: "user", title: "Question", body: "first", createdAt: "2026-01-01T00:00:00.000Z" },
  { role: "assistant", title: "Reply", body: "second", createdAt: "2026-01-01T00:00:01.000Z" },
]

test("the project sees a read-only preview before committing the exact chosen file", async () => {
  const requests: Array<{ path: string; method?: string; body: BodyInit | null | undefined }> = []
  const transfer = createConversationTransfer(async (path, init) => {
    requests.push({ path, method: init?.method, body: init?.body })
    if (path.endsWith("/preview")) {
      return Response.json({ title: "Synthetic", total: 2, pending: 1, willCreateConversation: false, messages: [
        { role: "assistant", title: "Reply", body: "second", createdAt: "2026-01-01T00:00:01.000Z" },
      ] })
    }
    return Response.json({ conversationId: "cwc_transfer_" + "1".repeat(64), total: 2, pending: 0, imported: 1, createdConversation: false })
  })
  const file = new File([transcript], "conversation.json")
  const prepared = await transfer.preview("project B", file)
  assert.deepEqual(prepared.preview.messages, [
    { role: "assistant", title: "Reply", body: "second", createdAt: "2026-01-01T00:00:01.000Z" },
  ])
  assert.deepEqual(requests, [{ path: "/api/codevalanche/workspaces/project%20B/conversations/transfer/preview", method: "POST", body: transcript }])
  assert.equal((await prepared.commit()).conversationId, "cwc_transfer_" + "1".repeat(64))
  assert.deepEqual(requests[1], { path: "/api/codevalanche/workspaces/project%20B/conversations/transfer/import", method: "POST", body: transcript })
})

test("a rejected preview has no import call, and an export preserves the native file", async () => {
  let called = 0
  const transfer = createConversationTransfer(async (path, init) => {
    called += 1
    if (path.endsWith("/preview")) return new Response(null, { status: 400 })
    assert.equal(path, "/api/codevalanche/workspaces/a/conversations/c%2Fi/export")
    assert.equal(init?.method, "GET")
    return new Response(transcript, { headers: { "Content-Type": "application/json" } })
  })
  await assert.rejects(transfer.preview("a", new File(["invalid"], "bad.json")))
  assert.equal(called, 1)
  assert.equal(await (await transfer.exportFile("a", "c/i")).text(), transcript)
})

for (const stage of ["headers", "body"] as const) {
  test(`JSON export aborts a silent ${stage} read at the local deadline without replaying it`, async (t) => {
    const requests: { path: string; method: string | undefined; signal: AbortSignal | null | undefined }[] = []
    t.mock.method(globalThis, "fetch", (path: string, init?: RequestInit) => {
      const signal = init?.signal
      requests.push({ path, method: init?.method, signal })
      if (stage === "headers") {
        return new Promise<Response>((_resolve, reject) => {
          signal?.addEventListener("abort", () => reject(signal.reason), { once: true })
        })
      }
      return Promise.resolve(new Response(new ReadableStream({
        start(controller) {
          controller.enqueue(new TextEncoder().encode('{"format":'))
          signal?.addEventListener("abort", () => controller.error(signal.reason), { once: true })
        },
      })))
    })
    t.mock.timers.enable({ apis: ["setTimeout"] })
    const outcomes: unknown[] = []
    void createConversationTransfer().exportFile("project A", "chat/1")
      .then(blob => outcomes.push(blob), error => outcomes.push(error))
    assert.equal(requests[0]?.path, "/api/codevalanche/workspaces/project%20A/conversations/chat%2F1/export")
    assert.equal(requests[0]?.method, "GET")

    t.mock.timers.tick(CODEVALANCHE_ROUTE_LOCAL_READ_TIMEOUT_MS - 1)
    await new Promise<void>(resolve => setImmediate(resolve))
    assert.equal(outcomes.length, 0)
    assert.equal(requests[0]?.signal?.aborted ?? false, false)

    t.mock.timers.tick(1)
    await new Promise<void>(resolve => setImmediate(resolve))
    assert.equal(outcomes.length, 1, "the default caller receives a failure at 35 s")
    const [failure] = outcomes
    assert.ok(failure instanceof Error)
    assert.equal(failure.name, "TimeoutError")
    assert.equal(failure, requests[0]?.signal?.reason)
    assert.equal(requests[0]?.signal?.aborted, true)
    assert.equal(requests.length, 1)
  })
}

for (const operation of ["preview", "import"] as const) {
  test("silent transfer " + operation + " expires without resending the archive", async t => {
    const path = "/api/codevalanche/workspaces/project%20B/conversations/transfer/"
    const deadline = operation === "preview" ? CODEVALANCHE_ROUTE_LOCAL_READ_TIMEOUT_MS : CODEVALANCHE_ROUTE_WRITE_TIMEOUT_MS
    const requests: Array<{ url: string; init?: RequestInit }> = []
    t.mock.method(globalThis, "fetch", (url: string, init?: RequestInit) => {
      requests.push({ url, init })
      const signal = init?.signal
      if (url === path + "import") {
        return Promise.resolve(new Response(new ReadableStream({
          start(controller) {
            controller.enqueue(new TextEncoder().encode('{"conversationId":'))
            signal?.addEventListener("abort", () => controller.error(signal.reason), { once: true })
          },
        })))
      }
      if (operation === "import") {
        return Promise.resolve(Response.json({ title: "Synthetic", total: 2, pending: 2, willCreateConversation: true, messages: pendingMessages }))
      }
      return new Promise<Response>((_resolve, reject) => {
        signal?.addEventListener("abort", () => reject(signal.reason), { once: true })
      })
    })
    t.mock.timers.enable({ apis: ["setTimeout"] })
    const prepared = createConversationTransfer().preview("project B", new File([transcript], "chat.json"))
    const pending = operation === "preview" ? prepared : (await prepared).commit()
    const outcomes: unknown[] = []
    void pending.then(result => outcomes.push(result), error => outcomes.push(error))
    await new Promise<void>(resolve => setImmediate(resolve))
    const expected = operation === "preview" ? [path + "preview"] : [path + "preview", path + "import"]
    assert.deepEqual(requests.map(call => call.url), expected)
    const request = requests.at(-1)?.init
    assert.equal(request?.method, "POST")
    assert.equal(request?.body, transcript)

    t.mock.timers.tick(deadline - 1)
    await new Promise<void>(resolve => setImmediate(resolve))
    assert.deepEqual(outcomes, [])
    assert.equal(request?.signal?.aborted ?? false, false)

    t.mock.timers.tick(1)
    await new Promise<void>(resolve => setImmediate(resolve))
    assert.equal(outcomes.length, 1, "the caller receives a settled timeout without a receipt")
    assert.ok(outcomes[0] instanceof Error)
    assert.equal(outcomes[0].name, "TimeoutError")
    assert.equal(outcomes[0], request?.signal?.reason)
    assert.equal(request?.signal?.aborted, true)
    assert.deepEqual(requests.map(call => call.url), expected)
  })
}

/** Languages whose own word is written exactly as in English. */
const SAME_WORD: Record<string, readonly string[]> = {
  "studio.transfer.agent": ["az", "cs", "da", "fil", "hr", "ig", "mg", "nl", "pl", "sk", "ta", "uz"],
  "studio.transfer.user": ["fil"],
  "studio.transfer.assistant": ["fil"],
}

test("the registered bundle delivers the transfer copy in every supported locale", async () => {
  const english = (await loadCodevalancheLocaleBundle("en"))!.messages
  const keys = Object.keys(english).filter(key => key.startsWith("studio.transfer."))
  assert.ok(keys.length >= 21, `${keys.length} transfer keys`)
  for (const locale of CODEVALANCHE_UI_LOCALE_TAGS) {
    const bundle = await loadCodevalancheLocaleBundle(locale)
    assert.ok(bundle)
    for (const key of keys) {
      assert.ok(typeof bundle.messages[key] === "string" && bundle.messages[key].trim(), `${locale}: ${key}`)
      if (SAME_WORD[key]?.includes(locale)) assert.equal(bundle.messages[key], english[key], locale)
      else if (locale !== "en") assert.notEqual(bundle.messages[key], english[key], `${locale}: ${key}`)
    }
  }
})

test("all transfer operations follow the generated path, query and method", async t => {
  const client = new URL("../../lib/desktop/conversation-transfer/conversationTransferClient.ts?contract-probe", import.meta.url)
  const generated = new URL("../../lib/generated/contracts/workspace-routes/index.ts", import.meta.url).href
  const fixture = "data:text/javascript," + encodeURIComponent(
    "import * as actual from " + JSON.stringify(generated) + ";\n" +
    [
      ["codevalancheExportWorkspaceConversationRequest", "HEAD", "export"],
      ["codevalanchePreviewWorkspaceConversationImportRequest", "PUT", "preview"],
      ["codevalancheImportWorkspaceConversationRequest", "PATCH", "import"],
    ].map(([name, method, operation]) =>
      "export function " + name + "(...args) { const result = actual." + name +
      "(...args); return { path: result.path + '?fixture=" + operation + "%2Fone', method: '" + method + "' } }",
    ).join("\n"),
  )
  const hook = registerHooks({
    resolve(specifier, context, nextResolve) {
      const resolved = nextResolve(specifier, context)
      return context.parentURL === client.href && resolved.url === generated ? { url: fixture, shortCircuit: true } : resolved
    },
  })
  t.after(() => hook.deregister())

  const { createConversationTransfer: create } = await import(client.href) as typeof import("../../lib/desktop/conversation-transfer/conversationTransferClient.ts")
  const workspaceId = "project /?#%é"
  const conversationId = "chat/?#%"
  const preview = { title: "Synthetic", total: 2, pending: 1, willCreateConversation: false, messages: pendingMessages.slice(1) }
  const receipt = { conversationId: "cwc_transfer_" + "1".repeat(64), total: 2, pending: 0, imported: 1, createdConversation: false }
  const responses = [new Response(transcript), Response.json(preview), Response.json(receipt)]
  const calls: Array<{ path: string; init?: RequestInit }> = []
  t.mock.method(globalThis, "fetch", async (path: string, init?: RequestInit) => {
    calls.push({ path, init })
    return responses[calls.length - 1]
  })

  const transfer = create()
  assert.equal(await (await transfer.exportFile(workspaceId, conversationId)).text(), transcript)
  const prepared = await transfer.preview(workspaceId, new File([transcript], "conversation.json"))
  assert.deepEqual(prepared.preview, preview)
  assert.equal(calls.length, 2, "import only starts at commit")
  assert.deepEqual(await prepared.commit(), receipt)
  const prefix = "/api/codevalanche/workspaces/project%20%2F%3F%23%25%C3%A9/conversations"
  assert.deepEqual(calls.map(({ path, init }) => [path, init?.method, init?.body]), [
    [prefix + "/chat%2F%3F%23%25/export?fixture=export%2Fone", "HEAD", undefined],
    [prefix + "/transfer/preview?fixture=preview%2Fone", "PUT", transcript],
    [prefix + "/transfer/import?fixture=import%2Fone", "PATCH", transcript],
  ])
  for (const { init } of calls) {
    assert.equal(init?.cache, "no-store")
    assert.equal(init?.credentials, "same-origin")
  }
  assert.ok(calls[0]?.init?.signal instanceof AbortSignal)
  for (const { init } of calls.slice(1)) {
    assert.equal(new Headers(init?.headers).get("Content-Type"), "application/json")
    assert.ok(init?.signal instanceof AbortSignal)
  }
})
