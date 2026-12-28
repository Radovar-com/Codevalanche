import test from "node:test"
import assert from "node:assert/strict"
import {buildCodevalancheChromiumBundle, openCodevalancheChromiumBundle} from "../_helpers/codevalancheChromiumComponentBundle.mts"

test("a failed comparison deletion keeps both screenshots and lets the reader retry",async t=>{
  const script=await buildCodevalancheChromiumBundle({
    stubsByModule:{
      "lib/localization/codevalancheStudioLocalization":"exports.translateCodevalancheStudio=key=>key",
      "lib/client-runtime/codevalancheRouteRequest":"module.exports={}",
      "app/studio/_components/codevalancheVisualProofClient":"module.exports={}",
      "app/studio/_components/CodevalancheResponseTimelinePrimitives":`
        const React=require("react")
        exports.TimelineSurface="section"
        exports.IconButton=({label,onClick})=>React.createElement("button",{onClick},label)`,
      "components/ui/toast":"exports.showToast=value=>window.notices.push(value)",
      "components/ui/dialog":"exports.Dialog=()=>null",
    },
    entry:`
      import {createRoot} from "react-dom/client"
      import {CodevalancheVisualProofCard as Card} from "@/app/studio/_components/CodevalancheVisualProof"
      import {readVisualProof,saveVisualProof,visualProofKey} from "@/app/studio/_components/codevalancheVisualProofStore"
      const key=id=>visualProofKey("ws","chat",id)
      const image=id=>({key:key(id),workspaceId:"ws",conversationId:"chat",runId:id,status:"captured",
        dataBase64:"iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNkYAAAAAYAAjCB0C8AAAAASUVORK5CYII="})
      window.notices=[]
      window.states=async()=>Promise.all(["before","after"].map(async id=>(await readVisualProof(key(id))).status))
      async function start(){
        await saveVisualProof(image("before"))
        await saveVisualProof({...image("after"),previousKey:key("before")})
        const put=IDBObjectStore.prototype.put
        IDBObjectStore.prototype.put=function(record){
          const result=put.call(this,record)
          if(record.runId==="after"&&record.status==="deleted"){
            IDBObjectStore.prototype.put=put
            this.transaction.abort()
          }
          return result
        }
        createRoot(document.getElementById("root")).render(<Card workspaceId="ws" conversationId="chat" runId="after"/>)
        window.__ready=true
      }
      start()
    `,
  })
  const {page,errors}=await openCodevalancheChromiumBundle(t,script)
  const remove=page.getByRole("button",{name:"studio.visualProof.delete"})
  const images=page.locator("img")
  const states=()=>page.evaluate(()=>Reflect.get(window,"states")())
  await remove.click()
  await remove.waitFor()
  assert.deepEqual({states:await states(),images:await images.count(),notices:await page.evaluate(()=>Reflect.get(window,"notices"))},
    {states:["captured","captured"],images:2,notices:[]})
  const error=page.getByTestId("visual-proof-card").getByRole("alert")
  assert.equal(await error.count(),1)
  assert.match(await error.innerText(),/studio.visualProof.deleteFailed/)
  await error.getByRole("button",{name:"studio.core.dismiss"}).click()
  assert.equal(await error.count(),0)
  assert.equal(await images.count(),2)
  await remove.click()
  await images.first().waitFor({state:"detached"})
  assert.deepEqual(await states(),["deleted","deleted"])
  assert.deepEqual(errors,[])
})
