import assert from "node:assert/strict"
import { readFileSync } from "node:fs"
import { registerHooks } from "node:module"
import test from "node:test"
import { createHookHost, deferred } from "../_helpers/repair-r13/searchReplaceHookHarness.mts"
import { renderReactions, reactionOutput, reactionContract } from "../../scripts/contracts/generate-message-reactions.mjs"
import { readReactionReply, reactionChange } from "../../app/studio/_components/codevalancheMessageReactions.ts"

const agent = { target: "prompt:r", by: "agent", emoji: "heart", at: "today" }
const mine = { target: "answer:r", by: "user", emoji: "like", at: "today" }
const click = { target: mine.target, emoji: mine.emoji, on: true, excerpt: "ok" }
const reply = (rows, extra = {}, status = 200) => Response.json({ ok: true, reactions: rows, ...extra }, { status })
const flush = () => new Promise(resolve => setImmediate(resolve))
const keys = value => value.list.map(row => [row.target, row.by, row.emoji])
const saved = [["prompt:r", "agent", "heart"]]
const both = [...saved, ["answer:r", "user", "like"]]

// Invoke the provider itself. The host supplies React scheduling and the unrelated run step source.
// Leave the generated paths, transport deadline, native readers, optimistic state and save queue real.
async function mount(t, rows = [agent]) {
  const host = createHookHost()
  const provider = new URL("../../app/studio/_components/CodevalancheStudioMessageReactionsProvider.ts", import.meta.url)
  provider.searchParams.set("witness", t.name)
  const ports = "data:text/javascript," + encodeURIComponent([
    "let react; export function set(value){react=value}",
    "export const createElement=(type,props,children)=>({type,props:{...props,children}})",
    "export const createContext=value=>({Provider:'context',value})",
    "export const useState=(...a)=>react.useState(...a),useEffect=(...a)=>react.useEffect(...a),useRef=(...a)=>react.useRef(...a)",
    "export const useCallback=(...a)=>react.useCallback(...a),useMemo=(...a)=>react.useMemo(...a),useContext=x=>x.value",
    "export const useSyncExternalStore=(_,read)=>read(),readCodevalancheAgentRunSteps=()=>({snapshot:{steps}}),subscribeCodevalancheAgentRunSteps=()=>()=>{}",
    "export const steps=[]",
    "export const toasts=[],showToast=value=>toasts.push(value),translateCodevalancheStudio=key=>key",
  ].join("\n")) + "#" + encodeURIComponent(t.name)
  const mock = await import(ports)
  mock.set(host.react)
  const hooks = registerHooks({ resolve(spec, ctx, next) {
    if (ctx.parentURL === provider.href) {
      if (["react", "@/components/ui/toast", "@/lib/localization/codevalancheStudioLocalization.ts",
        "./codevalancheAgentRunStepsStore"].includes(spec)) return next(ports, ctx)
      if (spec.startsWith("@/")) return next(new URL("../../" + spec.slice(2), import.meta.url).href, ctx)
    }
    return next(spec, ctx)
  } })
  t.after(() => { host.dispose(); hooks.deregister() })
  const { CodevalancheStudioMessageReactionsProvider } = await import(provider.href)
  const props = { workspaceId: "w/x", conversationId: "c?1", liveRunId: null, children: "chat" }
  const view = patch => host.render(() =>
    CodevalancheStudioMessageReactionsProvider(Object.assign(props, patch)).props.value)
  let respond = () => reply(rows)
  const calls = []
  t.mock.method(globalThis, "fetch", async (path, init) => {
    calls.push({ path, method: init.method, body: init.body ? JSON.parse(init.body) : null })
    return respond(init.method)
  })
  view()
  await flush()
  assert.deepEqual(calls, [{ path: "/api/codevalanche/workspaces/w%2Fx/conversations/c%3F1/reactions", method: "GET", body: null }])
  return { view, calls, steps: mock.steps, toasts: mock.toasts, answer: fn => { respond = fn } }
}

test("a completed reaction step refreshes the current run once", async t => {
  const { view, calls, steps, answer } = await mount(t)
  view({ liveRunId: "r" })
  await flush()
  assert.equal(calls.length, 2)
  steps.push({ status: "done", toolName: "unrelated" }, { status: "running", toolName: "mcp__codevalanche_peer__codevalanche_react" })
  view()
  await flush()
  assert.equal(calls.length, 2)
  answer(() => reply([agent, mine]))
  steps[1].status = "done"
  view()
  await flush()
  assert.deepEqual(keys(view()), both)
  await flush()
  assert.equal(calls.length, 3)
})

test("reaction provider keeps the last list on ambiguous or foreign GET", async t => {
  const { view, answer, calls, toasts } = await mount(t)
  assert.deepEqual(keys(view()), saved)
  const bad = [
    () => reply([], {}, 202), () => reply([], {}, 206), () => reply([], {}, 503), () => reply([], { ok: false }),
    () => reply([], { error: "busy" }), () => reply([], { code: "busy" }), () => reply([], { pending: true }),
    () => reply([], { workspaceId: "another" }), () => reply([], { conversationId: "another" }),
    () => Response.json({ reactions: [] }), () => reply([{ ...mine, target: "answer:" }]),
    () => reply([mine, mine]), () => new Response("{"),
  ]
  for (const [i, response] of bad.entries()) {
    answer(response)
    view({ liveRunId: String(i) })
    await flush()
    assert.deepEqual(keys(view()), saved, String(i))
  }
  answer(() => reply([], { conversationId: "c?1", workspaceId: "w/x" }))
  view({ liveRunId: null })
  await flush()
  assert.deepEqual(keys(view()), [])
  assert.equal(calls.length, bad.length + 2)
  assert.deepEqual(toasts, [])
})

test("reaction provider projects good rows without leaking excerpts or coercing emoji keys", async t => {
  const { view } = await mount(t, [{ ...agent, excerpt: "private", toldRunId: "old" }, null,
    { ...mine, emoji: ["eyes"] }, { ...mine, emoji: "future" }, { ...mine, by: "unknown" },
    { ...mine, target: "message:\u0007" }, { ...mine, conversationId: "another" }, mine])
  assert.deepEqual(keys(view()), both)
  assert.deepEqual(Object.keys(view().list[0]).sort(), ["by", "emoji", "target"])
})

test("reaction provider confirms only the requested user PATCH and restores refused removals", async t => {
  const { view, answer, calls, toasts } = await mount(t)
  answer(() => reply([agent, mine]))
  view().change(click)
  assert.deepEqual(keys(view()), both)
  await flush()
  assert.deepEqual(calls.at(-1), { method: "PATCH", body: click, path: calls[0].path })
  const remove = { ...click, on: false, excerpt: "" }
  const bad = [
    () => reply([agent, mine]), () => reply([agent, { ...mine, by: undefined }]), () => reply([agent], {}, 206),
    () => reply([], { ok: false }), () => reply([], { errorInfo: {} }), () => reply([], { conversationId: "wrong" }),
    () => { throw Error("offline") },
  ]
  for (const [i, response] of bad.entries()) {
    answer(response)
    view().change(remove)
    assert.deepEqual(keys(view()), saved)
    await flush()
    assert.deepEqual(keys(view()), both)
    assert.equal(toasts.length, i + 1)
  }
  answer(() => reply([agent]))
  view().change(remove)
  await flush()
  assert.deepEqual(keys(view()), saved)
  assert.equal(calls.length, bad.length + 3)
})

test("reaction provider cannot use another target, actor or emoji as a save receipt", async t => {
  const { view, answer, toasts } = await mount(t)
  for (const [i, change] of [{ by: "agent" }, { target: "answer:other" }, { emoji: "eyes" }].entries()) {
    answer(() => reply([agent, { ...mine, ...change }]))
    view().change(click)
    await flush()
    assert.deepEqual(keys(view()), saved)
    assert.equal(toasts.length, i + 1)
  }
})

test("reaction provider serializes opposite clicks and refreshes after the queue", async t => {
  const { view, answer, calls, toasts } = await mount(t)
  const first = deferred()
  answer(() => first.promise)
  view().change(click)
  view().change({ ...click, on: false })
  await flush()
  assert.deepEqual(calls.map(call => call.method), ["GET", "PATCH"])
  assert.deepEqual(keys(view()), saved)
  answer(() => reply([], { ok: false }, 503))
  first.resolve(reply([], { ok: false }, 503))
  await flush()
  assert.deepEqual(keys(view()), saved)
  assert.equal(toasts.length, 2)
  const write = deferred()
  answer(method => method === "GET" ? reply([agent, mine]) : write.promise)
  view().change(click)
  await flush()
  view({ liveRunId: "busy" })
  await flush()
  assert.equal(calls.length, 4)
  write.resolve(reply([agent, mine]))
  await flush()
  assert.deepEqual(keys(view()), both)
  assert.deepEqual(calls.map(call => call.method), ["GET", "PATCH", "PATCH", "PATCH", "GET"])
})

test("reaction provider rejects an invalid identity before dispatch and budgets Unicode scalars", async t => {
  const { view, answer, calls } = await mount(t)
  for (const target of ["other:a", "answer: ", "answer:\u0007", "answer:\ud800", "answer:" + "🧭".repeat(201)]) {
    view().change({ ...click, target })
  }
  await flush()
  assert.equal(calls.length, 1)
  const target = "message:" + "🧭".repeat(200)
  answer(() => reply([agent, { ...mine, target }]))
  view().change({ ...click, target })
  await flush()
  assert.equal(calls[1].body.target, target)
  assert.equal(view().list[1].target, target)
})

test("reaction provider drops replies and callbacks from a previous conversation", async t => {
  const { view, answer, calls, toasts } = await mount(t)
  const stale = view().change
  const delayed = deferred()
  answer(() => delayed.promise)
  stale(click)
  await flush()
  answer(() => reply([]))
  assert.deepEqual(keys(view({ conversationId: "other" })), [])
  await flush()
  assert.equal(calls.at(-1).path, "/api/codevalanche/workspaces/w%2Fx/conversations/other/reactions")
  delayed.resolve(reply([], {}, 503))
  await flush()
  stale(click)
  await flush()
  assert.deepEqual(keys(view()), [])
  assert.deepEqual(toasts, [])
  assert.deepEqual(calls.map(call => call.method), ["GET", "PATCH", "GET"])
})

test("a reaction without its time or from another chat cannot prove a scoped HTTP save", async () => {
  const { GET, PATCH, change } = JSON.parse(readFileSync(reactionContract, "utf8"))
  const scope = { workspaceId: "w", conversationId: "c" }
  const saved = reactionChange.parse(change.example)
  const [row] = GET.example.reactions
  const old = { target: row.target, emoji: row.emoji, by: row.by }
  const visible = [old]
  assert.equal(await readReactionReply(reply(visible), scope), null)
  assert.equal(await readReactionReply(reply(visible), scope, saved), null)
  for (const extra of [{ workspaceId: "other" }, { conversationId: "other" }]) {
    const foreign = { ...row, ...extra }
    assert.equal(await readReactionReply(reply([foreign]), scope), null)
    assert.deepEqual(await readReactionReply(reply([foreign, row], {}, GET.status), scope), visible)
    assert.equal(await readReactionReply(reply([foreign, row], {}, PATCH.status), scope, saved), null)
    assert.equal(await readReactionReply(reply([foreign]), scope, { ...saved, on: false }), null)
  }
})

test("Rust reaction request, result, capacity and Unicode identity govern the generated reader", async () => {
  const read = file => readFileSync(file, "utf8").replaceAll("\r", "")
  const contract = JSON.parse(read(reactionContract))
  const current = renderReactions(contract)
  assert.equal(current, read(reactionOutput))
  for (const mutate of [
    c => { c.methods[1] = "POST" }, c => { c.GET.status = 206 }, c => { c.PATCH.status = 202 },
    c => { c.PATCH.cache = "no-store" }, c => { c.GET.fields.reactions = "object" },
    c => { c.change.fields.enabled = c.change.fields.on; delete c.change.fields.on },
    c => { c.change.required.pop() }, c => { c.PATCH.row.actor = c.PATCH.row.by; delete c.PATCH.row.by },
    c => { for (const method of c.methods) c[method].row.target = "integer" },
    c => { for (const method of c.methods) c[method].required.pop() },
  ]) {
    const next = structuredClone(contract)
    mutate(next)
    assert.throws(() => renderReactions(next), assert.AssertionError)
  }
  for (const mutate of [c => ++c.limit, c => --c.max, c => { c.emoji[1][1] = "💚" }]) {
    const next = structuredClone(contract)
    mutate(next)
    assert.notEqual(renderReactions(next), current)
  }
  const scope = { workspaceId: "w/x", conversationId: "c?1" }
  const change = reactionChange.parse(contract.change.example)
  // Rust str::trim uses Unicode White_Space. JavaScript trim also removes a BOM.
  assert(reactionChange.safeParse({ ...change, target: "message:\ufeff" }).success)
  assert(!reactionChange.safeParse({ ...change, target: "message:\u2003" }).success)
  for (const method of contract.methods) {
    const { status, example } = contract[method]
    const rows = await readReactionReply(Response.json(example, { status }), scope, method === "PATCH" ? change : undefined)
    assert.deepEqual(rows, [{ target: change.target, by: "user", emoji: change.emoji }])
  }
})
