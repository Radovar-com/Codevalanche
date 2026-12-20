import assert from "node:assert/strict"
import test from "node:test"
import { chromium, type Locator } from "@playwright/test"
import { buildCodevalancheChromiumBundle, CODEVALANCHE_ENGLISH_STUDIO_TRANSLATOR_STUB, CODEVALANCHE_ROMANIAN_STUDIO_TRANSLATOR_STUB } from "../_helpers/codevalancheChromiumComponentBundle.mts"
import { motionRegressionCss } from "../_helpers/codevalancheMotionRegression.mts"
import { panelEntrySource } from "../_helpers/repair-r09/L2/_harness/panelEntry.mts"

// Mount the same panel and approval portal as Studio. Only the host data and callbacks are synthetic.
const panel = `
  const React = require("react")
  const { TooltipProvider } = require("@/components/ui/tooltip")
  const { AgentChatBlockingSlotProvider } = require("@/app/studio/_components/containers/agentChatBlockingSlot")
  const { CodevalancheStudioChatPanel } = require("@/app/studio/_components/CodevalancheStudioChatPanel")
  const nl = String.fromCharCode(10), fence = String.fromCharCode(96).repeat(3)
  const ro = document.documentElement.lang === "ro"
  const sentence = ro ? "Verifică rezultatul. " : "Check the result. "
  const longAnswer = ["BEGIN", sentence.repeat(160), fence + "ts",
    "const example = '" + "value".repeat(90) + "CODE_END'", fence, sentence.repeat(160), "END"].join(nl + nl)
  const conversation = {id:"conv-B", workspaceId:"ws", entries:Array.from({ length:160 }, (_, i) => ({
    id:"entry-"+String(i).padStart(3,"0"), kind:i%2 ? "agent" : "user", title:i%2 ? "Assistant" : "You",
    body:i===159 ? longAnswer : (ro ? "Mesaj " : "Message ") + i, createdAt:new Date(Date.UTC(2026,9,1)+i*1000).toISOString(),
    relatedId:null, status:"success", changedPaths:[], changedFiles:[], changedFileDiffs:[], coordinationFileDiffs:[],
  })) }
  const projection = {
    runId:"run_16", status:"waiting_approval", summary:"", childActivities:[], pendingRemoteApproval:null,
    pendingUserQuestion:null, recovery:null, pendingApproval:{approvalId:"request-16", scope:"terminal.exec",
      commandPreview:"npm test -- " + Array.from({length:32},(_,i)=>"tests/chat/example-"+i+".test.mts").join(" "),
      cwd:"C:/fixture", timeoutMs:null},
  }
  const {createInitialStudioChatPlanState} = require("@/app/studio/_state/studioReducer")
  const {readCodevalancheStudioNativePermissionCatalog} = require("@/app/studio/_components/codevalancheStudioNativePermissionModel")
  const catalog = readCodevalancheStudioNativePermissionCatalog({
    ok: true, harnessId: "codex", providerSupported: true,
    profiles: [":read-only", ":workspace"].map(id => ({ id, description: null, allowed: true }))
  })
  window.stops = 0
  window.denials = []
  exports.CodevalancheStudioChatPanel = props => React.createElement(TooltipProvider,null,
    React.createElement(AgentChatBlockingSlotProvider,null,React.createElement(CodevalancheStudioChatPanel,{
      ...props, conversation, runPlan: createInitialStudioChatPlanState(),
      selectedChatModel: {
        ...props.selectedChatModel, harnessAvailability: [{ harnessId: "codex", executable: true, reason: null }]
      },
      nativePermissionCatalog:catalog, nativePermissionDiscoveryStatus:"ready",
      nativePermission:{contractId:"codex",value:":read-only",native:{permissions:":read-only"}},
      desktopAgentProjection:props.isRunningAgent ? projection : null,
      onStopAgentRun:()=>{ window.stops++ }, onDenyDesktopAgentApproval:id=>window.denials.push(id),
    })))
`

async function bundle(language: string) {
  return buildCodevalancheChromiumBundle({
    entry: panelEntrySource({initialConversation:"conv-B"}),
    stubsBySpec: {
      panel,
      "next/dynamic": `const React=require("react"); module.exports = load => {
        const View=React.lazy(()=>load().then(value=>({default:value.default || value})))
        return props=>React.createElement(React.Suspense,{fallback:null},React.createElement(View,props))
      }`,
      "next/navigation":"exports.useRouter=()=>({push(){}});exports.usePathname=()=>'/studio';exports.useSearchParams=()=>new URLSearchParams();",
      "next/link":"module.exports=props=>require('react').createElement('a',props);",
      "mermaid":"exports.__esModule=true;exports.default={initialize(){},render(){throw Error('no diagrams')}};",
    },
    stubsByModule:{
      "lib/localization/codevalancheStudioLocalization": (language==="ro" ? CODEVALANCHE_ROMANIAN_STUDIO_TRANSLATOR_STUB : CODEVALANCHE_ENGLISH_STUDIO_TRANSLATOR_STUB) +
        'translator.has = key => COPY[key] !== undefined;',
    }
  })
}

interface Fixture extends Window {
  __panel: {
    read(): { runs: Array<{ prompt: string }>, errors: string[] }
    setRunning(value: boolean): void
  }
  stops: number
  denials: string[]
}

async function reachable(locator: Locator) {
  return locator.evaluate(element => {
    const { top, bottom, left, right } = element.getBoundingClientRect()
    return top >= 0 && bottom <= innerHeight && left >= 0 && right <= innerWidth &&
      element.contains(document.elementFromPoint((left + right) / 2, (top + bottom) / 2))
  })
}

test("Long conversation with terminal approval on a scaled laptop screen", async t => {
  const css = await motionRegressionCss()
  const browser = await chromium.launch()
  t.after(() => browser.close())
  for (const language of ["en", "ro"]) {
    const script = await bundle(language)
    for (const scale of [1, 1.25, 1.5, 2]) {
      await t.test(language + " " + scale * 100 + "%", async scenario => {
        const viewport = { width: Math.round(1366 / scale), height: Math.round(768 / scale) }
        const page = await browser.newPage({ viewport, deviceScaleFactor: scale })
        scenario.after(() => page.close())
        page.setDefaultTimeout(5000)
        const errors: string[] = []
        page.on("pageerror", error => errors.push(error.message))
        await page.route("**/*", route => route.request().isNavigationRequest()
          ? route.fulfill({ contentType: "text/html", body: `<!doctype html><html lang="${language}"><body><div id="root" data-studio-viewport style="height:100vh"></div></body></html>` })
          : route.fulfill({ json: { ok: true, settings: {}, actions: [], available: [] } }))
        await page.goto("https://scale.test/")
        await page.addStyleTag({ content: css })
        await page.addScriptTag({ content: script })

        const editor = page.locator("form textarea").first()
        const send = page.locator("form button[type=submit]").first()
        const prompt = language === "ro" ? "Verifică testele" : "Check the tests"
        await editor.fill(prompt)
        assert.ok(await reachable(send))
        await send.click()
        const submitted = await page.evaluate(() => (window as unknown as Fixture).__panel.read())
        assert.deepEqual(submitted.errors, [])
        assert.deepEqual(submitted.runs.map(run => run.prompt), [prompt])
        await editor.fill("")
        await page.evaluate(() => (window as unknown as Fixture).__panel.setRunning(true))

        const command = page.locator(".cv-decision-code")
        const deny = page.getByTestId("playlist-approval-deny-once")
        const stop = page.locator("button").filter({ has: page.getByTestId("composer-stop-mark") })
        const answer = page.locator('[data-message-id="entry-159"]')
        const code = answer.locator("code.cv-agent-code")
        await command.waitFor()
        await stop.waitFor()
        await code.waitFor({ state: "attached" })
        // Measure before clicking or scrolling could bring a clipped button into view.
        const geometry = await page.evaluate(() => {
          const slot = document.querySelector("[data-codevalanche-composer-blocking-slot]")!
          const form = document.querySelector("form")!
          const transcript = document.querySelector(".no-scrollbar.overflow-auto")!
          return { transcript: slot.getBoundingClientRect().top - transcript.getBoundingClientRect().top,
            approval: slot.clientHeight, formBottom: form.getBoundingClientRect().bottom,
            wide: transcript.scrollWidth > transcript.clientWidth || document.documentElement.scrollWidth > innerWidth }
        })
        scenario.diagnostic(JSON.stringify({ viewport, ...geometry, stop: await reachable(stop), deny: await reachable(deny) }))
        if (process.env.CODEVALANCHE_LAYOUT_PROBE) await page.screenshot({ path: process.env.CODEVALANCHE_LAYOUT_PROBE + "/" + language + "-" + scale + ".png" })
        assert.ok(geometry.formBottom <= viewport.height)
        assert.ok(geometry.transcript >= 3 * 22, "room for three lines of the response")
        assert.equal(geometry.wide, false)
        assert.ok(await reachable(stop))
        assert.ok(await reachable(deny))
        assert.ok(await reachable(page.getByTestId("playlist-approval-allow-once")))

        for (const marker of ["BEGIN", "END"]) {
          const paragraph = answer.getByText(marker, { exact: true })
          await paragraph.evaluate(el => el.scrollIntoView({ block: "center", behavior: "instant" }))
          assert.ok(await reachable(paragraph), marker)
        }
        await code.evaluate(el => el.scrollIntoView({ block: "center", behavior: "instant" }))
        assert.ok(await code.evaluate(el => {
          const box = el.getBoundingClientRect()
          return el.contains(document.elementFromPoint(box.x + box.width / 2, box.y + box.height / 2))
        }))
        assert.match(await code.innerText(), /CODE_END/)
        assert.ok(await code.evaluate(element => {
          element.scrollLeft = element.scrollWidth
          return element.scrollLeft > 0 && element.scrollLeft + element.clientWidth >= element.scrollWidth - 1
        }))
        assert.match(await command.innerText(), /example-31\.test\.mts$/)
        const scrollable = await command.evaluate(el => el.scrollHeight > el.clientHeight)
        if (scale === 1) assert.equal(scrollable, false, "the whole command already fits at 100%")
        if (scrollable) {
          await command.press("End")
          await page.waitForFunction(() => {
            const el = document.querySelector(".cv-decision-code")!
            return el.scrollTop + el.clientHeight >= el.scrollHeight - 1
          })
        }
        assert.ok(await reachable(command))
        assert.ok(await reachable(stop))
        if (process.env.CODEVALANCHE_LAYOUT_PROBE) await page.screenshot({ path: process.env.CODEVALANCHE_LAYOUT_PROBE + "/code-" + language + "-" + scale + ".png" })
        const followUp = language === "ro" ? "Rezultatul complet" : "Full result"
        await editor.fill(followUp)
        assert.ok(await reachable(send))
        await send.click()
        const running = await page.evaluate(() => (window as unknown as Fixture).__panel.read())
        assert.deepEqual(running.errors, [])
        assert.deepEqual(running.runs.map(run => run.prompt), [prompt, followUp])
        await editor.fill("")
        assert.ok(await reachable(stop))
        await deny.click()
        await stop.click()
        const actions = await page.evaluate(() => {
          const { denials, stops } = window as unknown as Fixture
          return { denials, stops }
        })
        assert.deepEqual(actions, { denials: ["request-16"], stops: 1 })
        assert.deepEqual(errors, [])
      })
    }
  }
})
