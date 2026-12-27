// Only the two renderer clients, their generated reader and a simulated
// JavaScript bridge run here. The fake invoke never opens a dialog or a shell.
import assert from "node:assert/strict"
import { registerHooks, stripTypeScriptTypes } from "node:module"
import { isDeepStrictEqual } from "node:util"
import { runInNewContext } from "node:vm"
import { desktopWitnesses } from "./desktop-host-mutation-plan.mjs"

const base = new URL("../../", import.meta.url)
const href = file => new URL(file, base).href
const workspace = "lib/desktop/codevalancheDesktopModeClient.ts"
const pty = "lib/desktop/codevalancheDesktopPtyClient.ts"
let batch = 0

function resolvePty(consumer, desktop) {
  const saved = Object.getOwnPropertyDescriptor(globalThis, "codevalancheDesktop")
  try {
    Object.defineProperty(globalThis, "codevalancheDesktop", { value: desktop, configurable: true })
    const api = consumer.resolveCodevalancheDesktopPtyBridge()
    assert.ok(api, "missing renderer PTY bridge")
    return api
  } finally {
    if (saved) Object.defineProperty(globalThis, "codevalancheDesktop", saved)
    else Reflect.deleteProperty(globalThis, "codevalancheDesktop")
  }
}

async function observe(consumer, source, name, mode) {
  const calls = []
  let reply
  const window = { __TAURI_INTERNALS__: {
    transformCallback: () => 0,
    invoke: async (method, args) => { calls.push([method, structuredClone(args)]); return reply },
  } }
  runInNewContext(source, {
    window, __RENDERER_DRAWS_CONTROLS__: true, __STRIP_HEIGHT__: 36, __MOBILE_BRIDGE_AVAILABLE__: false,
  })
  const desktop = window.codevalancheDesktop
  let answer, request
  if (name === "pty_write") {
    const api = resolvePty(consumer, desktop)
    const sessionId = "fixture"
    const data = mode === "over" ? "😀".repeat(32_768) + "x" : mode === "edge" ? "😀".repeat(32_768) : "fixture"
    reply = mode === "malformed" ? { ok: true, extra: true } : { ok: true }
    request = { sessionId, data }
    answer = await api.write(sessionId, data)
    if (!answer.ok) {
      const expected = mode === "over" ? "codevalanche_pty_input_too_large" : "codevalanche_pty_response_invalid"
      assert.deepEqual(answer, { ok: false, error: expected, message: null })
    }
  } else {
    const invoke = name === "pick_workspace_folder" ? consumer.pickCodevalancheDesktopWorkspaceFolderFromGlobal
      : consumer.createCodevalancheDesktopWorkspaceFolderFromGlobal
    const path = mode === "over" ? "/" + "ă".repeat(16_383) + "x" : mode === "edge" ? "/" + "ă".repeat(16_383) : "/fixture"
    reply = mode === "malformed" ? { ok: true, path } : { ok: true, canceled: false, path }
    request = null
    answer = await invoke({ codevalancheDesktop: desktop })
    assert.equal(answer.canceled, false)
    assert.ok(answer.path === (answer.ok ? path : null), "wrong folder receipt")
    if (!answer.ok) assert.match(answer.error, /returned an invalid response\.$/u)
  }
  assert.ok(calls.length <= 1, "duplicate invoke")
  const sent = calls[0]
  return {
    ok: answer.ok, command: sent?.[0] ?? null,
    samePayload: sent ? isDeepStrictEqual(sent[1], { request }) : null,
  }
}

function editCaller(source, name, incoming, replaceOne) {
  if (name === "pty_write") {
    const write = incoming
      ? "async (sessionId, data) => { await pty.write(sessionId, data); return null }"
      : "(sessionId, data) => pty.write(sessionId, data.slice(0, -1))"
    return replaceOne(source, "...createDesktopPtyControls(pty),",
      "...createDesktopPtyControls({ ...pty, write: " + write + " }),")
  }
  if (incoming) {
    return replaceOne(source, "const answer = readDesktopWorkspaceFolder(command, result)",
      'const answer = readDesktopWorkspaceFolder(command, command === "' + name + '" ? null : result)')
  }
  const route = verb => "globalLike.codevalancheDesktop?." + verb + "WorkspaceFolder,"
  return replaceOne(source, route(name.split("_")[0]), route(name === "pick_workspace_folder" ? "create" : "pick"))
}

export async function desktopConsumerCases({ read, replaceOne, baseline, regenerated, artifact, bridge, generate, record }) {
  const texts = new Map(), links = new Map(), loaded = new Set()
  const run = ++batch
  const hook = registerHooks({
    resolve(id, context, next) {
      const target = next(id, context)
      if (target.url === href(artifact) && links.has(context.parentURL)) {
        return { url: links.get(context.parentURL), shortCircuit: true }
      }
      return target
    },
    load(url, context, next) {
      if (!texts.has(url)) return next(url, context)
      loaded.add(url)
      return { format: "module", shortCircuit: true, source: stripTypeScriptTypes(texts.get(url)) }
    },
  })
  try {
    for (const name of desktopWitnesses) {
      const terminal = name === "pty_write", file = terminal ? pty : workspace
      const id = "tauri:" + name
      const normal = { ok: true, command: name, samePayload: true }
      async function caller(variant, clientSource, generated) {
        const tag = "?desktopMutation=" + run + "-" + name + "-" + variant
        const url = href(file) + tag, projection = href(artifact) + tag
        texts.set(url, clientSource)
        texts.set(projection, generated)
        links.set(url, projection)
        const consumer = await import(url)
        return async mode => {
          const result = await observe(consumer, read(bridge), name, mode)
          assert.ok(loaded.has(url) && loaded.has(projection), "selected renderer or reader did not load")
          return result
        }
      }

      const ordinary = await caller("original", read(file), baseline)
      assert.deepEqual(await ordinary("valid"), normal)
      record("controls", id + ":valid", "accepted")
      assert.deepEqual(await ordinary("malformed"), { ...normal, ok: false })
      record("controls", id + ":malformed", "refused:receipt")
      assert.deepEqual(await ordinary("edge"), normal)
      record("controls", id + ":edge", "accepted:edge")
      const over = await ordinary("over")
      assert.deepEqual(over, terminal ? { ok: false, command: null, samePayload: null } : { ...normal, ok: false })
      record("controls", id + ":over", over.command === null ? "refused:before-send" : "refused:path")

      // The projection has changed. The caller source and fixtures have not.
      const revised = await caller("regenerated", read(file), regenerated[terminal ? "pty" : "workspace"])
      assert.deepEqual(await revised("edge"), normal)
      const now = await revised("over")
      assert.deepEqual(now, normal)
      assert.notEqual(now.ok, over.ok)
      record("limitWitnesses", id + ":regenerated", over.command === null ? "sent:one-over" : "selected:one-over")

      for (const direction of ["outgoing", "incoming"]) {
        const source = editCaller(read(file), name, direction === "incoming", replaceOne)
        assert.ok(generate(key => key === file ? source : read(key)) === baseline, "unexpected caller dependency in generator")
        const changed = await caller(direction, source, baseline)
        const actual = await changed("valid")
        if (direction === "outgoing") {
          const other = name === "pick_workspace_folder" ? "create_workspace_folder" : "pick_workspace_folder"
          assert.deepEqual(actual, terminal ? { ...normal, samePayload: false } : { ...normal, command: other })
          record("callers", id + ":outgoing", actual.command !== name ? "caller:command" : "caller:payload")
        } else {
          assert.deepEqual(actual, { ...normal, ok: false })
          record("callers", id + ":incoming", "caller:lost-receipt")
        }
      }
    }
  } finally {
    hook.deregister()
  }
}
