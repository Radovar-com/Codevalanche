import assert from "node:assert/strict"
import test from "node:test"
import { buildCodevalancheChromiumBundle, openCodevalancheChromiumBundle } from "../_helpers/codevalancheChromiumComponentBundle.mts"
import { astra56SidebarInput } from "../_helpers/astra56SidebarFixture.mts"
import { settled } from "../_helpers/codevalancheSettledPage.mts"

test("the conversation an automation opens reaches the list without a click, and is read again when its run ends", async t => {
  const input = astra56SidebarInput({ count: 40 })
  const stubs: Record<string, string> = input.stubsByModule
  stubs["app/studio/_components/useCodevalancheRunningWork"] = `
    const readers=new Set();window.answer=items=>{for(const read of [...readers])read(items)}
    module.exports=new Proxy({__esModule:true,runningWorkStreamEnabled:true,
      subscribeCodevalancheRunningWorkAnswers:read=>{readers.add(read);return()=>readers.delete(read)}},
      {get:(o,k)=>k in o?o[k]:()=>({items:[]})})`
  const script = await buildCodevalancheChromiumBundle({ ...input,
    entry: "localStorage.setItem('codevalanche-studio:new-bar:v1','0');\n" + input.entry
      + "\nconst real=window.fetch;window.reads=[];window.fetch=(url,init)=>{const m=String(url).match(/workspaces\\/([^/]+)\\/conversations(\\?|$)/);if(m)window.reads.push(m[1]);return real(url,init)};" })
  const { page, errors } = await openCodevalancheChromiumBundle(t, script, { origin: "https://automation-row.test" })
  const row = { runId: "run_automation_1", workspaceId: "folder-0", conversationId: "chat-auto", liveness: "live" }
  const answer = (...items: unknown[]) => page.evaluate(rows => Reflect.get(window, "answer")(rows), items)
  const reads = () => page.evaluate(() => Reflect.get(window, "reads").splice(0))

  await page.getByText("Conversation 0", { exact: false }).first().waitFor()
  await settled(page)
  await answer()
  await reads()
  await page.evaluate(() => {
    const list = Reflect.get(window, "__fixture").entries["folder-0"]
    list.unshift({ ...list[0], id: "chat-auto", title: "Automation: Nightly check", updatedAt: "2026-06-01T00:00:00Z" })
  })
  await answer({ ...row, runId: "run_chat" })
  assert.deepEqual(await reads(), [], "a chat's own run already refreshes its list")
  await answer({ ...row, runId: "run_chat" }, row)
  await page.getByText("Automation: Nightly check").first().waitFor({ timeout: 4000 })
  await answer(row)
  assert.deepEqual(await reads(), ["folder-0"], "one read when the run appears")
  await answer()
  await page.waitForFunction(() => Reflect.get(window, "reads").length === 1, undefined, { timeout: 4000 })
  assert.deepEqual(errors, [])
})
