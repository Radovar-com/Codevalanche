import assert from "node:assert/strict"
import test from "node:test"
import { buildCodevalancheChromiumBundle, openCodevalancheChromiumBundle, CODEVALANCHE_ENGLISH_STUDIO_TRANSLATOR_STUB, CODEVALANCHE_ICON_STUB } from "../_helpers/codevalancheChromiumComponentBundle.mts"

// F08: a changed instruction reaches the agents at work the owner picked; each delivery says its own result.

test("the memory screen sends the current version to the agents picked, after a save", async t => {
  const { page, errors } = await openCodevalancheChromiumBundle(t, await buildCodevalancheChromiumBundle({
    stubsBySpec: { "lucide-react": CODEVALANCHE_ICON_STUB }, stubsByModule: { "lib/localization/codevalancheStudioLocalization": CODEVALANCHE_ENGLISH_STUDIO_TRANSLATOR_STUB },
    entry: `
      import React from 'react';import {createRoot} from 'react-dom/client';
      import {CodevalancheStudioProjectsMemory as Memory} from '@/app/studio/_components/CodevalancheStudioProjectsMemory';
      window.__posts=[];window.__earlier=[];window.__fail=false;let text='Write simply',revision=1;const nobody=()=>{};
      const agent=(agentId,title,working)=>({agentId,conversationId:'chat-'+agentId,title,working});
      window.fetch=async(url,init)=>{url=String(url);
        if(init?.method==='POST'){const body=JSON.parse(init.body);window.__posts.push(body);
          if(body.action==='instructions'){text=body.text;revision++;window.__earlier=[agent('a','Fix login',true),agent('b','Import data',true),{...agent('c','Check Linux',true),known:false},agent('d','Write docs',false)];return Response.json({ok:true})}
          if(window.__fail)return Response.json({ok:false},{status:503});
          const outcome={a:'received',b:'unconfirmed'};window.__earlier=window.__earlier.filter(one=>one.agentId!=='a');
          return Response.json({ok:true,sent:body.agents.map(agentId=>({agentId,outcome:outcome[agentId]??'refused'}))})}
        if(url.includes('view=memory'))return Response.json({ok:true,view:{instructions:{text,revision,maxChars:12000},index:null,topics:[],limits:{fileBytes:262144,entries:200}}});
        return Response.json({ok:true,view:{text:'x',bytes:1,parts:[],earlier:window.__earlier}})};
      createRoot(document.getElementById('root')).render(<Memory workspaceId="w1" conversationId="c1" enabled onAuthorizationFailure={nobody}/>);window.__ready=true;`,
  }), { viewport: { width: 420, height: 900 } })
  page.setDefaultTimeout(8_000)
  const list = page.getByTestId("send-memory"), send = page.getByTestId("send-memory-send")
  const posted = () => page.evaluate(() => (window as any).__posts.filter((body: any) => body.action === "send_memory").map((body: any) => body.agents))
  await page.getByTestId("start-memory").waitFor()
  assert.equal(await list.count(), 0, "nothing to show while everyone is up to date")

  await page.getByRole("textbox", { name: "Instructions" }).fill("Write in French")
  await page.getByRole("button", { name: "Save", exact: true }).click()
  await list.waitFor()
  assert.equal(await list.getByRole("checkbox").count(), 3, "an agent that does not work cannot be picked")
  assert.match(await list.innerText(), /Write docs\s*not working right now/)
  assert.match(await list.innerText(), /Check Linux\s*its version is not known/)
  assert.deepEqual(await posted(), [], "saving alone sends nothing")

  await list.getByRole("checkbox", { name: "Check Linux" }).press("Space")
  await page.evaluate(() => { (window as any).__fail = true })
  await send.click()
  await list.getByRole("alert").waitFor()
  await page.evaluate(() => { (window as any).__fail = false })
  await send.click()
  await list.getByText("has the current version").waitFor()
  assert.deepEqual(await posted(), [["a", "b"], ["a", "b"]])
  await page.waitForFunction(() => document.querySelectorAll("[data-testid=send-memory] input[type=checkbox], [data-testid=send-memory] [role=checkbox]").length === 1)
  assert.match(await list.innerText(), /Import data\s*not confirmed yet/, "never offered a second time")
  assert.equal(await send.count(), 0, "nobody is picked")

  await list.getByRole("checkbox", { name: "Check Linux" }).press("Space")
  await send.click()
  await list.getByText("could not take it now").waitFor()
  assert.equal(await list.getByRole("checkbox", { name: "Check Linux" }).count(), 1, "refused for sure: it may be sent again")
  assert.equal(await list.evaluate(node => node.scrollWidth <= node.clientWidth), true)
  assert.deepEqual(errors, [])
})

test("when who has an earlier version could not be read, the screen says so instead of showing everyone up to date", async t => {
  const { page, errors } = await openCodevalancheChromiumBundle(t, await buildCodevalancheChromiumBundle({
    stubsBySpec: { "lucide-react": CODEVALANCHE_ICON_STUB }, stubsByModule: { "lib/localization/codevalancheStudioLocalization": CODEVALANCHE_ENGLISH_STUDIO_TRANSLATOR_STUB },
    entry: `
      import React from 'react';import {createRoot} from 'react-dom/client';
      import {CodevalancheStudioSendMemory as SendMemory} from '@/app/studio/_components/CodevalancheStudioSendMemory';
      window.__down=true;
      window.fetch=async()=>window.__down?Response.json({ok:false,error:'native_request_timeout'},{status:503}):Response.json({ok:true,view:{text:'x',bytes:1,parts:[],
        earlier:[{agentId:'a',conversationId:'chat-a',title:'Fix login',working:true}]}});
      createRoot(document.getElementById('root')).render(<SendMemory workspaceId="w1" saved="1"/>);window.__ready=true;`,
  }))
  const list = page.getByTestId("send-memory")
  await list.getByRole("alert").waitFor({ timeout: 4_000 })
  await page.evaluate(() => { (window as any).__down = false })
  await list.getByRole("button", { name: "Try again" }).click()
  await list.getByRole("checkbox", { name: "Fix login" }).waitFor()
  assert.equal(await list.getByRole("alert").count(), 0)
  assert.deepEqual(errors.filter(error => !error.includes("503")), [])
})
