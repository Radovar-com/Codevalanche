import { getEnvironment } from "../../lib/config/environment.ts"
import assert from "node:assert/strict"
import test from "node:test"
import { chromium } from "@playwright/test"
import { buildCodevalancheChromiumBundle, createCodevalancheStudioTranslatorStub, openCodevalancheChromiumBundle } from "../_helpers/codevalancheChromiumComponentBundle.mts"
import { motionRegressionCss } from "../_helpers/codevalancheMotionRegression.mts"
import { CODEVALANCHE_LOCALE_BUNDLE_EN, CODEVALANCHE_SETTINGS_MESSAGES_AR } from "../helpers/localizedTexts.mts"

const shots = getEnvironment().ASTRA_IMPORT_SHOTS
const candidates = [
  {sourceId:"claude-code",title:"Hărta pentru telefon",externalId:"A123",sourcePath:"D:/Notes/map.jsonl",updatedAt:"2026-11-12T12:00:00Z",preview:"a".repeat(64)},
  {sourceId:"codex",title:"News",externalId:"B456",sourcePath:"D:/Archive/report.jsonl",updatedAt:null,preview:"b".repeat(64)},
]

test("search local import metadata and import just the chosen preview", async t => {
  const browser = await chromium.launch({headless:true})
  t.after(()=>browser.close())
  const css = await motionRegressionCss()
  for (const [language,direction,theme] of [["en","ltr","light"],["en","ltr","dark"],["ar","rtl","dark"]] as const) {
    await t.test(language + " " + theme, async sub => {
      const copy = {...CODEVALANCHE_LOCALE_BUNDLE_EN.messages,
        "settings.import.searchConversations":"Search by title, ID or file path",
        "settings.import.searchTitle":"Import conversations",
        "settings.import.showMore":"Show more",
        ...(language === "ar" ? CODEVALANCHE_SETTINGS_MESSAGES_AR : {})}
      const script = await buildCodevalancheChromiumBundle({
        stubsBySpec:{"next/navigation":"exports.useRouter=()=>({})"},
        stubsByModule:{
          "lib/localization/codevalancheLocalizationRuntime":createCodevalancheStudioTranslatorStub(copy, language) + `
            exports.getCodevalancheLocalizationSnapshot = exports.getCodevalancheLocalizationServerSnapshot =
              () => ({ translator, presentation: {locale:"${language}",timeFormat:"24-hour",timeZone:"UTC"} })
            exports.useCodevalancheTextDirection = exports.readCodevalancheTextDirection = () => "${direction}"`,
        },
        entry:`import React from "react"
          import {createRoot} from "react-dom/client"
          import {CodevalancheDesktopImportSection} from "@/app/studio/settings/_components/CodevalancheDesktopImportSection"
          import {setCodevalancheAppearancePreference} from "@/lib/ui/codevalancheAppearanceRuntime"
          setCodevalancheAppearancePreference("${theme}")
          const root = createRoot(document.getElementById("root"))
          window.renderImport = allowed => root.render(<main className="p-5">
            <CodevalancheDesktopImportSection canManage={allowed} />
          </main>)
          window.renderImport(true)
          window.__ready = true`,
      })
      const page = await browser.newPage()
      sub.after(()=>page.close())
      page.setDefaultTimeout(5000)
      const writes:unknown[] = []
      let reads = 0
      await page.route("**/import/**",async route=>{
        const request = route.request()
        const url = new URL(request.url())
        if (url.pathname.endsWith("/status")) return route.fulfill({json:{ok:true,autosync:{enabled:false},sources:{},history:[]}})
        if (url.pathname.endsWith("/sources")) {
          if (url.search === "?apps=conversations") {
            reads++
            return route.fulfill({json:{ok:true,conversations:candidates}})
          }
          return route.fulfill({json:{ok:true,sources:candidates.map(row=>({sourceId:row.sourceId,label:row.sourceId==="codex"?"Codex":"Claude Code",installed:true,available:true,conversationCount:1}))}})
        }
        assert.equal(url.search,"?single=1")
        writes.push(request.postDataJSON())
        return route.fulfill({json:writes.length===1 ? {ok:false} : {ok:true,runs:[{id:"run",sourceId:"codex",mode:"manual",conversationsImported:1,messagesImported:2}]}})
      })
      const {errors} = await openCodevalancheChromiumBundle(sub,script,{page,language,direction,theme,initialCss:css})
      const search = page.getByRole("searchbox")
      const capture = async (label:string) => {
        if (!shots) return
        for (const width of [944,390]) {
          await page.setViewportSize({width,height:580})
          await page.screenshot({path:shots+"/"+label+"-"+language+"-"+theme+"-"+width+".png"})
          assert.ok(await page.evaluate(()=>document.documentElement.scrollWidth<=window.innerWidth))
        }
      }
      await page.getByRole("switch").waitFor()
      if (!await search.count()) await capture("before")
      assert.equal(await search.count(),1,"a person can search conversations, not only import an entire app")
      assert.equal(reads,0)
      await search.fill(" harta ")
      const title = page.getByText(candidates[0]!.title,{exact:true})
      await title.waitFor()
      assert.equal(await page.getByText("News",{exact:true}).count(),0)
      await capture("after")
      await search.fill("a123")
      await title.waitFor()
      await search.fill("unknown")
      await page.getByText(copy["settings.import.noConversationsFound"],{exact:true}).waitFor()
      await search.fill("D:\\ARCHIVE\\report")
      const news = page.getByText("News",{exact:true})
      await news.waitFor()
      assert.equal(await title.count(),0)
      assert.equal(reads,1)
      assert.deepEqual(writes,[])
      const button = page.getByRole("button",{name:copy["common.import"],exact:true})
      assert.equal(await button.count(),1)
      await button.click()
      await page.getByRole("alert").waitFor()
      await button.click()
      await page.getByText(copy["settings.import.imported"],{exact:true}).waitFor()
      const selection = {sourceId:"single",selection:{sourceId:"codex",preview:candidates[1]!.preview}}
      assert.deepEqual(writes,[selection,selection])
      await search.fill("")
      await page.getByRole("switch").waitFor()
      await page.evaluate(()=>Reflect.get(window,"renderImport")(false))
      await search.waitFor({state:"hidden"})
      assert.deepEqual(errors,[])
    })
  }
})
