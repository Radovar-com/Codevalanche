import assert from "node:assert/strict"
import test from "node:test"
import {buildCodevalancheChromiumBundle, CODEVALANCHE_ENGLISH_STUDIO_TRANSLATOR_STUB, openCodevalancheChromiumBundle} from "../_helpers/codevalancheChromiumComponentBundle.mts"
import {settled} from "../_helpers/codevalancheSettledPage.mts"
import {onboardingBrowserCss} from "../components/onboardingBrowserFixture.mts"
import { shotsFolder } from "../_helpers/shotsFolder.mts"

test("Terminal reports the exact exit code, including zero, only for the session that ended", async t => {
  const script=await buildCodevalancheChromiumBundle({
    stubsByModule:{"lib/localization/codevalancheStudioLocalization":CODEVALANCHE_ENGLISH_STUDIO_TRANSLATOR_STUB},
    stubsBySpec:{
      "@xterm/addon-fit":"exports.FitAddon=class{fit(){}}",
      "@xterm/xterm/css/xterm.css":"",
      "@xterm/xterm":`exports.Terminal=class{
        constructor(){this.cols=80;this.rows=24;this.options={}}
        loadAddon(){} open(host){const line=document.createElement("pre");line.textContent="Atlas build";host.append(line)}
        attachCustomWheelEventHandler(){} attachCustomKeyEventHandler(){} onData(){return {dispose(){}}}
        onSelectionChange(){return {dispose(){}}} hasSelection(){return false} refresh(){} dispose(){}
      }`,
      "@/lib/ui/codevalancheAppearanceRuntime.ts":"const a={state:{},variant:'light'};exports.useCodevalancheAppearance=()=>a",
      "@/lib/ui/codevalanche-terminal-appearance.ts":"exports.resolveCodevalancheTerminalAppearance=()=>({fontFamily:'monospace',fontSize:13,cursorStyle:'block',cursorInactiveStyle:'outline',cursorWidth:1,theme:{background:'#ffffff'}})",
      "@/lib/ui/codevalanche-terminal-font-settle.ts":"exports.waitForCodevalancheTerminalFontReady=async()=>{}",
      "./useCodevalancheDesktopTerminalPreferences":`exports.useCodevalancheDesktopTerminalPreferences=()=>({
        ready:false,shell:{shell:"powershell"},display:{cursorStyle:"bar",cursorBlink:true,copyOnSelect:false,scrollbackLines:10000},updateDisplay(){}
      })`,
      "./useCodevalancheStudioPtySessions":`
        const React=require('react'),noop=()=>{}
        exports.areCodevalancheStudioPtyWorkspaceRootsEqual=()=>false
        exports.useCodevalancheStudioPtySessions=()=>{
          const [s,change]=React.useState({sessionId:"alpha",title:"PowerShell",cwd:"E:/Atlas",status:"running",exitCode:null,owner:{}})
          window.setSession=(sessionId,status,exitCode)=>change({...s,sessionId,status,exitCode})
          return {sessions:[s],activeSession:s,activeSessionId:s.sessionId,acceptsInput:s.status==="running",initialAdoption:{status:"pending"},
            registerWriter:noop,beginSessionAttachment:noop,sendInput:noop,sendResize:noop,reattachSession:noop,interrupt:noop,
            openSession(){throw Error("unexpected launch")},closeTab:noop,activateTab:noop}
        }`,
    },
    entry:`
      import React from "react"
      import {createRoot} from "react-dom/client"
      import {TooltipProvider} from "@/components/ui/tooltip"
      import {CodevalancheStudioPtyTerminalSurface} from "@/app/studio/_components/CodevalancheStudioPtyTerminalSurface"
      window.fetch=()=>{throw Error("unexpected request")}
      createRoot(document.getElementById("root")).render(<TooltipProvider><div className="flex h-screen flex-col">
        <CodevalancheStudioPtyTerminalSurface autoOpen={false} workspaceRoot={null}/>
      </div></TooltipProvider>)
      window.__ready=true
    `,
  })
  const {page,errors}=await openCodevalancheChromiumBundle(t,script,{
    initialCss:await onboardingBrowserCss(),language:"en",theme:"light",viewport:{width:320,height:240},
  })
  await page.getByText("Atlas build").waitFor()
  const status=page.getByTestId("codevalanche-studio-pty-not-ready")
  const labels=[]
  for(const [id,state,code] of [["alpha","exited",127],["beta","exited",0],["gamma","exited",null],
    ["delta","closed",null],["alpha","exited",127],["epsilon","running",null]] as const){
    await page.evaluate(args=>Reflect.get(window,"setSession")(...args),[id,state,code])
    await settled(page)
    labels.push(await status.isVisible()?await status.innerText():"")
    if(shotsFolder)await page.screenshot({path:shotsFolder+"/next-right-exit-"+labels.length+".png"})
  }
  assert.deepEqual(errors,[])
  assert.deepEqual(labels.map(label=>label.replace(/\s*[·,:-]\s*/," ")),[
    "Ended Exit code 127","Ended Exit code 0","Ended","Closed","Ended Exit code 127","",
  ])
})
