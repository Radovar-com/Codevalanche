import assert from "node:assert/strict"
import test from "node:test"
import { buildCodevalancheChromiumBundle, openCodevalancheChromiumBundle } from "../_helpers/codevalancheChromiumComponentBundle.mts"

const entry = `
  import React from "react"
  import { createRoot } from "react-dom/client"
  import { flushSync } from "react-dom"
  import { BrowserRemoteSurfaceProvider } from "@/lib/browser-remote/BrowserRemoteSurfaceContext"
  import { setCodevalancheStudioAgentCopyScope } from "@/app/studio/_components/codevalancheStudioAgentCopyScope"
  import { useCodevalancheStudioChangedFileCount } from "@/app/studio/_components/useCodevalancheStudioChangedFileCount"
  import { dispatchCodevalancheStudioWorkspaceFilesChanged } from "@/app/studio/_components/codevalancheStudioWorkspaceFilesEvent"
  window.calls = []
  window.fetch = url => new Promise(resolve => {
    window.calls.push({url, finish: body => resolve(new Response(JSON.stringify(body)))})
  })
  const root = createRoot(document.getElementById("root"))
  function Count() {
    const count = useCodevalancheStudioChangedFileCount({workspaceId:"demo"})
    return <output>{count ?? "none"}</output>
  }
  window.select = id => flushSync(() => setCodevalancheStudioAgentCopyScope("demo", id))
  window.save = () => dispatchCodevalancheStudioWorkspaceFilesChanged("demo")
  window.remote = () => flushSync(() => root.render(<BrowserRemoteSurfaceProvider><Count/></BrowserRemoteSurfaceProvider>))
  flushSync(() => root.render(<Count/>))
  window.__ready = true
`

test("Changes count follows the active copy immediately and ignores late replies from other copies", async t => {
  const script = await buildCodevalancheChromiumBundle({ entry })
  const { page, errors } = await openCodevalancheChromiumBundle(t, script, { fakeClock: true })
  const count = () => page.locator("output").textContent()
  const finish = async (index: number, body: unknown) => {
    await page.evaluate(({ i, data }) => {
      const probe = window as unknown as { calls: { finish: (value: unknown) => void }[] }
      probe.calls[i]!.finish(data)
    }, { i: index, data: body })
    await page.clock.runFor(50)
  }
  const duplicate = { path: "same" }
  const full = { staged: [duplicate], unstaged: [duplicate], untracked: [{ path: "new" }] }
  await finish(0, { ok: true, changedFileCount: 2, changes: full })
  assert.equal(await count(), "2")
  await page.evaluate("window.save(); window.select('a/1')")
  assert.equal(await count(), "none", "a pending copy must not show the project count")
  await page.evaluate("window.select('b')")
  await page.clock.runFor(1400)
  assert.deepEqual(await page.evaluate("window.calls.map(c => c.url)"), [
    "/api/codevalanche/workspaces/demo/git?view=changes-count",
    "/api/codevalanche/workspaces/demo/git?view=changes-count&agentConversationId=a%2F1",
    "/api/codevalanche/workspaces/demo/git?view=changes-count&agentConversationId=b",
  ])
  await finish(2, { ok: true, changedFileCount: 0 })
  await finish(1, { ok: true, changedFileCount: 9 })
  assert.equal(await count(), "0")
  await page.evaluate("window.select(null)")
  assert.equal(await count(), "none")
  await finish(3, { ok: true, changedFileCount: 3 })
  assert.equal(await count(), "3")
  await page.evaluate("window.save(); window.save()")
  await page.clock.runFor(1400)
  assert.equal(await page.evaluate("window.calls.length"), 5)
  await finish(4, { ok: true, changedFileCount: -1 })
  assert.equal(await count(), "none")
  await page.evaluate("window.remote()")
  assert.equal(await page.evaluate("window.calls[5].url"), "/api/codevalanche/workspaces/demo/git?view=changes")
  await finish(5, { ok: true, changes: full })
  assert.equal(await count(), "2")
  assert.deepEqual(errors, [])
})

test("coming back to the window reads the changed files and the project's branch again", async t => {
  const script = await buildCodevalancheChromiumBundle({ entry: `
    import React from "react"
    import { createRoot } from "react-dom/client"
    import { flushSync } from "react-dom"
    import { useCodevalancheStudioChangedFileCount } from "@/app/studio/_components/useCodevalancheStudioChangedFileCount"
    import { subscribeCodevalancheWorkspaceBranchRead } from "@/app/studio/_components/codevalancheStudioWorkspaceBranchEvent"
    window.counts = 0; window.branches = 0
    window.fetch = async () => { window.counts++; return Response.json({ ok: true, changedFileCount: window.counts }) }
    subscribeCodevalancheWorkspaceBranchRead("demo", () => { window.branches++ })
    function Count({ runs }) { return <output>{useCodevalancheStudioChangedFileCount({ workspaceId: "demo", refreshKey: runs })}</output> }
    const root = createRoot(document.getElementById("root"))
    window.runs = runs => flushSync(() => root.render(<Count runs={runs}/>))
    window.runs("a")
    window.__ready = true
  ` })
  const { page, errors } = await openCodevalancheChromiumBundle(t, script, { fakeClock: true })
  const seen = async () => { await page.clock.runFor(1400); return page.evaluate("[window.counts, window.branches]") }
  assert.deepEqual(await seen(), [1, 0])
  await page.evaluate("window.dispatchEvent(new Event('focus'))")
  assert.deepEqual(await seen(), [2, 1], "a branch switched in another program")
  await page.evaluate("window.runs('')")
  assert.deepEqual(await seen(), [3, 2], "a branch switched by the run that ended")
  assert.deepEqual(errors, [])
})
