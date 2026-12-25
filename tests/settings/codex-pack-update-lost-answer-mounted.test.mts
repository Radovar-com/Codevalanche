// "Update now" for Codex is one POST to /api/codevalanche-desktop/runtime-packs that answers when the pack is active
// or refused (codevalanche-ai-connections/src/local_ai/runtime_packs.rs, `handle`). Nothing else reports on it, so an
// answer lost on the way (the engine restarted, the PC slept) must end the wait. The real line is mounted; only its
// fetch is replaced.
import assert from "node:assert/strict"
import test from "node:test"
import { buildCodevalancheChromiumBundle, openCodevalancheChromiumBundle } from "../_helpers/codevalancheChromiumComponentBundle.mts"

const script = buildCodevalancheChromiumBundle({ entry: `
  import React from "react"
  import {createRoot} from "react-dom/client"
  import {AiConnectionCliLine} from "@/app/studio/settings/_components/AiConnectionCliLine"
  import {buildCodevalancheDesktopCliUnavailableUpdateRoute} from "@/lib/desktop/codevalancheDesktopCliQualification"
  const pageFetch=window.fetch.bind(window)
  window.fetch=(url,init)=>String(url).includes("/api/codevalanche-desktop/settings")?Promise.resolve(Response.json({ok:true,settings:{}})):pageFetch(url,init)
  window.codevalancheDesktop={cliUpdates:{getState:async()=>null}}
  const cli=version=>({cliId:"codex",label:"Codex",state:"ready",compatibility:{kind:"not_asserted"},readiness:{kind:"none",detail:"fixture"},remediation:null,
    detectedVersion:version,executablePath:"C:/fixture/codex.exe",installableNewer:version==="0.1.0",updateRunnable:true,
    updateRoute:buildCodevalancheDesktopCliUnavailableUpdateRoute({cliId:"codex",executablePath:"C:/fixture/codex.exe",detectedVersion:version,reason:"no_verified_update_authority",detail:"fixture"})})
  window.posts=[]
  const read=async(url,init)=>{
    window.posts.push(JSON.parse(init.body))
    if(window.mode==="lost")throw new TypeError("Failed to fetch")
    if(window.mode==="busy")return Response.json({ok:false,statusCode:503,packId:"codex-cli-win32-x64",error:"runtime_pack_busy",message:"Another runtime-pack operation is in progress."},{status:503})
    window.installed="0.2.0"
    return Response.json({ok:true,statusCode:200,packId:"codex-cli-win32-x64",payloadRoot:"C:/fixture",message:"verified"})
  }
  window.installed="0.1.0"
  window.rereads=0
  function App(){const[version,setVersion]=React.useState("0.1.0");return <AiConnectionCliLine cli={cli(version)} automaticCliUpdates={false} fetchImpl={read}
    onChanged={async()=>{window.rereads+=1;setVersion(window.installed)}}/>}
  createRoot(document.getElementById("root")).render(<App/>)
  window.__ready=true
` })

test("a Codex update whose answer is lost ends, reads the version again and can be retried", async t => {
  const { page, errors } = await openCodevalancheChromiumBundle(t, await script, {})
  page.setDefaultTimeout(5000)
  const line = page.getByTestId("ai-connection-cli-line")
  const update = page.getByTestId("ai-connection-cli-update")
  await page.evaluate("window.mode='lost'")
  await update.click()
  await line.getByText("The action could not be completed. Try again from this connection.").waitFor()
  await page.waitForFunction("window.rereads===1")

  // Still running in the engine: the second try is refused there, never started twice.
  await page.evaluate("window.mode='busy'")
  await update.click()
  await page.waitForFunction("window.posts.length===2")
  await line.getByText("The action could not be completed. Try again from this connection.").waitFor()

  await page.evaluate("window.mode='good'")
  await update.click()
  await line.getByText(/0\.2\.0/).waitFor()
  assert.doesNotMatch(await line.innerText(), /could not be completed|being reconciled/)
  assert.deepEqual(errors, [])
})
