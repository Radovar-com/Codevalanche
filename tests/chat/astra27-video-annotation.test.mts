import { getEnvironment } from "../../lib/config/environment.ts"
import test from "node:test"
import assert from "node:assert/strict"
import {mkdir,mkdtemp,readFile,rmdir,unlink,writeFile} from "node:fs/promises"
import {buildCodevalancheChromiumBundle,createCodevalancheStudioTranslatorStub,openCodevalancheChromiumBundle} from "../_helpers/codevalancheChromiumComponentBundle.mts"
import {motionRegressionCss} from "../_helpers/codevalancheMotionRegression.mts"
import {localizedTexts} from "../helpers/localizedTexts.mts"

const output=getEnvironment().ASTRA_VIDEO_SHOTS
const source="/api/codevalanche/workspaces/demo/chat-attachments/produced?path=walk.webm"

// Three silent keyframes. Chromium encodes the synthetic pictures as VP8.
// A real seek in the product player must get the right picture, not a poster.
function movie(width:number,height:number,encoded:string[]){
  const uint=(n:number)=>{const bytes=Buffer.alloc(4);bytes.writeUInt32BE(n);return bytes}
  const elem=(tag:string,...chunks:Buffer[])=>{
    const data=Buffer.concat(chunks)
    return Buffer.concat([Buffer.from(tag,"hex"),uint(0x10000000+data.length),data])
  }
  const time=Buffer.alloc(8)
  time.writeDoubleBE(36000)
  const header=elem("1a45dfa3",elem("4282",Buffer.from("webm")),elem("4287",Buffer.from([2])),elem("4285",Buffer.from([2])))
  const info=elem("1549a966",elem("2ad7b1",uint(1000000)),elem("4489",time),elem("4d80",Buffer.from("test")),elem("5741",Buffer.from("test")))
  const track=elem("1654ae6b",elem("ae",elem("d7",Buffer.from([1])),elem("73c5",uint(1)),elem("83",Buffer.from([1])),elem("86",Buffer.from("V_VP8")),elem("e0",elem("b0",uint(width)),elem("ba",uint(height)))))
  const clusters=encoded.map((frame,i)=>{
    const webp=Buffer.from(frame,"base64"),offset=webp.indexOf("VP8 ")
    assert.ok(offset>0)
    return elem("1f43b675",elem("e7",uint([0,14000,32000][i])),elem("a3",Buffer.from([129,0,0,128]),webp.subarray(offset+8,offset+8+webp.readUInt32LE(offset+4))))
  })
  return Buffer.concat([header,elem("18538067",info,track,...clusters)])
}

async function fixture(rtl:boolean){
  return buildCodevalancheChromiumBundle({
    stubsByModule:{
      "lib/localization/codevalancheStudioLocalization":createCodevalancheStudioTranslatorStub({
        ...localizedTexts("enStudio"),"studio.composer.annotationFrame":"Add frame",
        "studio.composer.annotationFrameLimit":"Remove an attachment to make room for the marked frame.",
        ...(rtl?localizedTexts("arStudio"):{}),
      },rtl?"ar":"en"),
      "app/studio/_components/CodevalancheStudioVisualDock":"exports.useStudioVisualDock=()=>null",
      "app/studio/_components/CodevalancheStudioAssistantVideoEmbedCard":"exports.CODEVALANCHE_STUDIO_VIDEO_ACTION_CLASS=''",
      "app/studio/_components/codevalancheStudioExternalLinkOpen":"module.exports={}",
    },
    entry:`
      import {createRoot} from "react-dom/client"
      import {useState} from "react"
      import {CodevalancheStudioAssistantVideoFilePlayer as Video} from "@/app/studio/_components/CodevalancheStudioAssistantVideoFilePlayer"
      import {CodevalancheStudioComposerAnnotationChips as Chips} from "@/app/studio/_components/CodevalancheStudioComposerAnnotationChips"
      import {CodevalancheStudioChatPendingAttachments as Attachments} from "@/app/studio/_components/CodevalancheStudioChatComposerAttachments"
      import {useStudioAnnotationChips} from "@/app/studio/_components/containers/useStudioAnnotationChips"
      import {submitAgentChatAnnotatedTurn} from "@/app/studio/_components/containers/agentChatAnnotatedTurn"
      import {resolveStudioChatEffectiveAttachmentCapabilityNotice as warning} from "@/app/studio/_components/containers/studioChatAttachmentModel"
      import {VideoAnnotationProvider} from "@/app/studio/_components/VideoAnnotation"
      window.sent=[]
      function App(){
        const [scope,setScope]=useState("a"),[file,setFile]=useState({host:"",url:"${source}",fileName:"walk.webm"})
        const [owner,setOwner]=useState("x")
        window.switchOwner=setOwner
        window.switchChat=setScope
        window.changeFile=setFile
        const draft=useStudioAnnotationChips({conversationKey:scope})
        window.draftCount=draft.chips.length
        window.warn=warning({selectedModelId:"lmstudio:text",pendingImageCount:0,annotationImageCount:draft.chips.filter(c=>c.image).length,explicitNotice:null})
        window.send=async (maxPictures=8)=>{
          const result=await submitAgentChatAnnotatedTurn({message:"Apply these changes.",chips:draft.chips,includeAskedPictures:false,maxPictures,setError:message=>window.fail=message,
            submit:async({prompt,files})=>{
              const bitmap=await createImageBitmap(files[0])
              const surface=document.createElement("canvas")
              surface.width=bitmap.width;surface.height=bitmap.height
              const ctx=surface.getContext("2d");ctx.drawImage(bitmap,0,0);bitmap.close()
              window.sent.push({prompt,mark:Array.from(ctx.getImageData(surface.width*.53+6,surface.height*.25+2,1,1).data),names:files.map(f=>f.name),pixel:Array.from(ctx.getImageData(5,5,1,1).data),width:surface.width,height:surface.height})
              return {accepted:true,turnId:"turn"}
            }})
          if(result.kind==="sent")draft.clear(scope,result.chipIds)
          return result.kind
        }
        return <VideoAnnotationProvider sink={draft.sink} remove={draft.remove} workspaceId="demo" scope={owner+scope}>
          <main className="p-3 text-platform-body text-[var(--cv-fg)]">
            <Video key={file.url} file={file} title={file.fileName}/>
            <Attachments attachments={[]} attachmentCapabilityNotice={window.warn} attachmentFeedback={null}
              onDismissAttachmentFeedback={()=>{}} onPreviewAttachment={()=>{}} onRemoveAttachment={()=>{}} />
            <Chips chips={draft.chips} onRemove={draft.remove}/>
          </main>
        </VideoAnnotationProvider>
      }
      createRoot(document.getElementById("root")).render(<App/>)
      window.__ready=true
    `
  })
}

for(const rtl of [false,true]) test(rtl?"portrait frame at 150%, RTL":"landscape frame, edit, remove, send",async t=>{
  const script=await fixture(rtl)
  const width=rtl?320:640,height=rtl?540:360
  const {page,errors}=await openCodevalancheChromiumBundle(t,script,{initialCss:await motionRegressionCss()+"body{background:var(--cv-surface)}",
    viewport:{width:rtl?630:860,height:rtl?1100:810},language:rtl?"ar":"en",direction:rtl?"rtl":"ltr",theme:rtl?"dark":"light"})
  page.setDefaultTimeout(3500)
  const frames=await page.evaluate(([w,h])=>{
    const canvas=document.createElement("canvas")
    canvas.width=w;canvas.height=h
    const ctx=canvas.getContext("2d")!
    return ["#d0b170","#84bc9a","#87aad8"].map((color,index)=>{
      ctx.fillStyle=color;ctx.fillRect(0,0,w,h)
      ctx.fillStyle="#2d6250";ctx.beginPath();ctx.moveTo(0,h);ctx.lineTo(w*.44,h*.45);ctx.lineTo(w*.75,h*.81);ctx.lineTo(w,h*.6);ctx.lineTo(w,h);ctx.fill()
      ctx.fillStyle="#163c36";ctx.beginPath();ctx.roundRect(w*.56,h*.28,w*.36,42,19);ctx.fill()
      ctx.textAlign="center";ctx.font="bold 19px sans-serif";ctx.fillStyle="white"
      ctx.fillText(document.dir==="rtl"?"ابدأ":"Explore",w*.74,h*.28+28)
      ctx.fillStyle="#163c36";ctx.textAlign="left";ctx.font="bold 23px sans-serif"
      ctx.fillText(document.dir==="rtl"?"المسار "+(index+1):"Trail "+(index+1),22,42)
      return canvas.toDataURL("image/webp",.95).split(",")[1]
    })
  },[width,height])
  const scratch=await mkdtemp(".astra27-test-video-")
  const localFile=scratch+"/walk.webm"
  await writeFile(localFile,movie(width,height,frames))
  t.after(async()=>{ await unlink(localFile); await rmdir(scratch) })
  let reads=0
  await page.route("**/chat-attachments/produced?*",async route=>{
    const bytes=await readFile(localFile)
    reads++
    const start=Number(route.request().headers().range?.match(/bytes=(\d+)/)?.[1]??0)
    return route.fulfill({status:206,contentType:"video/webm",headers:{"Content-Range":"bytes "+start+"-"+(bytes.length-1)+"/"+bytes.length,"Accept-Ranges":"bytes","Cache-Control":"no-store"},body:bytes.subarray(start)})
  })
  const video=page.locator("video")
  const seek=async(time:number)=>video.evaluate(async(v:HTMLVideoElement,n)=>{
    v.pause()
    if(!v.readyState) await new Promise<void>((ok,bad)=>{v.addEventListener("loadedmetadata",()=>ok(),{once:true});v.addEventListener("error",()=>bad(Error(v.error?.message)),{once:true});v.load()})
    await new Promise<void>(ok=>{v.addEventListener("seeked",()=>ok(),{once:true});v.currentTime=n})
  },time)
  const shot=async(name:string)=>{
    if(!output)return
    await mkdir(output,{recursive:true})
    await page.mouse.move(0,0)
    const base=output+"/09-"+name+(rtl?"-ar-portrait-150":"-en-landscape")
    await page.screenshot({path:base+".png",animations:"disabled",fullPage:name==="4-moments"})
    await page.evaluate(()=>document.documentElement.classList.toggle("dark"))
    await page.screenshot({path:base+(rtl?"-light":"-dark")+".png",animations:"disabled",fullPage:name==="4-moments"})
    await page.evaluate(()=>document.documentElement.classList.toggle("dark"))
  }
  if(rtl)await page.evaluate(()=>{document.documentElement.style.zoom="1.5"})
  await seek(14.25)
  await shot("2-paused")
  assert.equal(await page.getByTestId("studio-assistant-video-time").evaluate(node=>getComputedStyle(node).direction),"ltr")
  const annotate=page.getByTestId("video-annotate")
  assert.equal(await annotate.count(),1)
  await video.evaluate(async(v:HTMLVideoElement)=>{v.muted=true;await v.play()})
  await annotate.waitFor({state:"detached"})
  await seek(14.25)
  await annotate.click()
  const canvas=page.getByTestId("image-drawing")
  await page.locator("canvas[width='"+width+"']").waitFor()
  const pixel=()=>canvas.evaluate((c:HTMLCanvasElement)=>Array.from(c.getContext("2d")!.getImageData(5,5,1,1).data))
  const original=await pixel()
  assert.ok(original[1]>original[0]+35 && original[1]>original[2]+20)
  const mark=async(tool:string,x:number,y:number,dx=0,dy=0)=>{
    await page.getByTestId("image-"+tool).click()
    const box=(await canvas.boundingBox())!
    await page.mouse.move(box.x+x*box.width,box.y+y*box.height)
    await page.mouse.down()
    await page.mouse.move(box.x+(x+dx)*box.width,box.y+(y+dy)*box.height)
    await page.mouse.up()
  }
  await mark("box",.53,.25,.42,.18)
  await mark("arrow",.74,.44,0,.19)
  await mark("point",.53,.25)
  const note=page.getByTestId("image-point-note")
  const words=rtl?"انقل الزر إلى أسفل":"Move this button down."
  await note.fill(words)
  const point=await canvas.evaluate((c:HTMLCanvasElement)=>Array.from(c.getContext("2d")!.getImageData(c.width*.53+6,c.height*.25+2,1,1).data))
  assert.notDeepEqual(point,original)
  await shot("3-drawing")
  await page.getByTestId("image-apply").click()
  const chips=page.getByTestId("video-moment")
  await chips.first().waitFor()
  assert.match(await chips.first().innerText(),/0:14/)
  assert.equal(await page.evaluate(()=>(window as any).warn),"localModelCannotSeeImages")
  await page.getByTestId("attachment-capability-notice").waitFor()
  await seek(32.4)
  assert.deepEqual(errors,[])
  const second=await video.evaluate((v:HTMLVideoElement)=>({paused:v.paused,ready:v.readyState,seeking:v.seeking,ended:v.ended,duration:v.duration,time:v.currentTime,src:v.currentSrc,state:v.parentElement?.dataset.state}))
  assert.equal(await annotate.count(),1,JSON.stringify(second))
  await annotate.click()
  await page.locator("canvas[width='"+width+"']").waitFor()
  assert.notDeepEqual(await pixel(),original)
  await mark("point",.44,.55)
  await note.fill("Second")
  await page.getByTestId("image-apply").click()
  await chips.nth(1).waitFor()
  await shot("4-moments")
  const prior=reads
  await writeFile(localFile,movie(width,height,frames.map(()=>frames[0])))
  await chips.first().getByTestId("video-moment-open").click()
  await page.locator("canvas[width='"+width+"']").waitFor()
  assert.deepEqual(await pixel(),original)
  assert.equal(await note.inputValue(),words)
  await note.fill(words+" 2")
  await page.getByTestId("image-apply").click()
  await canvas.waitFor({state:"detached"})
  assert.equal(await chips.count(),2)
  assert.equal(reads,prior)
  await page.evaluate(()=>(window as any).switchChat("b"))
  await chips.first().waitFor({state:"detached"})
  await page.evaluate(()=>(window as any).switchChat("a"))
  await chips.last().getByTestId("video-moment-remove").click()
  assert.equal(await chips.count(),1)
  assert.equal(await page.evaluate(()=>(window as any).send(0)),"refused")
  assert.deepEqual(await page.evaluate(()=>(window as any).sent),[])
  assert.equal(await page.evaluate(()=>(window as any).send()),"sent")
  const sent=await page.evaluate(()=>(window as any).sent[0])
  assert.deepEqual(sent.names,["annotation-1.png"])
  assert.deepEqual([sent.width,sent.height],[width,height])
  assert.deepEqual(sent.pixel,original)
  assert.deepEqual(sent.mark,point)
  assert.ok(sent.prompt.includes("walk.webm") && sent.prompt.includes("0:14.250") && sent.prompt.includes(words+" 2"))
  assert.ok(!sent.prompt.includes("Second"))
  await chips.first().waitFor({state:"detached"})
  await annotate.click()
  await page.locator("canvas[width='"+width+"']").waitFor()
  await mark("point",.44,.55)
  await note.fill("Private")
  await page.getByTestId("image-apply").click()
  await chips.first().waitFor()
  await page.evaluate(()=>(window as any).switchOwner("y"))
  await chips.first().waitFor({state:"detached"})
  assert.equal(await page.evaluate(()=>(window as any).draftCount),0)
  await page.evaluate(()=>(window as any).changeFile({url:"/api/codevalanche/workspaces/other/chat-attachments/produced?path=walk.webm",fileName:"walk.webm",host:""}))
  await seek(14.25)
  assert.equal(await annotate.count(),0)
  await page.evaluate(()=>(window as any).changeFile({url:"/api/codevalanche/workspaces/demo/chat-attachments/produced?path=external.webm",fileName:"external.webm",host:"external.test"}))
  await seek(14.25)
  assert.equal(await annotate.count(),0)
  assert.deepEqual(errors,[])
})
