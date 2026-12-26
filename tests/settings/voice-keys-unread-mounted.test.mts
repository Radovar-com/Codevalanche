// Settings > Voice offers the key of the chosen cloud destination. The engine lists the saved keys from the encrypted
// store and answers {ok:false,error:"secret_store_read_failed"} when the file cannot be read (security_state.rs
// `list_secrets`, secrets_store.rs `read_store`); a missing file is {ok:true,secrets:[]}. The real section is mounted;
// only the desktop bridge and window.fetch are replaced.
import assert from "node:assert/strict"
import test from "node:test"
import { buildCodevalancheChromiumBundle, openCodevalancheChromiumBundle } from "../_helpers/codevalancheChromiumComponentBundle.mts"

const script = buildCodevalancheChromiumBundle({ entry: `
  import React from "react"
  import {createRoot} from "react-dom/client"
  import {CodevalancheDesktopSettingsVoiceSection} from "@/app/studio/settings/_components/CodevalancheDesktopSettingsVoiceSection"
  import {CodevalancheDesktopSettingsSectionActivityProvider as Active} from "@/app/studio/settings/_components/codevalancheDesktopSettingsSectionActivity"
  import {createDefaultCodevalancheDesktopVoiceSettings} from "@/lib/desktop/voice/codevalancheDesktopVoiceSettings"
  const saved={ok:true,secrets:[{providerId:"groq",envVar:"GROQ_API_KEY",ref:{uri:"codevalanche-secret://groq",backend:"encrypted_local"},createdAt:null}]}
  window.__answers={unread:{ok:false,error:"secret_store_read_failed"},saved,none:{ok:true,secrets:[]}}
  window.fetch=async()=>new Response("{}",{status:503,headers:{"content-type":"application/json"}})
  window.__mount=mode=>{
    window.__mode=mode
    window.codevalancheDesktop={capabilities:{secureSecrets:true},secrets:{set:async()=>({ok:true}),delete:async()=>({ok:true}),list:async()=>window.__answers[window.__mode]}}
    createRoot(document.getElementById("root")).render(<Active active><CodevalancheDesktopSettingsVoiceSection
      voiceSettings={{...createDefaultCodevalancheDesktopVoiceSettings(),route:"groq"}} canSaveVoiceSettings onVoiceSettingsChange={()=>{}}/></Active>)
  }
  window.__ready=true
` })

test("keys that could not be read are not shown as no key saved", async t => {
  const { page } = await openCodevalancheChromiumBundle(t, await script, {})
  page.setDefaultTimeout(8000)
  await page.evaluate(`window.__mount("unread")`)
  await page.getByTestId("codevalanche-voice-route-hint").waitFor()
  const key = page.getByTestId("codevalanche-voice-key-groq")
  const unread = page.getByTestId("codevalanche-voice-keys-unread")
  await key.or(unread).first().waitFor()
  assert.equal(await key.count(), 0, "no offer to add a key that may already be saved")
  await page.evaluate(`window.__mode="saved"`)
  await unread.getByRole("button", { name: "Retry" }).click()
  await key.waitFor()
  assert.equal(await key.textContent(), "Manage key…")
  assert.equal(await unread.count(), 0)
})

test("a PC with no saved key still offers to add one", async t => {
  const { page } = await openCodevalancheChromiumBundle(t, await script, {})
  page.setDefaultTimeout(8000)
  await page.evaluate(`window.__mount("none")`)
  await page.getByTestId("codevalanche-voice-key-groq").waitFor()
  assert.equal(await page.getByTestId("codevalanche-voice-key-groq").textContent(), "Add key…")
})
