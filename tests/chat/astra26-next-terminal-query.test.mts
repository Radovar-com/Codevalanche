import assert from "node:assert/strict"
import test from "node:test"
import {buildCodevalancheChromiumBundle, CODEVALANCHE_ENGLISH_STUDIO_TRANSLATOR_STUB, openCodevalancheChromiumBundle} from "../_helpers/codevalancheChromiumComponentBundle.mts"
import {settled} from "../_helpers/codevalancheSettledPage.mts"
import {onboardingBrowserCss} from "../components/onboardingBrowserFixture.mts"
import { shotsFolder } from "../_helpers/shotsFolder.mts"

test("Terminal Find remembers the last query per open session, never opens by itself or crosses projects", async t => {
  const script=await buildCodevalancheChromiumBundle({
    stubsByModule:{"lib/localization/codevalancheStudioLocalization":CODEVALANCHE_ENGLISH_STUDIO_TRANSLATOR_STUB},
    stubsBySpec:{
      "@xterm/addon-fit":"exports.FitAddon=class{fit(){}}",
      "@xterm/xterm/css/xterm.css":"",
      "@xterm/xterm":`exports.Terminal=class{
        constructor(){this.cols=80;this.rows=10;this.options={}}
        loadAddon(){} open(host){
          const out=document.createElement("pre")
          out.style.paddingTop="56px"
          this.textarea=document.createElement("textarea")
          this.textarea.setAttribute("aria-label","Terminal input")
          this.textarea.rows=1
          host.append(out,this.textarea)
          window.paint=rows=>{this.lines=rows;out.textContent=rows.join("\\n")}
        }
        get buffer(){const rows=this.lines;return {active:{length:rows.length,getLine:i=>rows[i]===undefined?undefined:
          {isWrapped:false,translateToString:()=>rows[i]}}}}
        attachCustomKeyEventHandler(handler){this.textarea.addEventListener("keydown",handler)}
        attachCustomWheelEventHandler(){} onData(){return {dispose(){}}}
        onSelectionChange(){return {dispose(){}}} hasSelection(){return false}
        select(col,row,len){window.match=[row,col,len]} clearSelection(){window.match=null}
        focus(){this.textarea.focus()} scrollToLine(){} refresh(){} dispose(){}
      }`,
      "@/lib/ui/codevalancheAppearanceRuntime.ts":"const a={state:{},variant:'light'};exports.useCodevalancheAppearance=()=>a",
      "@/lib/ui/codevalanche-terminal-appearance.ts":"exports.resolveCodevalancheTerminalAppearance=()=>({fontFamily:'monospace',fontSize:13,cursorStyle:'block',cursorInactiveStyle:'outline',cursorWidth:1,theme:{background:'#ffffff'}})",
      "@/lib/ui/codevalanche-terminal-font-settle.ts":"exports.waitForCodevalancheTerminalFontReady=async()=>{}",
      "./useCodevalancheDesktopTerminalPreferences":`exports.useCodevalancheDesktopTerminalPreferences=()=>({
        ready:false,shell:{shell:"powershell"},display:{cursorStyle:"bar",cursorBlink:true,copyOnSelect:false,scrollbackLines:10000},updateDisplay(){}
      })`,
      "./useCodevalancheStudioPtySessions":`
        const React=require('react'),noop=()=>{}
        const reject=()=>{throw Error("unexpected terminal operation")}
        const rows={alpha:["Error one","Error two"],beta:["Pass one","Pass two"]}
        const reattachSession=id=>{window.paint(rows[id]);window.match=null}
        window.more=()=>rows.alpha.push("Error three")
        const ids=["alpha","beta"]
        exports.areCodevalancheStudioPtyWorkspaceRootsEqual=()=>false
        exports.useCodevalancheStudioPtySessions=({workspaceRoot,conversation})=>{
          const [active,activate]=React.useState("alpha")
          const [open,setOpen]=React.useState(ids)
          const sessions=open.map(id=>({sessionId:id,title:id,cwd:workspaceRoot,status:"running",exitCode:null,owner:{}}))
          // Reissue an ID deliberately to test forgetting, even though the host normally never reuses IDs.
          window.reissue=()=>setOpen(ids)
          return {sessions,activeSession:sessions.find(s=>s.sessionId===active),activeSessionId:active,acceptsInput:true,
            conversationKey:JSON.stringify([conversation.workspaceId,conversation.conversationId]),initialAdoption:{status:"pending"},
            registerWriter:noop,beginSessionAttachment:noop,sendInput:reject,sendResize:noop,reattachSession,interrupt:reject,
            openSession:reject,activateTab:activate,closeTab:id=>{setOpen(open.filter(x=>x!==id));activate("alpha")}}
        }`,
    },
    entry:`
      import React from "react"
      import {createRoot} from "react-dom/client"
      import {TooltipProvider} from "@/components/ui/tooltip"
      import {CodevalancheStudioPtyTerminalSurface} from "@/app/studio/_components/CodevalancheStudioPtyTerminalSurface"
      window.fetch=()=>{throw Error("unexpected request")}
      function Host(){
        const [project,set]=React.useState("Atlas")
        return <TooltipProvider><div className="flex h-screen flex-col">
          <button onClick={()=>set("Beacon")}>{project}</button>
          <CodevalancheStudioPtyTerminalSurface autoOpen={false} workspaceRoot={"E:/"+project}
            conversation={{workspaceId:project,conversationId:"one"}}/>
        </div></TooltipProvider>
      }
      createRoot(document.getElementById("root")).render(<Host/>)
      window.__ready=true
    `,
  })
  const {page,errors}=await openCodevalancheChromiumBundle(t,script,{
    initialCss:await onboardingBrowserCss(),language:"en",theme:"light",viewport:{width:600,height:260},
  })
  const shell=page.getByRole("textbox",{name:"Terminal input"})
  const field=page.getByTestId("codevalanche-studio-pty-find-input")
  const count=page.getByTestId("codevalanche-studio-pty-find-count")
  const tab=(id:string)=>page.locator('[data-session-id="'+id+'"]')
  const observed:unknown[]=[]
  const shot=async(n:number)=>{
    await settled(page)
    if(shotsFolder)await page.screenshot({path:shotsFolder+"/next-terminal-query-"+n+".png",animations:"disabled"})
  }
  async function find(){
    await settled(page)
    observed.push(await field.count())
    await shell.focus()
    await page.keyboard.press("Control+f")
    await field.waitFor()
    await settled(page)
    observed.push([await field.inputValue(),await count.innerText(),await field.evaluate(el=>document.activeElement===el)])
  }
  await find()
  await field.fill("error")
  await shot(1)
  observed.push(await count.innerText())
  await tab("beta").click()
  await find()
  await field.fill("pass")
  await shot(2)
  await page.evaluate(()=>Reflect.get(window,"more")())
  await tab("alpha").click()
  await shot(3)
  observed.push(await tab("alpha").evaluate(el=>el===document.activeElement))
  await find()
  await shot(4)
  await page.keyboard.press("Enter")
  await shot(5)
  observed.push([await count.innerText(),await page.evaluate(()=>Reflect.get(window,"match"))])
  await page.keyboard.press("Escape")
  await settled(page)
  observed.push(await shell.evaluate(el=>el===document.activeElement))
  await tab("beta").click()
  await find()
  await shot(6)
  await page.getByRole("button",{name:"Close beta",exact:true}).click()
  await tab("beta").waitFor({state:"detached"})
  await page.evaluate(()=>Reflect.get(window,"reissue")())
  await tab("beta").click()
  await find()
  await shot(7)
  await tab("alpha").click()
  await find()
  await field.fill("")
  await page.keyboard.press("Escape")
  await find()
  await field.fill("only-atlas")
  await page.getByRole("button",{name:"Atlas",exact:true}).click()
  await page.getByRole("button",{name:"Beacon",exact:true}).waitFor()
  await find()
  await shot(8)
  t.diagnostic(JSON.stringify(observed))
  assert.deepEqual(errors,[])
  const empty=["","",true]
  assert.deepEqual(observed,[
    0,empty,"2 of 2",0,empty,true,0,["error","3 of 3",true],["2 of 3",[1,0,5]],true,
    0,["pass","2 of 2",true],0,empty,0,["error","3 of 3",true],0,empty,0,empty,
  ])
})
