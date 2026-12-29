import test, { type TestContext } from "node:test"
import assert from "node:assert/strict"
import { buildCodevalancheChromiumBundle, openCodevalancheChromiumBundle } from "../_helpers/codevalancheChromiumComponentBundle.mts"

async function mount(t: TestContext, entry: string) {
  const script = await buildCodevalancheChromiumBundle({
    entry: `
      import React from "react"
      import { flushSync } from "react-dom"
      import { createRoot } from "react-dom/client"
      const root = createRoot(document.getElementById("root"))
      window.show = child => flushSync(() => root.render(child))
      window.closeView = () => flushSync(() => root.unmount())
      window.codevalancheDesktop = { windowControls: {} }
      window.calls = []
      window.problem = new Error("PRIVATE_SYNTHETIC_DETAIL")
      ${entry}
      window.__ready = true
    `,
    stubsByModule: {
      "lib/codevalanche/session/codevalancheSessionStore": "exports.getCodevalancheSessionSnapshot = () => ({ status: 'ready' })",
      "lib/ui/browserTimer": `
        exports.startVisibleCompletionScheduledBrowserPoll = (tick, delay) => {
          window.tick = tick
          window.delay = delay
          tick()
          return () => { window.tick = null }
        }`,
      "lib/ui/codevalancheAppearanceRuntime": `
        exports.subscribeCodevalancheAppearance = listener => {
          window.notify = listener
          return () => { window.notify = null }
        }`,
      "lib/desktop/codevalanchePageTheme": `
        exports.readCodevalanchePageThemes = () => ({ light: { ink: window.ink }, dark: { ink: "night" } })`,
      "app/studio/_components/codevalancheStudioPageRequests": `
        exports.postStudioPage = (command, options) => {
          const { promise, resolve, reject } = Promise.withResolvers()
          window.calls.push([command.expectedWorkspaceId, command.themes.light.ink])
          window.pending.push({ resolve, reject, signal: options.signal })
          return promise
        }`,
    },
  })
  const { page, errors } = await openCodevalancheChromiumBundle(t, script)
  const messages: string[] = []
  page.on("console", event => messages.push(event.text()))
  t.after(() => {
    assert.deepEqual(errors, [])
    assert.doesNotMatch(messages.join(" "), /PRIVATE_SYNTHETIC_DETAIL/u)
  })
  return page
}

test("theme sync drains the latest change after a lost reply and drops obsolete workspace work", async t => {
  const themeModule = "app/studio/_components/useCodevalanchePageCheckTheme.ts"
  const page = await mount(t, `
    import { useCodevalanchePageCheckTheme } from "@/${themeModule}"
    function Theme({ id }) { useCodevalanchePageCheckTheme(id); return null }
    window.pending = []
    window.change = ink => { window.ink = ink; window.notify() }
    window.project = id => window.show(<Theme id={id}/>)
  `)
  await page.evaluate('window.ink = "first"; window.project("a")')
  await page.evaluate('window.pending[0].resolve(Response.json({ ok: true }))')
  await page.evaluate('window.change(""); window.change("first")')
  assert.equal(await page.evaluate("window.calls.length"), 1)
  await page.evaluate('window.change("first"); window.change("second"); window.change("third"); window.change("first")')
  assert.deepEqual(await page.evaluate("window.calls"), [["a","first"], ["a","second"]])
  // The host may have applied the second palette before the acknowledgement was lost.
  await page.evaluate("window.pending[1].reject(window.problem)")
  assert.deepEqual(await page.evaluate("window.calls"), [["a","first"], ["a","second"], ["a","first"]])
  await page.evaluate('window.pending[2].reject(window.problem)')
  assert.equal(await page.evaluate("window.calls.length"), 3)
  await page.evaluate('window.change("fourth"); window.change("fifth"); window.change("sixth")')
  await page.evaluate("window.pending[3].reject(window.problem)")
  assert.deepEqual(await page.evaluate("window.calls.slice(3)"), [["a","fourth"], ["a","sixth"]])
  await page.evaluate('window.change("seventh"); window.project("b"); window.pending[4].reject(window.problem)')
  assert.equal(await page.evaluate("window.pending[4].signal.aborted"), true)
  assert.deepEqual(await page.evaluate("window.calls.slice(5)"), [["b","seventh"]])
  await page.evaluate('window.change("last"); window.closeView(); window.pending[5].reject(window.problem)')
  assert.equal(await page.evaluate("window.pending[5].signal.aborted && window.notify === null"), true)
  assert.equal(await page.evaluate("window.calls.length"), 6)
})

test("a broken heartbeat bridge recovers at the next tick without replaying private errors or old beats", async t => {
  const heartbeatModule = "app/studio/_components/CodevalancheStudioPageHeartbeat.tsx"
  const page = await mount(t, `
    import { CodevalancheStudioPageHeartbeat } from "@/${heartbeatModule}"
    window.bridge = window.codevalancheDesktop.windowControls
    window.connect = mode => {
      window.bridge.pageHeartbeat = note => {
        window.calls.push([mode, note])
        if (mode === "throw") throw window.problem
        if (mode === "reject") return Promise.reject(window.problem)
        if (mode === "slow") return new Promise(() => {})
      }
    }
    window.start = () => window.show(<CodevalancheStudioPageHeartbeat />)
  `)
  await page.evaluate('window.__codevalancheStudioDocument = 12; window.connect("throw"); window.start()')
  assert.equal(await page.evaluate("window.delay"), 5000)
  assert.equal(await page.evaluate("window.calls.length"), 1)
  await page.evaluate('window.connect("reject"); window.tick()')
  await page.evaluate("delete window.bridge.pageHeartbeat; window.tick()")
  assert.equal(await page.evaluate("window.calls.length"), 2)
  await page.evaluate('window.connect("slow"); window.tick()')
  await page.evaluate("window.tick()")
  await page.evaluate("window.closeView()")
  assert.equal(await page.evaluate("window.tick"), null)
  const calls = await page.evaluate("window.calls") as [string, { beat?: number; document?: number; stopped?: boolean }][]
  assert.deepEqual(calls.map(([mode]) => mode), ["throw","reject","slow","slow","slow"])
  assert.deepEqual(calls.slice(0,4).map(([, note]) => [note.beat, note.document]), [[1,12],[2,12],[3,12],[4,12]])
  assert.deepEqual(calls.at(-1)?.[1], { stopped: true })
  assert.doesNotMatch(JSON.stringify(calls), /PRIVATE_SYNTHETIC_DETAIL/u)
})
