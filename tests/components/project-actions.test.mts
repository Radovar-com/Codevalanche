import test from "node:test"
import assert from "node:assert/strict"
import { buildCodevalancheChromiumBundle, openCodevalancheChromiumBundle, CODEVALANCHE_ENGLISH_STUDIO_TRANSLATOR_STUB, CODEVALANCHE_ICON_STUB } from "../_helpers/codevalancheChromiumComponentBundle.mts"

test("quick project actions keep the typed draft, refuse a locked editor and never submit", async t => {
  const script = await buildCodevalancheChromiumBundle({
    stubsByModule: {
      "lib/localization/codevalancheStudioLocalization": CODEVALANCHE_ENGLISH_STUDIO_TRANSLATOR_STUB,
      "components/ui/icons": CODEVALANCHE_ICON_STUB,
    },
    entry: `
      import React from "react"
      import {createRoot} from "react-dom/client"
      import {ProjectActions} from "@/app/studio/_components/ProjectActions"
      const editor={current:document.createElement('textarea')}
      editor.current.id='draft'
      editor.current.value='Ciornă'
      editor.current.readOnly=true
      document.body.appendChild(editor.current)
      const root=createRoot(document.getElementById("root"))
      root.render(<ProjectActions name="Alpha" scope="a" editor={editor} focus={()=>{}}
        change={value=>{editor.current.value=value}} onClose={()=>root.render(null)} />)
      window.__ready=true
    `,
  })
  const { page, errors } = await openCodevalancheChromiumBundle(t, script)
  page.setDefaultTimeout(4000)
  for (const action of ["start","test","release"]) {
    if (action !== "start") await page.reload()
    const insert = page.getByTestId("project-action-"+action)
    await insert.click()
    await page.locator('[role="alert"]').waitFor()
    const draft = page.locator("#draft")
    assert.equal(await draft.inputValue(), "Ciornă")
    const request = await insert.textContent()
    await draft.evaluate(el => { (el as HTMLTextAreaElement).readOnly = false })
    await insert.click()
    await insert.waitFor({state:"detached"})
    assert.equal(await draft.inputValue(), "Ciornă\n\n"+request)
  }
  assert.deepEqual(errors, [])
})

test("explicit send uses the active form once, preserving any typing that races it",async t=>{
  const script=await buildCodevalancheChromiumBundle({
    stubsByModule:{
      "lib/localization/codevalancheStudioLocalization":CODEVALANCHE_ENGLISH_STUDIO_TRANSLATOR_STUB,
      "components/ui/icons":CODEVALANCHE_ICON_STUB,
    },
    entry:`
      import React from "react"
      import {createRoot} from "react-dom/client"
      import {ProjectActions} from "@/app/studio/_components/ProjectActions"
      const editor={current:document.createElement("textarea")}
      const form={current:document.createElement("form")}
      form.current.append(editor.current)
      document.body.append(form.current)
      window.requests=[]
      form.current.onsubmit=e=>{e.preventDefault();window.requests.push(editor.current.value)}
      createRoot(document.getElementById("root")).render(<ProjectActions name="Alpha" scope="a" editor={editor}
        form={form} change={()=>{}} onClose={()=>{}} focus={()=>{}}/>)
      window.__ready=true
    `
  })
  const {page,errors}=await openCodevalancheChromiumBundle(t,script)
  const send=page.getByTestId("send-action-test")
  await page.locator("textarea").evaluate(el=>{(el as HTMLTextAreaElement).value="mine"})
  await send.click()
  assert.deepEqual(await page.evaluate("window.requests"),[])
  await page.locator("textarea").evaluate(el=>{(el as HTMLTextAreaElement).value=""})
  await send.dblclick()
  assert.deepEqual(await page.evaluate("window.requests"),[await page.getByTestId("project-action-test").innerText()])
  assert.deepEqual(errors,[])
})

test("saved project command requires a review, refuses stale consent and never sends chat", async t => {
  const script = await buildCodevalancheChromiumBundle({
    stubsByModule: {
      "lib/localization/codevalancheStudioLocalization": CODEVALANCHE_ENGLISH_STUDIO_TRANSLATOR_STUB,
      "components/ui/icons": CODEVALANCHE_ICON_STUB,
    },
    entry: `
      import React from "react"
      import {createRoot} from "react-dom/client"
      import {ProjectActions} from "@/app/studio/_components/ProjectActions"
      const root=createRoot(document.getElementById("root"))
      window.calls=[];window.cmd="npm test";window.last=null
      window.fetch=async (path,init)=>{
        const url=new URL(path,location.href), id=url.pathname.split("/")[4]
        if (url.pathname!=="/api/codevalanche/workspaces/"+id+"/projects") throw Error(path)
        if(init.method==="POST"){
          const body=JSON.parse(init.body)
          window.calls.push([id,body])
          if(body.action==="stop_project_command") {
            const active=Response.json({ok:true,last:window.last})
            window.last.status="stopped"
            return active
          }
          else {
            if(body.expected.id==="test" && body.expected.command!==window.cmd) return Response.json({ok:false},{status:409})
            window.last={id:window.last?"b".repeat(32):"a".repeat(32),status:"running",target:body.expected,startedAtMs:100000}
          }
          return Response.json({ok:true,last:window.last})
        }
        if(url.searchParams.get("view")!=="project_commands") throw Error(path)
        const command={commit:null,revision:"c".repeat(32),timeoutSec:60,workspace:id,root:"/work/"+id,cwd:"/work/"+id+"/web",branch:"feature",command:window.cmd,id:"test",approvedBy:"owner"}
        const start={...command,id:"start",cwd:"/work/"+id+"/api",branch:"main",command:"npm run dev",approvedBy:"mode"}
        return Response.json({ok:true,view:{commands:window.last?.status==="running"?[]:[start,command],last:window.last}})
      }
      window.show=id=>root.render(<ProjectActions name="Alpha" scope={id} workspaceId={id} editor={{current:null}}
        change={()=>{throw Error("chat")}} focus={()=>{}} onClose={()=>root.render(null)}/>)
      window.show("one")
      window.__ready=true
    `,
  })
  const { page, errors } = await openCodevalancheChromiumBundle(t, script)
  page.setDefaultTimeout(4500)
  const choices = page.getByTestId("project-command-review")
  const review = choices.nth(1)
  const run = page.getByTestId("project-command-run")
  await choices.first().click()
  await page.getByText("npm run dev").waitFor()
  await page.getByText("/work/one/api").waitFor()
  await page.getByText("Automatic approval",{exact:false}).first().waitFor()
  assert.deepEqual(await page.evaluate("window.calls"), [])
  await page.getByTestId("project-command-cancel").click()
  await review.click()
  for (const text of ["npm test", "/work/one/web", "feature", "Coordinator"]) await page.getByText(text,{exact:false}).first().waitFor()
  await page.getByTestId("project-command-cancel").click()
  assert.equal(await run.count(), 0)
  await review.click()
  await page.evaluate('window.show("two")')
  await page.getByText("/work/two/web",{exact:false}).waitFor()
  assert.equal(await run.count(), 0)
  assert.deepEqual(await page.evaluate("window.calls"), [])
  await review.click()
  await page.evaluate('window.cmd="npm run test:unit"')
  await run.click()
  await page.locator('[role="alert"]').waitFor()
  assert.equal(await run.count(), 0)
  await page.getByTestId("project-command-reload").click()
  await review.click()
  await page.getByText("npm run test:unit").waitFor()
  await run.click()
  await page.getByTestId("project-command-stop").click()
  await page.getByText("Stopped",{exact:true}).waitFor()
  await choices.first().click()
  await run.click()
  await page.getByTestId("project-command-stop").waitFor()
  assert.equal(await choices.count(), 0)
  await page.evaluate('window.last.status="done";window.last.exitCode=0')
  await page.getByText("Done",{exact:true}).waitFor()
  await page.getByText("Exit code 0",{exact:true}).waitFor()
  await review.waitFor()
  assert.deepEqual(await page.evaluate("window.calls.map(([id,b])=>[id,b.action,b.confirmed,b.expected?.command??b.runId])"),
    [["two","run_project_command",true,"npm test"],["two","run_project_command",true,"npm run test:unit"],
      ["two","stop_project_command",true,"a".repeat(32)],["two","run_project_command",true,"npm run dev"]])
  assert.equal(await page.evaluate("window.calls[3][1].expected.cwd"), "/work/two/api")
  assert.deepEqual(errors, [])
})

test("manual results need a real exit code and survive closing the dialog", async t => {
  const script = await buildCodevalancheChromiumBundle({
    stubsByModule: {
      "lib/localization/codevalancheStudioLocalization": CODEVALANCHE_ENGLISH_STUDIO_TRANSLATOR_STUB,
      "components/ui/icons": CODEVALANCHE_ICON_STUB,
    },
    entry: `
      import React from "react"
      import {createRoot} from "react-dom/client"
      import {ProjectActions} from "@/app/studio/_components/ProjectActions"
      const root=createRoot(document.getElementById("root"))
      const editor={current:null}
      const target={commit:null,revision:"c".repeat(32),timeoutSec:60,workspace:"one",root:"/one",cwd:"/one/api",command:"npm test",id:"test",branch:"main",approvedBy:"owner"}
      const run=n=>String(n).repeat(32)
      window.last={id:"0".repeat(32),status:"done",target,startedAtMs:100000}
      window.fetch=async (path,init)=>{
        if(init.method==="POST") {
          window.sent=(window.sent||0)+1
          return new Promise(resolve=>{window.finish=ok=>resolve(ok
            ? Response.json({ok:true,last:{id:run(window.sent),status:"running",target,startedAtMs:100000}})
            : Response.json({ok:false},{status:409}))})
        }
        return Response.json({ok:true,view:{commands:[target],last:window.last}})
      }
      window.show=()=>root.render(<ProjectActions name="Alpha" scope="one" workspaceId="one" editor={editor}
        change={()=>{throw Error("chat")}} focus={()=>{}} onClose={()=>root.render(null)}/>)
      window.show()
      window.__ready=true
    `,
  })
  const { page, errors } = await openCodevalancheChromiumBundle(t, script)
  page.setDefaultTimeout(5000)
  const close = async () => {
    await page.keyboard.press("Escape")
    await page.getByTestId("project-actions").waitFor({state:"detached"})
  }
  const reopen = async (change: string) => {
    await close()
    await page.evaluate(change + ";window.show()")
    await page.getByTestId("project-command-review").waitFor()
  }
  const submit = async () => {
    await page.getByTestId("project-command-review").click()
    await page.getByTestId("project-command-run").click()
    await close()
  }
  const done = page.getByText("Done",{exact:true})
  const alert = page.getByRole("alert")
  await page.getByTestId("project-command-review").waitFor()
  assert.equal(await done.count(), 0, "missing exit code cannot confirm success")
  await page.getByText("Inconclusive",{exact:true}).waitFor()
  await reopen("window.last.exitCode='0'")
  await page.getByText("Inconclusive",{exact:true}).waitFor()
  await reopen("window.last.exitCode=7")
  await page.getByText("Failed",{exact:true}).waitFor()
  await page.getByText("Exit code 7",{exact:true}).waitFor()
  await reopen("Object.assign(window.last,{status:'stopped',exitCode:null,stoppedBeforeStart:true})")
  await page.getByText("Did not start",{exact:true}).waitFor()
  await reopen("Object.assign(window.last,{status:'failed',timedOut:true,stoppedBeforeStart:false})")
  await page.getByText("Timed out",{exact:true}).waitFor()
  await reopen("Object.assign(window.last,{status:'done',exitCode:0,timedOut:false})")
  await done.waitFor()
  await submit()
  await page.evaluate("window.finish(false);window.show()")
  await alert.waitFor()
  assert.equal(await done.count(), 0)
  await page.getByTestId("project-command-reload").click()
  await submit()
  await page.evaluate("window.show()")
  await page.getByTestId("project-actions").waitFor()
  await page.evaluate("window.finish(true)")
  await alert.waitFor()
  assert.equal(await done.count(), 0, "a different run cannot confirm the accepted request")
  await page.evaluate("Object.assign(window.last,{id:'2'.repeat(32),status:'failed',exitCode:11})")
  await page.getByTestId("project-command-reload").click()
  await page.getByText("Exit code 11",{exact:true}).waitFor()
  await submit()
  await page.evaluate("window.finish(true);Object.assign(window.last,{id:'3'.repeat(32),status:'failed',exitCode:19});window.show()")
  await page.getByText("Failed",{exact:true}).waitFor()
  await page.getByText("Exit code 19",{exact:true}).waitFor()
  assert.equal(await page.evaluate("window.sent"), 3)
  assert.deepEqual(errors, [])
})
