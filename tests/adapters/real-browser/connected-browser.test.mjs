import assert from "node:assert/strict"
import { test } from "node:test"
import { readFile } from "node:fs/promises"
import { resolve, join } from "node:path"
import { build } from "esbuild"
import { chromium } from "@playwright/test"
import postcss from "postcss"
import tailwind from "@tailwindcss/postcss"
import { getEnvironment } from "../../../lib/config/environment.ts"

test("Studio profile selection, progress, confirmation and Stop are bound to the conversation", async () => {
  const bundle = await build({
    stdin: { loader: "tsx", resolveDir: process.cwd(), contents: `
      import React from "react"
      import {createRoot} from "react-dom/client"
      import {CodevalancheConnectedBrowser} from "./app/studio/_components/CodevalancheConnectedBrowser"
      const root = createRoot(document.querySelector("main"))
      function App(){
        const [open, close] = React.useState(true)
        return <CodevalancheConnectedBrowser open={open} close={()=>close(false)} tenantId="tenant" userId="owner" workspaceId="ws" conversationId="chat" busy={false}/>
      }
      root.render(<App/>)` },
    bundle: true, write: false, minify: true, jsx: "automatic", platform:"browser",
    plugins: [{ name:"fixture-language", setup(builder){
      builder.onLoad({filter:/codevalancheStudioLocalization\.ts$/},async () => {
        const messages = JSON.parse(await readFile("lib/localization/texts/ro/studio.json","utf8"))
        const labels = Object.fromEntries(Object.entries(messages).filter(([k])=>k.startsWith("studio.connectedBrowser.") ||
          ["studio.core.runningStop","studio.core.close","studio.steps.kind.browser"].includes(k)))
        return {contents: "const labels = "+JSON.stringify(labels)+";export const translateCodevalancheStudio=(k,v)=>labels[k]?.replace('{id}',v?.id);export const useCodevalancheStudioLocalization=()=>({t:translateCodevalancheStudio})"}
      })
    }}],
    define: { "process.env.NODE_ENV": '"production"' },
  })
  const file = resolve("app/globals.css")
  const styles = await postcss([tailwind({optimize:false})]).process(
    (await readFile(file, "utf8")) + '\n@source "./studio/_components/CodevalancheConnectedBrowser.tsx";', {from:file})
  const browser = await chromium.launch({headless:true,timeout:90000})
  try {
    const page = await browser.newPage({viewport:{width:760,height:650},locale:"ro-RO"})
    page.setDefaultTimeout(60000)
    page.on("pageerror", e=>console.error(e.message))
    await page.setContent('<html lang="ro"><body><main style="width:520px;margin:100px auto"></main></body></html>')
    await page.addStyleTag({content:styles.css})
    await page.evaluate(()=>{
      window.calls = []
      let active = null
      window.manualStep = () => {active = {...active,login:true}}
      window.codevalancheDesktop = { realBrowserControl: async input=>{
        window.calls.push(input)
        if(input.op === "inspect")return { ok:true, profiles:[{browser:"chrome",profile:"3d02c717-test"}],
          browsers:[{browser:"chrome",detected:true,installed:true,diagnostic:null},{browser:"edge",detected:true,installed:false,diagnostic:"browser_host_missing"},
            {browser:"brave",detected:false,installed:false,diagnostic:"browser_not_found"}] }
        if(input.op === "start")active = {session:"session-a", profile:input.profile, ready:true, running:true,
          steps:[["tab_open","done"],["click","working"]],pending:true,login:false,imageId:null,image:null}
        if(input.op === "stop") active=null
        return structuredClone({ok:true,active})
      }}
    })
    await page.addScriptTag({content:bundle.outputFiles[0].text})
    const picker=page.getByTestId("connected-browser-picker")
    const use=picker.getByRole("button",{name:/use this profile|folosește profilul/i})
    await use.waitFor()
    await picker.getByText(/configurează pentru a instala|set up to register/i).waitFor()
    const before=await page.evaluate(()=>window.calls)
    assert(before.every(c=>["status","inspect"].includes(c.op)))
    await picker.getByRole("textbox").fill("Catalogue")
    await page.evaluate(() => Promise.all(document.getAnimations().map(anim => anim.finished)))
    if(getEnvironment().CV_BROWSER_PROOF) await page.screenshot({path:join(getEnvironment().CV_BROWSER_PROOF,"chat-picker.png")})
    await use.click()
    const strip=page.getByTestId("connected-browser-state")
    await strip.getByText(/check the extension|verifică extensia/i).waitFor()
    await strip.locator("summary").click()
    if(getEnvironment().CV_BROWSER_PROOF)await strip.screenshot({path:join(getEnvironment().CV_BROWSER_PROOF,"chat-stop.png")})
    await page.evaluate(()=>window.manualStep())
    await strip.getByText(/autentifică-te sau completează/i).waitFor()
    if(getEnvironment().CV_BROWSER_PROOF)await strip.screenshot({path:join(getEnvironment().CV_BROWSER_PROOF,"chat-login.png")})
    await strip.getByRole("button",{name:/stop|oprește/i}).click()
    await strip.getByText(/access ended|s-a încheiat/i).waitFor()
    await strip.locator("summary").waitFor()
    assert.deepEqual(await page.evaluate(()=>window.calls.filter(c=>!["status","inspect"].includes(c.op))),[
      {op:"start",subject:{tenantId:"tenant",userId:"owner"},workspaceId:"ws",conversationId:"chat",profile:"3d02c717-test",task:"Catalogue"},
      {op:"stop",subject:{tenantId:"tenant",userId:"owner"},workspaceId:"ws",conversationId:"chat",session:"session-a"}
    ])
  } finally { await browser.close() }
})
