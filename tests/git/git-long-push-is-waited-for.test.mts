import assert from "node:assert/strict"
import test from "node:test"
import { buildCodevalancheChromiumBundle, openCodevalancheChromiumBundle } from "../_helpers/codevalancheChromiumComponentBundle.mts"

test("a push that takes more than five minutes is waited for", async t => {
  const script = await buildCodevalancheChromiumBundle({
    entry: `
      import React from "react"
      import {createRoot} from "react-dom/client"
      import {useCodevalancheStudioActivityGit} from "@/app/studio/_components/useCodevalancheStudioActivityGit"
      const state={initialized:true,repositoryRoot:"/demo",headSha:"a".repeat(40),currentBranch:"main",detached:false,upstream:"origin/main",ahead:1,behind:0,staged:0,unstaged:0,untracked:0,conflicted:0,dirty:false,defaultBranch:"main",branches:[],remotes:["origin"]}
      window.fetch=(url,init)=>init?.method!=="POST"?Promise.resolve(Response.json({ok:true,state,settings:{}})):new Promise((resolve,reject)=>{
        init.signal?.addEventListener("abort",()=>reject(init.signal.reason))
        window.answer=()=>resolve(Response.json({ok:true,result:{ok:true,code:"complete",state,message:"Pushed."}}))
      })
      function Git(){
        const git=useCodevalancheStudioActivityGit({workspaceId:"demo",readPullRequest:false})
        window.push=()=>{void git.mutate({action:"push"})}
        return <output>{git.client.phase+": "+(git.client.errorMessage??git.client.successMessage??"")}</output>
      }
      createRoot(document.getElementById("root")).render(<Git/>)
      window.__ready=true
    `,
  })
  const { page, errors } = await openCodevalancheChromiumBundle(t, script, { fakeClock: true })
  page.setDefaultTimeout(5000)
  await page.waitForFunction(() => Reflect.has(window, "push"))
  await page.evaluate(() => { Reflect.get(window, "push")() })
  await page.waitForFunction(() => Reflect.has(window, "answer"))
  await page.clock.fastForward(11 * 60_000)
  assert.doesNotMatch(await page.locator("output").innerText(), /^failed/)
  await page.evaluate(() => { Reflect.get(window, "answer")() })
  await page.waitForFunction(() => document.querySelector("output")?.textContent?.startsWith("succeeded"))
  assert.deepEqual(errors, [])
})
