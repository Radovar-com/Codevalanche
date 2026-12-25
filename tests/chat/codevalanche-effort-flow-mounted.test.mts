import assert from 'node:assert/strict'
import test from 'node:test'
import {mountMotionRegression} from '../_helpers/codevalancheMotionRegression.mts'
import {CODEVALANCHE_ENGLISH_STUDIO_TRANSLATOR_STUB} from '../_helpers/codevalancheChromiumComponentBundle.mts'
import {createEffortFlowRenderer} from '../../components/ui/effort-flow-renderer.ts'

// 23 Dec 2026: the bubbles showed only at the last step or with Fast on, and the
// rail took the theme's accent, white on Onyx. The stream now runs at every step.
const LEVELS=['low','medium','high','xhigh','ultra','persistent']
const stubs={
  'lib/localization/codevalancheStudioLocalization':CODEVALANCHE_ENGLISH_STUDIO_TRANSLATOR_STUB,
  'lib/localization/codevalancheLocalizationRuntime':'exports.useCodevalancheTextDirection=()=>document.documentElement.dir||"ltr";exports.readCodevalancheTextDirection=()=>document.documentElement.dir||"ltr";',
}
const entry=`import React from 'react';import {createRoot} from 'react-dom/client';
import {CodevalancheStudioEffortPicker as Picker} from '@/app/studio/_components/CodevalancheStudioEffortPicker';
const request=window.requestAnimationFrame.bind(window);window.__frames=0;window.requestAnimationFrame=callback=>{window.__frames++;return request(callback)};
function Probe(){const[s,set]=React.useState({level:'low',fast:false});window.__set=next=>set(old=>({...old,...next}));window.__level=s.level;
return <div data-studio-viewport style={{padding:'360px 40px 40px 340px'}}><div style={{position:'relative',display:'inline-block'}}><Picker levels={${JSON.stringify(LEVELS)}} selected={s.level} model={null} onSelect={level=>set(old=>({...old,level}))} fastMode={{available:true,bindingKey:'b',capability:{parameterName:'serviceTierForTurn',parameterValue:'priority'}}} fastModeEnabled={s.fast} onFastModeChange={fast=>set(old=>({...old,fast}))}/></div></div>}
createRoot(document.getElementById('root')).render(<Probe/>);window.__ready=true;`
type Page=import('@playwright/test').Page
const setState=(page:Page,next:object)=>page.evaluate(value=>(window as any).__set(value),next)
/** How much of the stream's picture is new a quarter of a second later, in pixels of its own. */
async function change(page:Page){
  const canvas=page.getByTestId('codevalanche-effort-picker-panel').locator('[data-slot="effort-flow"]')
  await canvas.evaluate(element=>{const it=element as HTMLCanvasElement;(window as any).__before=it.getContext('2d')!.getImageData(0,0,it.width,it.height).data})
  await page.clock.runFor(250)
  return canvas.evaluate(element=>{
    const it=element as HTMLCanvasElement,after=it.getContext('2d')!.getImageData(0,0,it.width,it.height).data,before=(window as any).__before as Uint8ClampedArray
    let drawn=0,changed=0
    for(let at=0;at<after.length;at+=4){if(after[at+3]===0)continue;drawn++;if(Math.abs(after[at]!-before[at]!)+Math.abs(after[at+1]!-before[at+1]!)>24)changed++}
    return {drawn,changed}
  })
}
/** The panel's own CSS transitions run on the real clock. */
const settled=(page:Page)=>page.waitForFunction(()=>document.getAnimations().every(animation=>animation.playState!=='running'))

/** Median advance of the bubbles over one frame, read from the real renderer through a recording context. */
function pace(energy:number,fast:boolean){
  let xs:number[]=[]
  const gradient={addColorStop(){}}
  const context=new Proxy({},{get:(_,name)=>name==='arc'?(x:number)=>{xs.push(x)}:/^create/u.test(String(name))?()=>gradient:()=>{},set:()=>true}) as unknown as CanvasRenderingContext2D
  const renderer=createEffortFlowRenderer(context),grey=[1,1,1] as const
  renderer.setStops(Array.from({length:5},()=>[grey,grey,grey,grey] as const));renderer.resize(280,56,1)
  renderer.setTarget({energy,filled:true,fast,endless:false},false)
  renderer.draw(1/60,false);const before=xs.slice(0,13);xs=[];renderer.draw(1/60,false)
  const steps=xs.slice(0,13).map((x,index)=>x-before[index]!).filter(step=>step>0).sort((a,b)=>a-b)
  return steps[steps.length>>1]!
}

test('the bubbles run clearly faster at each step than at the one before it, and faster still with Fast',()=>{
  const steps=[0,.25,.5,.75,1].map(energy=>pace(energy,false))
  steps.slice(1).forEach((speed,index)=>assert.ok(speed>steps[index]!*1.5,`${steps[index]} -> ${speed}`))
  for(const energy of [0,.5,1])assert.ok(pace(energy,true)>pace(energy,false)*1.4,`Fast at ${energy}`)
})

test('the stream moves at every step, stops with the panel, and the rail keeps its place',async t=>{
  const {page}=await mountMotionRegression(t,{stubsByModule:stubs,entry},{fakeClock:true})
  await page.getByTestId('codevalanche-effort-picker').click()
  const slider=page.getByRole('slider'),level=()=>page.evaluate(()=>(window as any).__level),tops=new Set<number>()
  const names=new Set<string>()
  for(const step of LEVELS){
    await setState(page,{level:step,fast:false});await page.clock.runFor(400);await settled(page)
    const picture=await change(page)
    assert.ok(picture.drawn>0&&picture.changed>0,`${step}: ${JSON.stringify(picture)}`)
    tops.add(Math.round((await slider.boundingBox())!.y))
    names.add(await page.locator('.cv-effort-level').evaluate(element=>getComputedStyle(element).color))
  }
  assert.equal(tops.size,1,'the note never moves the rail under the pointer')
  assert.equal(names.size,5,'every step has a colour of its own; Persistent wears the last one')

  // The panel hangs from the trigger, whose words change with the step: measure before each press.
  const press=async(at:(box:{x:number;width:number})=>number)=>{const box=(await slider.boundingBox())!;await page.mouse.click(at(box),box.y+box.height/2)}
  await press(box=>box.x+4)
  assert.equal(await level(),'low','a press on the stream before the first step picks the first step')
  await press(box=>box.x+box.width-6)
  assert.equal(await level(),'ultra')

  await page.keyboard.press('Escape');await page.getByTestId('codevalanche-effort-picker-panel').waitFor({state:'detached'})
  const frames=()=>page.evaluate(()=>(window as any).__frames),closed=await frames()
  await page.clock.runFor(300)
  assert.equal(await frames(),closed,'nothing is drawn while the panel is closed')
})

test('with reduced motion the stream is one still picture that still follows the step',async t=>{
  const {page}=await mountMotionRegression(t,{stubsByModule:stubs,entry},{fakeClock:true})
  await page.emulateMedia({reducedMotion:'reduce'})
  await page.getByTestId('codevalanche-effort-picker').click()
  const still=await change(page)
  assert.ok(still.drawn>0);assert.equal(still.changed,0)
  await setState(page,{level:'ultra'});await page.clock.runFor(100)
  const top=await change(page)
  assert.ok(top.drawn>still.drawn*2,'the picture grew with the step');assert.equal(top.changed,0)
})

test('right to left, the knob, the stream and the keyboard run the same way',async t=>{
  const {page}=await mountMotionRegression(t,{stubsByModule:stubs,entry},{direction:'rtl',fakeClock:true})
  await page.getByTestId('codevalanche-effort-picker').click();await settled(page)
  const slider=page.getByRole('slider'),box=(await slider.boundingBox())!,knob=(await page.getByTestId('codevalanche-effort-picker-knob').boundingBox())!
  assert.ok(knob.x>box.x+box.width/2,'the first step sits at the start side')
  await page.mouse.click(knob.x+knob.width/2,box.y+box.height/2)
  assert.equal(await page.evaluate(()=>(window as any).__level),'low','the native thumb is under the drawn knob')
  await page.mouse.click(box.x+6,box.y+box.height/2)
  assert.equal(await page.evaluate(()=>(window as any).__level),'ultra')
})
