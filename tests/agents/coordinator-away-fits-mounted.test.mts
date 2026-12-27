import assert from "node:assert/strict"
import test from "node:test"
import { chromium } from "@playwright/test"
import "../helpers/codevalancheLocalizationTestBundles.mts"
import { buildCodevalancheChromiumBundle, createCodevalancheStudioTranslatorStub, openCodevalancheChromiumBundle } from "../_helpers/codevalancheChromiumComponentBundle.mts"
import { motionRegressionCss } from "../_helpers/codevalancheMotionRegression.mts"
import { getCodevalancheLocaleBundle } from "../../lib/localization/codevalancheLocaleBundleRegistry.ts"

// N37 (23 Dec 2026): long titles in the return line stay inside it and clear of its close button.
const long = "Verifică pornirea pe Linux după ultima schimbare a fișierelor de configurare, inclusiv traducerile și instalatorul pentru toate platformele, apoi scrie raportul"
const path = "packages/codevalanche-desktop/configuration/localization/bundles/generated/coordinatorAwayLineTranslations.generated.ts/".repeat(2)
const worker = (id: string, title: string) => ({ identity: `worker:${id}`, kind: "working", agentId: id, title, attempt: 1, state: { attempt: 1 } })
const overview = { coordinatorConversationId: "coord", threads: [], tasks: [], ownerDecisions: { open: 0, items: [] },
  missionResult: { workers: [] }, visit: { since: { atMs: Date.UTC(2026, 11, 22, 10) }, changes: [worker("a", long), worker("b", path), worker("c", long), worker("d", long)] } }
const CASES = [
  { name: "1024", tag: "ro", width: 1024, column: 460, zoom: 1, direction: "ltr" },
  { name: "1024 at 200%", tag: "en", width: 1024, column: 1024, zoom: 2, direction: "ltr" },
  { name: "1024 right to left", tag: "ar", width: 1024, column: 460, zoom: 1, direction: "rtl" },
  { name: "right to left at 200%", tag: "ar", width: 1024, column: 720, zoom: 2, direction: "rtl" },
] as const

test("the return line wraps a long title and never runs under its close button", async t => {
  const browser = await chromium.launch({ headless: true, args: ["--disable-gpu"] })
  t.after(() => browser.close())
  const css = await motionRegressionCss()
  for (const item of CASES) await t.test(item.name, async inner => {
    const { page, errors } = await openCodevalancheChromiumBundle(inner, await buildCodevalancheChromiumBundle({
      stubsByModule: {
        "lib/localization/codevalancheStudioLocalization": createCodevalancheStudioTranslatorStub(getCodevalancheLocaleBundle(item.tag)!.messages as never, item.tag),
        "app/studio/_components/codevalancheStudioCoordinatorContext": "exports.useCodevalancheStudioCoordinator=()=>window.__surface",
      },
      entry: `
        import React from 'react';import {createRoot} from 'react-dom/client';
        import {CodevalancheStudioCoordinatorAwayLine as Line} from '@/app/studio/_components/CodevalancheStudioCoordinatorAwayLine';
        const view=${JSON.stringify(overview)};window.__surface={workspaceId:'w1',conversationId:'coord',overview:view,openThread(){return true}};
        window.fetch=async()=>Response.json({ok:true,view});
        createRoot(document.getElementById('root')).render(<div data-column style={{width:'${item.column / item.zoom}px',zoom:${item.zoom}}}><Line/></div>);window.__ready=true;`,
    }), { browser, language: item.tag, direction: item.direction, viewport: { width: item.width, height: 700 }, initialCss: css })
    page.setDefaultTimeout(8_000)
    await page.getByTestId("coordinator-away-part").first().waitFor()
    const seen = await page.evaluate(() => {
      const column = document.querySelector<HTMLElement>("[data-column]")!, edge = column.getBoundingClientRect()
      const close = document.querySelector('[data-testid="coordinator-away-read"]')!.getBoundingClientRect()
      const texts = [...document.querySelectorAll('[data-testid="coordinator-away-line"] > *')].flatMap(node => {
        const range = document.createRange(); range.selectNodeContents(node)
        return [node.getBoundingClientRect(), ...range.getClientRects()].filter(box => box.width > 0)
      })
      return { parts: document.querySelectorAll('[data-testid="coordinator-away-part"]').length, closeWidth: close.width,
        closeInside: close.left >= edge.left - 1 && close.right <= edge.right + 1,
        over: texts.filter(box => box.left < close.right - 1 && box.right > close.left + 1 && box.top < close.bottom - 1 && box.bottom > close.top + 1).length,
        outside: texts.filter(box => box.left < edge.left - 1 || box.right > edge.right + 1).length,
        scroll: column.scrollWidth - column.clientWidth, page: document.documentElement.scrollWidth - document.documentElement.clientWidth }
    })
    assert.ok(seen.parts > 0 && seen.closeWidth > 0)
    assert.deepEqual({ closeInside: seen.closeInside, over: seen.over, outside: seen.outside, scroll: Math.max(0, seen.scroll), page: Math.max(0, seen.page) },
      { closeInside: true, over: 0, outside: 0, scroll: 0, page: 0 })
    assert.deepEqual(errors, [])
  })
})
