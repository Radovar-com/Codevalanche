import assert from "node:assert/strict"
import test, { type TestContext } from "node:test"
import { mountMotionRegression } from "../_helpers/codevalancheMotionRegression.mts"
import { typographyScaleToCssVars } from "../../lib/ui/typography-scale.ts"

async function mountComposer(t: TestContext) {
  return mountMotionRegression(t, {
    entry: `
      import React from "react";
      import {createRoot} from "react-dom/client";
      import {flushSync} from "react-dom";
      import {CodevalancheStudioComposerSurface} from "@/app/studio/_components/CodevalancheStudioComposerSurface";
      import {CodevalancheStudioComposerEditorRow} from "@/app/studio/_components/CodevalancheStudioComposerEditorRowView";
      import {useCodevalancheStudioComposerEditorLayout} from "@/app/studio/_components/useCodevalancheStudioComposerEditorLayout";
      import {TooltipProvider} from "@/components/ui/tooltip";
      import {applyTypographyScale} from "@/lib/ui/typography-scale";
      import {codevalancheDensityCssVariables,codevalancheDensityScale} from "@/lib/ui/codevalanche-appearance-density";
      // The composer follows the interface language, which reads desktop settings once; the fixture has no server.
      const pageFetch=window.fetch.bind(window);
      window.fetch=(input,init)=>String(typeof input==="string"?input:input.url).includes("/api/codevalanche-desktop/settings")?Promise.resolve(Response.json({ok:false,error:"settings_unavailable"},{status:503})):pageFetch(input,init);
      const noop=()=>{};
      function applyAppearance(font,density){
        applyTypographyScale(document.documentElement,font,12);
        for(const [name,value] of Object.entries(codevalancheDensityCssVariables(density)))document.documentElement.style.setProperty(name,value);
        document.documentElement.setAttribute("data-ui-density",density);
      }
      function Probe(){
        const [value,setValue]=React.useState("  raw draft\\nkept  ");
        const [appearance,setAppearance]=React.useState({font:14,density:"comfortable"});
        const [fresh,setFresh]=React.useState(false);
        const inputRef=React.useRef(null);
        useCodevalancheStudioComposerEditorLayout({textareaRef:inputRef,value,densityScale:codevalancheDensityScale(appearance.density),isVoiceRecording:false,layoutKey:fresh});
        React.useLayoutEffect(()=>{
          window.__applyAppearance=(font,density)=>{applyAppearance(font,density);flushSync(()=>setAppearance({font,density}));};
          window.__setFresh=fresh=>flushSync(()=>setFresh(fresh));
        });
        return <TooltipProvider><form onSubmit={event=>event.preventDefault()}><CodevalancheStudioComposerSurface data-testid="editor-surface" isNewConversationDraft={fresh}>
          <CodevalancheStudioComposerEditorRow input={{selectedWorkspace:{id:'fixture'},conversationId:'fixture-chat',chatInputRef:inputRef,agentPrompt:value,onChangeAgentPrompt:setValue,onStopAgentRun:noop,isRunningAgent:false,isSubmittingPrompt:false,recoveryContinuePending:false}}
            labelOverride="Draft" placeholderOverride="Write" activeSlashCommandDescendant={undefined} canQueuePrompt={true} canSubmitPrompt={true}
            composerReadOnlyReason={null} composerTextareaDisabled={false} followUpNotice={null} handleComposerKeyDown={noop} handlePasteAttachment={noop}
            isNewConversationDraft={fresh} setSlashCommandTriggerFromTextarea={noop} slashCommandMenuOpen={false} slashMenuCommands={[]} syncAgentPromptFromTextarea={noop}/>
        </CodevalancheStudioComposerSurface></form></TooltipProvider>;
      }
      document.body.style.margin='0';
      applyAppearance(14,"comfortable");
      flushSync(()=>createRoot(document.getElementById("root")).render(<Probe/>));
      window.__ready=true;
    `,
  })
}

test("composer keeps the reviewed default typography and follows live Appearance font changes without remounting the raw draft", async t => {
  const {page,errors}=await mountComposer(t)
  const field=page.getByRole("textbox",{name:"Draft"})
  await field.focus()
  await field.evaluate(node => { (window as unknown as {__initialField: Element}).__initialField=node })
  const typography=()=>field.evaluate(node=>({font:parseFloat(getComputedStyle(node).fontSize),line:parseFloat(getComputedStyle(node).lineHeight)}))
  assert.deepEqual(await typography(),{font:14,line:22})
  await page.evaluate(()=>{(window as unknown as {__applyAppearance:(font:number,density:string)=>void}).__applyAppearance(20,"comfortable")})
  const enlarged=await typography()
  assert.equal(enlarged.font,20,"the user-selected chat font must reach the writing surface")
  assert.ok(Math.abs(enlarged.line-22*20/14)<0.01,"the reviewed line-height ratio must scale with the font")
  assert.equal(await field.evaluate(node=>node===(window as unknown as {__initialField: Element}).__initialField),true)
  assert.equal(await field.evaluate(node=>node===document.activeElement),true)
  assert.equal(await field.inputValue(),"  raw draft\nkept  ")
  await page.keyboard.press("Control+End")
  await page.keyboard.type(" now")
  assert.equal(await field.inputValue(),"  raw draft\nkept   now")
  assert.deepEqual(errors,[])
})

// The scoped .cv-composer-surface rule is the geometry authority, overriding
// inherited generic density tokens. Owner10Nov (9c75e2a8b) changed the reviewed
//16/16/10/10 to start12/end8/top6/bottom6. Owner9Nov (a0e2901db) also made
// new/conversation boxes identical. Keep literals independent of CSS helpers.
// One scale (16 Nov 2026): 6 is not a step; the density BASE values now give top/bottom 8 at comfortable (the editor's
// own line box is the 32 px of Send, so one line makes a 48 px card): start12/end8/top8/bottom8, still x density scale.
function assertInsets(padding: {x:number;end:number;top:number;bottom:number}, scale:number, label:string) {
  for(const [edge,base] of [["x",12],["end",8],["top",8],["bottom",8]] as const)
    assert.ok(Math.abs(padding[edge]-base*scale)<0.02,`${label} ${edge} inset must follow the reviewed Surface density scale; got ${padding[edge]}`)
}

test("the shipping Surface and Row scale all density insets at14/20px and320/760px without remounting the raw draft", async t => {
  const {page,errors}=await mountComposer(t)
  const field=page.getByRole("textbox",{name:"Draft"})
  await field.focus()
  await field.evaluate(node=>{(window as any).__initialField=node;(node as HTMLTextAreaElement).setSelectionRange(2,8,"forward")})
  let combinations=0
  for(const fresh of [false,true]){
    await page.evaluate(value=>(window as any).__setFresh(value),fresh)
    for(const width of [320,760]){
      await page.setViewportSize({width,height:600})
      for(const font of [14,20])for(const [density,scale] of [["comfortable",1],["compact",0.875],["spacious",1.125]] as const){
        await page.evaluate(({font,density})=>(window as any).__applyAppearance(font,density),{font,density})
        const label=`${fresh?'new':'conversation'}/${width}/${font}/${density}`
        const padding=await page.getByTestId("editor-surface").evaluate(node=>{const css=getComputedStyle(node);return{x:parseFloat(css.paddingLeft),end:parseFloat(css.paddingRight),top:parseFloat(css.paddingTop),bottom:parseFloat(css.paddingBottom)}})
        assertInsets(padding,scale,label)
        const row=page.getByTestId("codevalanche-composer-editor-row")
        const own=await row.evaluate(node=>{const c=getComputedStyle(node);return[c.paddingLeft,c.paddingRight,c.paddingTop,c.paddingBottom]})
        assert.deepEqual(own,["0px","0px","0px","0px"],`${label}: the actual Row adds no invented inset`)
        const state=await field.evaluate(node=>{const css=getComputedStyle(node),f=node as HTMLTextAreaElement;return{font:parseFloat(css.fontSize),line:parseFloat(css.lineHeight),same:node===(window as any).__initialField,focused:node===document.activeElement,start:f.selectionStart,end:f.selectionEnd,direction:f.selectionDirection}})
        assert.equal(state.font,font,label)
        assert.ok(Math.abs(state.line-22*font/14)<0.01,`${label}: the reviewed line-height ratio`)
        assert.deepEqual({same:state.same,focused:state.focused,start:state.start,end:state.end,direction:state.direction},{same:true,focused:true,start:2,end:8,direction:"forward"},`${label}: draft DOM/focus/caret survive live Appearance`)
        assert.equal(await field.inputValue(),"  raw draft\nkept  ",label)
        const [textbox,send,surface]=await Promise.all([field.boundingBox(),page.getByRole("button",{name:"Send message",exact:true}).boundingBox(),page.getByTestId("editor-surface").boundingBox()])
        assert.ok(textbox&&send&&surface,`${label}: actual controls are present`)
        assert.ok(textbox.x+textbox.width<=send.x+0.5,`${label}: Send never overlaps the draft`)
        assert.ok(send.x+send.width<=surface.x+surface.width+0.5,`${label}: Send stays inside the Surface`)
        combinations++
      }
    }
  }
  assert.equal(combinations,24)
  assert.deepEqual(errors,[])
})

test("the real Surface density oracle rejects old/fixed and asymmetric test mutations",async t=>{
  const {page,errors}=await mountComposer(t)
  const surface=page.getByTestId("editor-surface")
  const measure=()=>surface.evaluate(node=>{const c=getComputedStyle(node);return{x:parseFloat(c.paddingLeft),end:parseFloat(c.paddingRight),top:parseFloat(c.paddingTop),bottom:parseFloat(c.paddingBottom)}})
  assertInsets(await measure(),1,"baseline")
  await surface.evaluate(node=>(node as HTMLElement).style.paddingTop="12px")
  const asymmetric=await measure()
  assert.throws(()=>assertInsets(asymmetric,1,"asymmetric actual Surface"),/top inset/)
  await surface.evaluate(node=>(node as HTMLElement).style.removeProperty("padding-top"))
  await page.evaluate(()=>(window as any).__applyAppearance(14,"compact"))
  await surface.evaluate(node=>(node as HTMLElement).style.setProperty("--codevalanche-density-composer-editor-padding-x","12px"))
  const fixed=await measure()
  assert.throws(()=>assertInsets(fixed,0.875,"fixed density actual Surface"),/x inset/)
  assert.throws(()=>assertInsets({x:16,end:16,top:10,bottom:10},1,"obsolete literals"),/x inset/)
  // One scale (16 Nov 2026): the 10 Nov literals (6 above and below) are obsolete too.
  assert.throws(()=>assertInsets({x:12,end:8,top:6,bottom:6},1,"obsolete 10 Nov literals"),/top inset/)
  await surface.evaluate(node=>(node as HTMLElement).style.removeProperty("--codevalanche-density-composer-editor-padding-x"))
  await page.evaluate(()=>(window as any).__applyAppearance(14,"comfortable"))
  assertInsets(await measure(),1,"restored fixture")
  assert.deepEqual(errors,[])
})

// One scale (16 Nov 2026): one line is exactly as tall as Send, the cap is 7.5 of the real lines, and a text size written on the root re-measures.
test("one scale: the editor is one Send tall with one line and caps at 7.5 real lines at 14 and 24", async t => {
  const {page,errors}=await mountComposer(t)
  const field=page.getByRole("textbox",{name:"Draft"})
  const send=page.getByRole("button",{name:"Send message",exact:true})
  const measure=()=>field.evaluate(node=>{const c=getComputedStyle(node);return{height:node.getBoundingClientRect().height,line:parseFloat(c.lineHeight),padding:parseFloat(c.paddingTop)+parseFloat(c.paddingBottom),scrolls:c.overflowY==="auto"}})
  const settle=()=>page.evaluate(()=>new Promise(resolve=>requestAnimationFrame(()=>requestAnimationFrame(resolve))))
  const measured:Record<number,unknown>={}
  for(const size of [14,24]){
    await page.evaluate(vars=>{for(const [name,value] of Object.entries(vars))document.documentElement.style.setProperty(name,value)},typographyScaleToCssVars(size))
    await field.fill("one line")
    await settle()
    const one=await measure()
    const sendHeight=(await send.boundingBox())!.height
    assert.ok(Math.abs(one.line-22*size/14)<0.05,`${size}: line height follows the text size; got ${one.line}`)
    assert.ok(Math.abs(one.height-sendHeight)<=0.6,`${size}: one-line editor ${one.height} must be as tall as Send ${sendHeight}`)
    await field.fill(Array.from({length:30},(_,i)=>`line ${i}`).join("\n"))
    await settle()
    const long=await measure()
    const cap=7.5*long.line+long.padding
    assert.ok(Math.abs(long.height-cap)<=0.6,`${size}: a long draft caps at 7.5 lines (${cap}); got ${long.height}`)
    assert.equal(long.scrolls,true,`${size}: past the cap the editor scrolls`)
    measured[size]={line:one.line,padding:one.padding,oneLine:one.height,send:sendHeight,cap:long.height}
  }
  // Only the root variables change (the long draft stays): the sizer must measure again on its own.
  await page.evaluate(vars=>{for(const [name,value] of Object.entries(vars))document.documentElement.style.setProperty(name,value)},typographyScaleToCssVars(14))
  await settle()
  const back=await measure()
  assert.ok(Math.abs(back.line-22)<0.05&&Math.abs(back.height-(7.5*back.line+back.padding))<=0.6,`back at 14 without typing, the cap follows the new line height; got ${JSON.stringify(back)}`)
  const measuredAll={...measured,backTo14:back}
  console.log("composer one-scale measurements",JSON.stringify(measuredAll))
  assert.deepEqual(errors,[])
})
