import assert from "node:assert/strict"
import test from "node:test"
import {buildCodevalancheChromiumBundle, CODEVALANCHE_ENGLISH_STUDIO_TRANSLATOR_STUB, openCodevalancheChromiumBundle} from "../_helpers/codevalancheChromiumComponentBundle.mts"
import {settled} from "../_helpers/codevalancheSettledPage.mts"
import {onboardingBrowserCss} from "../components/onboardingBrowserFixture.mts"
import { shotsFolder } from "../_helpers/shotsFolder.mts"

test("Artifacts zoom scales the visible image from its fitted size and resets without losing its edges", async t => {
  const script=await buildCodevalancheChromiumBundle({
    stubsByModule:{
      "lib/localization/codevalancheStudioLocalization":CODEVALANCHE_ENGLISH_STUDIO_TRANSLATOR_STUB,
      "app/studio/_components/codevalancheStudioResultVersions":`
        exports.comparableResults=()=>[]
        exports.resultFileUrl=(workspace,row)=>window.sample[row.path]
      `,
    },
    entry:`
      import React from "react"
      import {createRoot} from "react-dom/client"
      import {CodevalancheStudioArtifactsView} from "@/app/studio/_components/CodevalancheStudioArtifactsPane"
      window.fetch=async()=>{throw Error("unexpected request")}
      window.sample={}
      for(const [name,w,h] of [["Portrait",540,1080],["Landscape",1080,540],["Badge",90,90]]){
        const canvas=document.createElement("canvas")
        canvas.width=w;canvas.height=h
        const c=canvas.getContext("2d")
        c.fillStyle="#174760";c.fillRect(0,0,w,h)
        c.fillStyle="#0e9282";c.fillRect(0,h/2,w,h/2)
        c.fillStyle="white";c.font="bold "+Math.floor(w/9)+"px sans-serif"
        c.fillText(name,w/10,w/6);c.fillText("Atlas",w/10,h-w/14)
        window.sample[name+".png"]=canvas.toDataURL()
      }
      const documents=Object.keys(window.sample).map(path=>({path,conversationId:"c1",agent:"codex",
        createdAt:"2026-12-22T10:00:00Z",missing:false,modifiedAt:null,size:3211}))
      function Host(){
        const [selected,open]=React.useState(null)
        const file=selected?{path:selected,title:selected,kind:"image",modifiedAt:null,missing:false,content:null}:null
        const state={workspaceId:"shop",workspaceRoot:"/shop",conversationId:"c1",documents,file,selected,open,
          phase:"ready",error:null,canOpenExternally:false,refresh(){},showList:()=>open(null),isUnseen:()=>false,
          onShowInFiles(){},pages:[],selectedPage:null,selectedOrigin:{},openPage(){},openPageId(){}}
        return <div style={{display:"flex",flexDirection:"column",width:380,height:480}}>
          <CodevalancheStudioArtifactsView state={state} controls={null}/>
        </div>
      }
      createRoot(document.getElementById("root")).render(<Host/>)
      window.__ready=true
    `,
  })
  const {page,errors}=await openCodevalancheChromiumBundle(t,script,{
    initialCss:await onboardingBrowserCss(),language:"en",theme:"light",viewport:{width:400,height:500},
  })
  const controls=page.getByTestId("artifact-image-zoom")
  const plus=controls.getByRole("button",{name:"Zoom in",exact:true})
  const minus=controls.getByRole("button",{name:"Zoom out",exact:true})
  const reset=controls.getByRole("button",{name:/\d+%/})
  const back=page.getByTestId("artifacts-breadcrumb").getByRole("button").first()
  const failures:string[]=[]
  let shot=0
  for(const name of ["Portrait.png","Landscape.png","Badge.png"]){
    await page.getByTestId("artifact-row").filter({hasText:name}).getByRole("button").first().press("Enter")
    const image=page.getByRole("img",{name,exact:true})
    await image.evaluate(el=>(el as HTMLImageElement).decode())
    async function read(percent:number){
      await settled(page)
      assert.equal(await reset.innerText(),percent+"%")
      if(shotsFolder)await page.screenshot({path:shotsFolder+"/next-right-zoom-"+(++shot)+".png",animations:"disabled"})
      return image.evaluate(el=>{
        const img=el as HTMLImageElement, box=img.getBoundingClientRect(), viewport=img.parentElement!
        // With object-fit:contain the visible picture may be much smaller than the element.
        const scale=Math.min(box.width/img.naturalWidth,box.height/img.naturalHeight)
        return {height:scale*img.naturalHeight,width:scale*img.naturalWidth,
          x:viewport.scrollWidth>viewport.clientWidth+1,y:viewport.scrollHeight>viewport.clientHeight+1}
      })
    }
    const original=await read(100)
    for(let i=0;i<4;i++)await plus.press("Enter")
    const large=await read(200)
    await reset.press("Enter")
    const restored=await read(100)
    for(let i=0;i<2;i++)await minus.press("Enter")
    const small=await read(50)
    t.diagnostic(JSON.stringify({name,original,large,restored,small}))
    if(name==="Portrait.png"&&!large.y)failures.push("no vertical access")
    if(name==="Landscape.png"&&!large.x)failures.push("no horizontal access")
    if(original.x||original.y||restored.x||restored.y)failures.push(name+" does not fit at 100%")
    for(const [size,target] of [[large,2],[restored,1],[small,.5]] as const){
      if(Math.abs(size.width/original.width-target)>.12||Math.abs(size.height/original.height-target)>.12)
        failures.push(name+" "+target*100+"%")
    }
    await back.press("Enter")
  }
  assert.deepEqual(errors,[])
  assert.deepEqual(failures,[])
})
