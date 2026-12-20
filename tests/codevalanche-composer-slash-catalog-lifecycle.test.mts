import assert from "node:assert/strict"
import fs from "node:fs/promises"
import path from "node:path"
import test from "node:test"

import { chromium, type Page } from "@playwright/test"
import { compile as compileStyles } from "@tailwindcss/node"

import { buildPanelBundle } from "./_helpers/repair-r09/L2/_harness/panelBundle.mts"
import { panelEntrySource } from "./_helpers/repair-r09/L2/_harness/panelEntry.mts"

/**
 * H-L2-05 — slash: (a) fiecare comanda tastata cu argumente porneste, ABORTEAZA si reporneste descoperirea catalogului; (b) meniul slash se taie in ferestre scunde.
 *
 * (a) `CodevalancheStudioChatPanel.tsx:165-183`: efectul care aduce catalogul depinde de `commandMenuRequested` (= exista un trigger `/token` valid) si returneaza
 *     `() => controller.abort()`. Cand utilizatorul tasteaza SPATIUL dupa numele comenzii (`/review focus on tests`), `detectCodevalancheStudioSlashCommandTrigger`
 *     (codevalancheStudioSlashCommands.ts:133-148, `^[^\s/]*$`) da `null`, meniul se inchide si cererea in zbor e ABORTATA (pe server: `req.signal` -> `finish(null)`
 *     -> procesul `claude` de descoperire e omorat, codevalancheDesktopHarnessCommands.ts:77-83, 112-120). La Enter, comanda nu e in meniu, deci
 *     `invokeTypedSlashCommand` (codevalancheStudioComposerReferenceActions.ts:343-361) cere iar catalogul (`prepareCodevalancheDesktopHarnessCommandInvocation` fara `catalog`):
 *     a doua descoperire, de la zero, FARA nicio indicatie in compozitor cat dureaza. Pentru Claude Code, descoperirea porneste un proces CLI (timeout 15 s).
 *     Asteptat: o singura descoperire pentru o comanda tastata. Obtinut: 2 cereri, prima abortata.
 * (b) Meniul slash (`CodevalancheStudioSlashCommandMenu.tsx:36`: `absolute bottom-[calc(100%+0.5rem)] … max-h-72`, ancorat deasupra compozitorului) in vederea „New task”
 *     (compozitorul e centrat vertical): la inaltimi mici de fereastra primele optiuni ies deasupra marginii de sus si sunt taiate de `overflow-hidden`.
 *
 * Aparat: panoul REAL in Chromium (tests/hunt/L2/_harness/panelBundle.mts; stub-urile vecinilor din testul existent codevalanche-composer-fast-request-mounted), CSS real compilat din app/globals.css.
 * Comanda (Chromium: sub heavy-lock): node --experimental-strip-types --experimental-specifier-resolution=node --experimental-test-module-mocks --test --test-concurrency=1 tests/codevalanche-composer-slash-catalog-lifecycle.test.mts
 */

const ROOT = process.cwd()

const EXTRA_MODULES: Record<string, string> = {
  "./InlineChip": `
    const React = require("react");
    exports.InlineChip = (props) => React.createElement("span", { "data-chip": props.title }, props.label, props.children);
  `,
}

async function open(t: import("node:test").TestContext, entryOptions: Parameters<typeof panelEntrySource>[0], viewport: { width: number; height: number }) {
  const browser = await chromium.launch({ headless: true, args: ["--disable-gpu"] })
  t.after(() => browser.close())
  const script = await buildPanelBundle({ entry: panelEntrySource(entryOptions), modules: EXTRA_MODULES })
  const page = await browser.newPage({ viewport })
  const errors: string[] = []
  page.on("pageerror", (error) => errors.push(error.stack || error.message))
  await page.route("http://127.0.0.1/hunt-panel", (route) => route.fulfill({ contentType: "text/html", body: '<div id="root" class="flex h-screen flex-col"></div>' }))
  await page.goto("http://127.0.0.1/hunt-panel")
  await page.evaluate(() => {
    const values = new Map<string, string>()
    Object.defineProperty(window, "localStorage", { configurable: true, value: {
      getItem: (key: string) => values.get(key) ?? null, setItem: (key: string, value: string) => values.set(key, String(value)), removeItem: (key: string) => values.delete(key),
    } })
  })
  await page.addScriptTag({ content: script })
  await page.waitForSelector("textarea", { timeout: 10_000 })
  t.after(() => assert.deepEqual(errors, [], "fara erori de pagina"))
  return page
}

async function applyRealStyles(page: Page) {
  const classes = await page.evaluate(() => [...new Set([...document.querySelectorAll("*")].flatMap((element) => [...element.classList]))])
  const styles = await compileStyles(await fs.readFile(path.join(ROOT, "app/globals.css"), "utf8"), { base: path.join(ROOT, "app"), onDependency() {} })
  await page.addStyleTag({ content: styles.build(classes) })
}

const catalogRequests = (page: Page) => page.evaluate(() => (globalThis as any).__panel.catalogRequests() as { url: string; aborted: boolean; settled: boolean }[])

test("(a) o comanda tastata cu argumente: o singura descoperire de catalog, nu doua (prima abortata de spatiu)", async (t) => {
  const page = await open(t, { initialConversation: "draft", catalogHold: true }, { width: 1100, height: 900 })
  const textarea = page.locator("textarea")
  await textarea.click()
  await textarea.pressSequentially("/", { delay: 20 })
  await page.waitForFunction(() => (globalThis as any).__panel.catalogRequests().length === 1)
  // utilizatorul continua sa tasteze numele si argumentele
  await textarea.pressSequentially("review focus on the tests", { delay: 20 })
  await page.waitForTimeout(100)
  const afterTyping = await catalogRequests(page)
  // Enter: comanda nu e in meniu (catalogul nu a sosit), deci clientul reia descoperirea
  await textarea.press("Enter")
  await page.waitForTimeout(150)
  const afterEnter = await catalogRequests(page)
  assert.equal(
    afterEnter.length,
    1,
    `o comanda tastata a pornit ${afterEnter.length} descoperiri de catalog (dupa tastare: ${JSON.stringify(afterTyping)}; dupa Enter: ${JSON.stringify(afterEnter)}); prima e abortata: ${afterEnter[0]?.aborted}`,
  )
})

for (const height of [700, 560, 480]) {
  test(`(b) meniul slash in vederea New task la inaltimea ferestrei ${height}px: prima optiune ramane vizibila`, async (t) => {
    const page = await open(t, { initialConversation: "draft" }, { width: 1100, height })
    await page.evaluate(() => {
      // 40 de comenzi, ca in testul existent al meniului (meniul se deruleaza)
      ;(globalThis as any).__catalogCommands = Array.from({ length: 40 }, (_, index) => ({ name: `review${String(index).padStart(2, "0")}`, description: `Review command ${index}`, delivery: { kind: "native" }, provenance: "codex-pinned" }))
    })
    const textarea = page.locator("textarea")
    await textarea.fill("/")
    const menu = page.getByRole("listbox")
    await menu.waitFor()
    await page.waitForFunction(() => document.querySelectorAll('[role="option"]').length > 3)
    await applyRealStyles(page)
    const geometry = await page.evaluate(() => {
      const menuNode = document.querySelector('[role="listbox"]') as HTMLElement
      const first = document.querySelector('[role="option"]') as HTMLElement
      const rect = first.getBoundingClientRect()
      const hit = document.elementFromPoint(rect.x + rect.width / 2, rect.y + Math.min(rect.height / 2, 8))
      return { menuTop: menuNode.getBoundingClientRect().top, firstTop: rect.top, hitIsFirstOption: hit?.closest('[role="option"]') === first }
    })
    assert.ok(
      geometry.menuTop >= 0 && geometry.hitIsFirstOption,
      `la ${height}px inaltime, meniul incepe la y=${geometry.menuTop.toFixed(0)} (prima optiune la y=${geometry.firstTop.toFixed(0)}); vizibila si lovibila: ${geometry.hitIsFirstOption}`,
    )
  })
}
