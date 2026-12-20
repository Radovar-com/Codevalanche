/**
 * Probe T03 (1.1.85.2): the first Send after a reload fetched a script before its run could start.
 *
 * The Send's run start waits for `await import("./agentChatDesktopProtocolRunLifecycle")`. On a page
 * that was still booting, that chunk was requested AT the click (diag t03b-reload, +0.3 ms and +121 ms
 * after the Send's draft write) and went to the back of the WebView's six-connection queue, behind the
 * boot's reads, so `POST /agent/runs` had not left 270-500 ms after the click, when the app was killed.
 * The chunk is now asked for as soon as the box holds words, which on a paste or a typed message is
 * before Send; the Send's own import then finds it loaded. A failed warm-up is forgotten: the Send's
 * import still reports a chunk that cannot load (TR-15), and the next words try again.
 */
import assert from "node:assert/strict"
import { readFileSync } from "node:fs"
import path from "node:path"
import test from "node:test"

const root = path.resolve(import.meta.dirname, "../..")
const warmup = await import("../../app/studio/_components/containers/agentChatRunLifecycleWarmup.ts")

test("words in the box load the run lifecycle once, before Send", async () => {
  let loads = 0
  const warm = warmup.createAgentChatRunLifecycleWarmup(async () => { loads += 1 })
  warm("")
  warm("   \n")
  assert.equal(loads, 0, "an empty box loads nothing during the boot")
  warm("T")
  warm("T03-A: reply")
  assert.equal(loads, 1, "the first words ask for it, later keys reuse that load")
  await new Promise(resolve => setImmediate(resolve))
  warm("T03-A: reply with ACK")
  assert.equal(loads, 1, "a loaded lifecycle is not asked for again")
})

test("a warm-up that fails is forgotten, so the next words try again", async () => {
  let loads = 0
  const warm = warmup.createAgentChatRunLifecycleWarmup(async () => {
    loads += 1
    if (loads === 1) throw new Error("ChunkLoadError")
  })
  warm("first words")
  await new Promise(resolve => setImmediate(resolve))
  warm("first words, edited")
  assert.equal(loads, 2)
})

test("the Studio warms the same module the Send imports, from the composer's change handler", () => {
  const module = readFileSync(path.join(root, "app/studio/_components/containers/agentChatRunLifecycleWarmup.ts"), "utf8")
  assert.match(module, /createAgentChatRunLifecycleWarmup\(\(\) => import\("\.\/agentChatDesktopProtocolRunLifecycle"\)\)/u)
  const send = readFileSync(path.join(root, "app/studio/_components/containers/agentChatDesktopProtocolDraftActions.ts"), "utf8")
  assert.match(send, /await import\("\.\/agentChatDesktopProtocolRunLifecycle"\)/u, "the Send keeps its own guarded import (TR-15)")
  const container = readFileSync(path.join(root, "app/studio/_components/containers/AgentChatContainer.tsx"), "utf8")
  const change = container.slice(container.indexOf("onChangeAgentPrompt={(prompt: string) => {"))
  assert.ok(change.length > 0, "the composer change handler exists")
  const body = change.slice(0, change.indexOf("}}"))
  assert.match(body, /warmAgentChatDesktopProtocolRunLifecycle\(prompt\)/u, "every edit offers its words to the warm-up")
})
