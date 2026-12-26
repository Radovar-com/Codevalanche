import { getEnvironment } from "../../lib/config/environment.ts"
import assert from "node:assert/strict"
import test from "node:test"
import { chromium } from "@playwright/test"
import "../helpers/codevalancheLocalizationTestBundles.mts"
import { buildCodevalancheChromiumBundle, createCodevalancheStudioTranslatorStub, openCodevalancheChromiumBundle } from "../_helpers/codevalancheChromiumComponentBundle.mts"
import { motionRegressionCss } from "../_helpers/codevalancheMotionRegression.mts"
import { getCodevalancheLocaleBundle } from "../../lib/localization/codevalancheLocaleBundleRegistry.ts"
import { buildCodevalancheStudioDecisions } from "../../app/studio/_components/codevalancheStudioDecisionsModel.ts"
import { buildCodevalancheStudioTeam } from "../../app/studio/_components/codevalancheStudioTeamModel.ts"

// Mandate 2.2 (23 Dec 2026): the project panel at its widths, in both themes, at 200%, in a long language and right to left.

const at = "2026-12-22T10:00:00Z"
const long = "Verifică pornirea pe Linux după ultima schimbare a fișierelor de configurare, inclusiv traducerile"
const task = (id: string, title: string, more: object) => ({ assignmentId: id, conversationId: `chat-${id}`, title, state: "running", updatedAt: at, modelId: "codex:gpt", ownerStatus: { group: "working" }, ...more })
const tasks = [
  task("a", "Ce variantă păstrăm?", { ownerStatus: { group: "needs_owner", ownerNeed: "accept_or_send_back" }, state: "reported", check: { outcome: "unable" } }),
  task("b", long, { ownerStatus: { group: "needs_owner", ownerNeed: "accept_or_send_back" }, state: "reported", check: { outcome: "unable" } }),
  task("c", "Import", { steps: [1, 2, 3, 4, 5].map(n => ({ title: "s", done: n < 4 })) }),
  task("d", "Git", { state: "queued", queueReason: "waiting_dependency", after: [{ title: long }] }),
  task("e", "Pornirea pe Windows", { state: "verified", ownerStatus: { group: "can_close" } }),
] as never[]
const conversations = [{ id: "coord", title: "Coordinator" }, ...(tasks as any[]).map(item => ({ id: item.conversationId, title: item.title }))]
const running = [{ runId: "r", workspaceId: "w1", conversationId: "chat-c", needsAttention: null, attentionId: null, liveness: "live", startedAt: at, currentStepTitle: "npm run build -- --verbose --with-a-long-command-line", lastTs: at }] as never[]
const overview = { tasks, coordinatorConversationId: "coord" } as never
const view = buildCodevalancheStudioDecisions({ workspaceId: "w1", conversations, running, projections: new Map(), tasks, overview } as never)
const team = buildCodevalancheStudioTeam({ workspaceId: "w1", overview, view, running, titles: new Map(conversations.map(row => [row.id, row.title])), coordinatorTitle: "Coordinator" } as never)

const CASES = [
  { name: "ro-light-wide", tag: "ro", theme: "light", width: 600, zoom: 1 },
  { name: "de-dark-narrow", tag: "de", theme: "dark", width: 340, zoom: 1 },
  { name: "ar-dark-rtl", tag: "ar", theme: "dark", width: 420, zoom: 1, direction: "rtl" },
  { name: "ro-dark-125", tag: "ro", theme: "dark", width: 525, zoom: 1.25 },
  { name: "ar-light-rtl-150", tag: "ar", theme: "light", width: 630, zoom: 1.5, direction: "rtl" },
  { name: "de-dark-200", tag: "de", theme: "dark", width: 720, zoom: 2 },
  { name: "en-light-200", tag: "en", theme: "light", width: 720, zoom: 2 },
] as const

test("the project panel fits: nothing runs over its edge, every control keeps a name, in seven hard settings", async t => {
  const browser = await chromium.launch({ headless: true, args: ["--disable-gpu"] })
  t.after(() => browser.close())
  const css = await motionRegressionCss(), folder = getEnvironment().CODEVALANCHE_FITS_PICTURES
  for (const item of CASES) await t.test(item.name, async inner => {
    const script = await buildCodevalancheChromiumBundle({
      stubsBySpec: { "next/dynamic": "exports.__esModule=true;exports.default=()=>()=>null" },
      stubsByModule: {
        "lib/localization/codevalancheStudioLocalization": createCodevalancheStudioTranslatorStub(getCodevalancheLocaleBundle(item.tag)!.messages as never, item.tag),
        "app/studio/_components/codevalancheStudioTeamContext": `exports.useCodevalancheStudioTeam=()=>({team:${JSON.stringify(team)},failed:false,staleSinceMs:null,retry(){}})`,
      },
      entry: `
        import React from 'react';import {createRoot} from 'react-dom/client';
        import {CodevalancheStudioCoordinatorContext as Context} from '@/app/studio/_components/codevalancheStudioCoordinatorContext';
        import {CodevalancheStudioProjectPanel as Panel} from '@/app/studio/_components/CodevalancheStudioProjectPanel';
        import {setCodevalancheAppearancePreference as theme} from '@/lib/ui/codevalancheAppearanceRuntime.ts';window.__theme=theme;
        window.fetch=async()=>Response.json({ok:false,error:"settings_unavailable"},{status:503});
        createRoot(document.getElementById('root')).render(<Context.Provider value={{workspaceId:'w1',conversationId:'coord',overview:{tasks:[]},refresh(){},openThread(){}}}>
          <div style={{height:'${100 / item.zoom}vh',display:'flex',flexDirection:'column',zoom:${item.zoom}}}><Panel controls={null} results={null}/></div></Context.Provider>);window.__ready=true;`,
    })
    const { page, errors } = await openCodevalancheChromiumBundle(inner, script, { browser, language: item.tag, viewport: { width: item.width, height: 760 }, initialCss: css,
      ...("direction" in item ? { direction: item.direction } : {}) })
    page.setDefaultTimeout(8_000)
    await page.locator("[data-team-row]").first().waitFor()
    assert.equal(await page.locator("[data-team-row]").count(), 5)
    // The app's own start puts its defaults on the page; the case's theme and direction come after it, as a settings change does.
    await page.evaluate(([dark, direction]) => {
      ;(window as any).__theme(dark ? "dark" : "light")
      document.documentElement.dir = direction as string
    }, [item.theme === "dark", "direction" in item ? item.direction : "ltr"])
    await page.waitForFunction(dark => (Number(/\d+/u.exec(getComputedStyle(document.querySelector("[data-team-row]")!).color)![0]) > 128) === dark, item.theme === "dark")
    const hint = await page.evaluate(() => {
      const words = document.createElement("canvas").getContext("2d")!, input = document.querySelector<HTMLInputElement>('[data-testid="project-panel"] input')!, style = getComputedStyle(input)
      words.font = `${style.fontSize} ${style.fontFamily}`
      return { needs: Math.ceil(words.measureText(input.placeholder).width), has: input.clientWidth - parseFloat(style.paddingLeft) - parseFloat(style.paddingRight) }
    })
    assert.ok(hint.needs <= hint.has, `the search hint is whole: ${JSON.stringify(hint)}`)
    const found = await page.evaluate(() => {
      const panel = document.querySelector('[data-testid="project-panel"]')!.getBoundingClientRect(), over: string[] = [], nameless: string[] = [], small: string[] = []
      for (const node of document.querySelectorAll<HTMLElement>('[data-testid="project-panel"] a, [data-testid="project-panel"] button, [data-testid="project-panel"] input, [data-testid="project-panel"] [role="tab"]')) {
        const box = node.getBoundingClientRect()
        if (!box.width) continue
        if (box.left < panel.left - 1 || box.right > panel.right + 1) over.push(`${node.tagName} ${node.innerText || node.getAttribute("aria-label")} ${Math.round(box.left)}..${Math.round(box.right)}`)
        if (!(node.innerText?.trim() || node.getAttribute("aria-label") || node.getAttribute("title") || node.getAttribute("placeholder"))) nameless.push(node.outerHTML.slice(0, 160))
      }
      for (const row of document.querySelectorAll<HTMLElement>("[data-team-row]")) if (row.getBoundingClientRect().height < 40) small.push(row.innerText)
      return { page: document.documentElement.scrollWidth - document.documentElement.clientWidth, over, nameless, small }
    })
    // F01-28, F01-29: what the owner has to decide is read whole; a row reached from the keyboard shows its full time.
    const cut = await page.evaluate(() => [...document.querySelectorAll<HTMLElement>('[data-testid="team-section-decide"] [data-team-row] > span > span:last-child')]
      .filter(words => words.scrollWidth > words.clientWidth || getComputedStyle(words).whiteSpace === "nowrap").map(words => words.innerText))
    assert.deepEqual(cut, [])
    const time = page.locator("[data-team-row] time").first(), short = await time.innerText()
    await page.locator('[data-testid="project-panel"] input').focus()
    for (let step = 0; step < 6 && !await page.evaluate(() => document.activeElement?.matches("[data-team-row]")); step++) await page.keyboard.press("Tab")
    const full = await time.innerText()
    assert.ok(full !== short && /2026|٢٠٢٦/u.test(full), `${short} / ${full}`)
    assert.ok(await page.evaluate(() => { const time = document.querySelector("[data-team-row] time")!, row = time.closest("a")!.getBoundingClientRect(), box = time.getBoundingClientRect(); return box.left >= row.left - 1 && box.right <= row.right + 1 }), "inside its row")
    if (folder) await page.screenshot({ path: `${folder}/panou-${item.name}.png` })
    // F01-68: the filter opens inside the window and every choice of it can be reached, the agents at its end included.
    await page.getByTestId("team-filter").click()
    const menu = page.getByTestId("team-filter-menu"), last = menu.getByRole("menuitemradio").last()
    await last.scrollIntoViewIfNeeded()
    const box = (await menu.boundingBox())!, choice = (await last.boundingBox())!
    assert.ok(box.x >= 0 && box.x + box.width <= item.width && box.y >= 0 && box.y + box.height <= 760, `the menu is in the window: ${JSON.stringify(box)}`)
    assert.ok(choice.y >= box.y - 1 && choice.y + choice.height <= box.y + box.height + 1, "its last choice is in view")
    assert.equal(await menu.evaluate((node: HTMLElement) => node.scrollWidth - node.clientWidth), 0, "a long title does not widen it")
    if (folder) await page.screenshot({ path: `${folder}/filtru-${item.name}.png` })
    await page.keyboard.press("Escape")
    assert.deepEqual(found, { page: 0, over: [], nameless: [], small: [] })
    assert.deepEqual(errors, [])
  })
})
