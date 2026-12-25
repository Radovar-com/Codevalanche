// N30: while the team works, a newer revision arrives during every read of the overview. Each good answer must still
// reach the screen (the read after it brings the newer one). Control: without a newer revision the answer is shown.
import assert from "node:assert/strict"
import test from "node:test"
import { createStudioProjectsViewRead } from "../../app/studio/_components/codevalancheStudioProjectsViewRead.ts"
import { createStudioEngineProjectDisplay } from "../../app/studio/_components/codevalancheStudioEngineState.ts"

const turn = () => new Promise(done => setImmediate(done))
const until = async (ready: () => boolean) => { for (const end = Date.now() + 5_000; Date.now() < end && !ready();) await turn(); assert.ok(ready(), "the read was asked") }

async function shownWhile(t: test.TestContext, busy: boolean) {
  const answers: ((response: Response) => void)[] = [], original = globalThis.fetch
  globalThis.fetch = (() => new Promise<Response>(done => answers.push(done))) as typeof fetch
  t.after(() => { globalThis.fetch = original })
  const display = createStudioEngineProjectDisplay()
  const view = createStudioProjectsViewRead({ scopeKey: "s", workspaceId: "w", conversationId: "lead", readUrl: "/a", streamUrl: "/b" }, display, "overview", () => true)
  const at = (registryRevision: number) => view.follow({ phase: "ready", view: { registryRevision, materializationRevision: 0, blocks: [] } })
  at(1)
  const release = view.subscribe(() => {})
  t.after(() => { release(); view.stop() })
  for (let round = 0; round < 3; round++) {
    await until(() => answers.length > round)
    if (busy) at(round + 2)
    answers[round]!(Response.json({ ok: true, view: { coordinatorConversationId: "lead", threads: [], tasks: [], readNo: round + 1 } }))
    for (let turns = 0; turns < 20; turns++) await turn()
    if (!busy) break
  }
  return (display.overview?.overview as { readNo?: number } | null | undefined)?.readNo ?? null
}

test("probe_n30: control: a quiet project shows what was read", async t => { assert.equal(await shownWhile(t, false), 1) })
test("probe_n30: three good reads during steady work leave the last one on the screen", async t => { assert.equal(await shownWhile(t, true), 3) })
