import test from "node:test"
import assert from "node:assert/strict"
import { buildCodevalancheChromiumBundle, openCodevalancheChromiumBundle } from "../_helpers/codevalancheChromiumComponentBundle.mts"

test("the History tab goes on after its first fifty commits", async t => {
  const script = await buildCodevalancheChromiumBundle({
    entry: `
      import React from "react"
      import {createRoot} from "react-dom/client"
      import {CodevalancheStudioGitHistory} from "@/app/studio/_components/CodevalancheStudioGitHistory"
      const row=n=>({sha:n.toString(16).padStart(40,"0"),createdAt:"2026-12-01T00:00:00Z",author:"t",subject:"commit "+n})
      const rows=(from,to)=>{const all=[];for(let n=from;n>to;n--)all.push(row(n));return all}
      window.fetch=async()=>Response.json({ok:true,settings:{}})
      window.fail=true
      const read=async route=>{
        const skip=new URL(route,"https://git.test").searchParams.get("skip")
        // One commit was made since the first page, so the second begins with one already shown.
        const answer=skip===null?{ok:true,history:rows(60,10),more:true}:window.fail?{ok:false}:{ok:true,history:rows(11,0),more:false}
        return new Response(JSON.stringify(answer),{status:answer.ok?200:500})
      }
      createRoot(document.getElementById("root")).render(<CodevalancheStudioGitHistory workspaceId="w" fetchImpl={read}/>)
      window.__ready=true
    `,
  })
  const { page, errors } = await openCodevalancheChromiumBundle(t, script, { origin: "https://git.test" })
  page.setDefaultTimeout(5000)
  const rows = page.getByTestId("git-history-row")
  const older = page.getByTestId("git-history-older")
  await older.click()
  await page.getByRole("alert").waitFor()
  assert.equal(await rows.count(), 50, "what was read stays on screen")
  await page.evaluate(() => { Reflect.set(window, "fail", false) })
  await older.click()
  await older.waitFor({ state: "detached" })
  assert.equal(await rows.count(), 60, "each commit once")
  assert.equal(await rows.last().getAttribute("data-sha"), "1".padStart(40, "0"))
  assert.deepEqual(errors, [])
})
