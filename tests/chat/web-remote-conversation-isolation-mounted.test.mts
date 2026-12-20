import assert from "node:assert/strict"
import test from "node:test"
import {
  buildCodevalancheChromiumBundle, openCodevalancheChromiumBundle,
  CODEVALANCHE_ICON_STUB, CODEVALANCHE_ENGLISH_STUDIO_TRANSLATOR_STUB,
} from "../_helpers/codevalancheChromiumComponentBundle.mts"

test("P17: Browser Remote retains typing across sidebar, header and message failures and restores a failed editor", async t => {
  const ui="app/studio/_components/"
  const script=await buildCodevalancheChromiumBundle({
    entry:`
      import React from "react"
      import {createRoot} from "react-dom/client"
      import {WebRemoteConversationView} from "@/web-remote/ui/WebRemoteConversationView"
      import {createWebRemoteTranslator} from "@/web-remote/localization"
      import {PanelErrorBoundary} from "@/components/ui/panel-error-boundary"
      const translate=createWebRemoteTranslator("ro")
      window.labels=0
      window.back=translate("webRemote.back")
      const t=(key, ...args)=>{
        if(key==="webRemote.partFailed" || key==="webRemote.tryAgain") window.labels++
        return translate(key,...args)
      }
      const options={
        workspaces:[{id:"w",name:"Test"}],
        conversations:["one","two"].map(id=>({id,workspaceId:"w",title:id,modelId:"codex:m",permissionMode:":read-only",
          messages:[{id:"m",role:"assistant",body:id}]}))
      }
      window.calls=0
      window.check=(part)=>{
        if(window.fault===part) throw Error("synthetic "+part)
      }
      function App(){
        const [draft,changeDraft]=React.useState("")
        const [selectedId,select]=React.useState("one")
        const [fault,fail]=React.useState("")
        window.fault=fault
        window.change=(name,id)=>{fail(name);if(id)select(id)}
        return <PanelErrorBoundary name="main" message="outer" retryLabel="retry">
          <WebRemoteConversationView {...{options,draft,changeDraft,selectedId,select,t,locale:"ro",send:()=>window.calls++}}/>
        </PanelErrorBoundary>
      }
      createRoot(document.getElementById("root")).render(<App/>)
      window.__ready=true
    `,
    stubsByModule:{
      "components/ui/icons":CODEVALANCHE_ICON_STUB,
      "lib/localization/codevalancheStudioLocalization":CODEVALANCHE_ENGLISH_STUDIO_TRANSLATOR_STUB,
      [ui+"CodevalancheStudioConversationRowView"]:`
        const React=require('react')
        exports.CodevalancheStudioConversationRowView=({presentation:p})=>{
          window.check('list')
          return React.createElement('button',{onClick:p.onClick},p.conversation.title)
        }`,
      [ui+"CodevalancheStudioConversationHeaderView"]:`
        const React=require('react')
        exports.CodevalancheStudioConversationHeaderView=p=>{
          if(p.titleActions)window.check('mobile-header')
          window.check('header')
          return React.createElement("header",null,p.title,p.titleActions)
        }`,
      [ui+"CodevalancheStudioChatMessageView"]:`
        exports.CodevalancheStudioTranscriptSurface=p=>p.children
        exports.CodevalancheStudioChatMessageView=p=>{window.check('messages');return p.literalText}`,
      [ui+"CodevalancheStudioComposerEditorRowView"]:`
        const React=require('react')
        exports.CodevalancheStudioComposerEditorRow=({input:p})=>{
          window.check("editor")
          return React.createElement("textarea",{ref:p.chatInputRef,value:p.agentPrompt,onChange:e=>p.onChangeAgentPrompt(e.target.value)})
        }`,
    },
  })
  const {page,errors}=await openCodevalancheChromiumBundle(t,script)
  page.setDefaultTimeout(5000)
  const editor=page.locator("textarea")
  const notice=page.locator("[data-panel-error]")
  let value="unsent"
  await editor.fill(value)
  await t.test("typing does not resolve recovery labels for healthy parts",async ()=>{
    await page.evaluate(()=>{(window as any).labels=0})
    await editor.press("End")
    await page.keyboard.type("0123456789")
    value+="0123456789"
    assert.equal(await editor.inputValue(),value)
    assert.equal(await page.evaluate(()=>(window as any).labels),0)
  })
  for(const name of ["list","header","messages","editor"]){
    await editor.focus()
    await editor.press("End")
    if(name==="editor") await page.keyboard.press("ArrowLeft")
    await editor.evaluate(el=>{(window as any).original=el})
    await page.evaluate(part=>(window as any).change(part),name)
    await notice.first().waitFor()
    assert.equal(await notice.getAttribute("data-panel-error"),name)
    assert.equal(await notice.getByRole("alert").count(),1)
    if(name!=="editor"){
      assert.equal(await editor.evaluate(el=>el===document.activeElement && el===(window as any).original),true)
      await page.keyboard.type(" more")
      value+=" more"
    }
    if(name==="messages"){
      await page.evaluate(()=>(window as any).change("","two"))
    } else {
      await page.evaluate(()=>(window as any).change(""))
      await notice.getByRole("button").click()
    }
    await notice.waitFor({state:"detached"})
    assert.equal(await editor.inputValue(),value)
    if(name==="editor") {
      assert.equal(await editor.evaluate(el=>el===document.activeElement),true)
      await page.keyboard.type("X")
      value=value.slice(0,-1)+"X"+value.slice(-1)
      assert.equal(await editor.inputValue(),value)
    }
    assert.equal(await page.evaluate(()=>(window as any).calls),0)
  }
  await t.test("a failed editor cannot take focus into another conversation",async ()=>{
    await editor.focus()
    await page.evaluate(()=>(window as any).change("editor"))
    await notice.waitFor()
    const neighbour=page.getByRole("button",{name:"one",exact:true})
    await neighbour.focus()
    await page.evaluate(()=>(window as any).change("","one"))
    await editor.waitFor()
    assert.equal(await neighbour.evaluate(el=>document.activeElement===el),true)
    assert.equal(await notice.count(),0)
    await page.evaluate(()=>(window as any).change("editor"))
    await notice.waitFor()
    await page.evaluate(()=>(window as any).change(""))
    await notice.getByRole("button").click()
    await editor.waitFor()
    assert.equal(await editor.evaluate(el=>document.activeElement===el),false)
  })
  await t.test("a failing mobile header leaves the existing Back action reachable",async ()=>{
    await page.setViewportSize({width:380,height:780})
    const back=page.getByRole("button",{name:await page.evaluate(()=>(window as any).back),exact:true})
    await back.waitFor()
    await page.evaluate(()=>(window as any).change("mobile-header"))
    await notice.waitFor()
    assert.equal(await editor.inputValue(),value)
    assert.equal(await back.count(),1)
    await back.click()
    await page.getByRole("button",{name:"one",exact:true}).waitFor()
    assert.equal(await notice.count(),0)
    assert.equal(await page.evaluate(()=>(window as any).calls),0)
  })
  assert.deepEqual(errors.filter(e=>!e.includes("synthetic ")),[])
})
