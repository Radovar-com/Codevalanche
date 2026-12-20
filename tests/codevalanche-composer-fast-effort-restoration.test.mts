import assert from "node:assert/strict"
import test from "node:test"
import { runInNewContext } from "node:vm"

import { chromium } from "@playwright/test"

import { buildPanelBundle } from "./_helpers/repair-r09/L2/_harness/panelBundle.mts"
import { panelEntrySource } from "./_helpers/repair-r09/L2/_harness/panelEntry.mts"

/**
 * H-L2-06 — modul Fast „reversibil” nu e reversibil pentru EFORT: oprirea lui Fast lasa efortul coborat.
 *
 * `CodevalancheStudioComposerModelControls.tsx:76-95` (`onFastModeChange`): la pornirea Fast, daca harness-ul declara `supportedEffortsWhenEnabled`
 * (contractul de citire exista: codevalancheDesktopCodexCliAppServerContract.ts:199-220; transmis pana la panou prin codevalancheProviderModelDescriptors.ts:162-166),
 * efortul selectat se re-aseaza pe noul contract (`coerceCodevalancheComposerEffortToContract` -> `input.onSelectChatModelIntelligence(nextEffort)`), de ex. High -> Low.
 * La oprire, handlerul recalculeaza contractul de BAZA si coerceaza efortul CURENT (acum Low), care e valid in contractul de baza: ramane Low.
 * Efortul initial al utilizatorului (High) nu e retinut nicaieri, deci On -> Off nu readuce starea. Utilizatorul care a pornit Fast „un moment” si l-a oprit
 * trimite apoi cu efort scazut, fara niciun semn (eticheta arata „Low”).
 *
 * Conditie: harness-ul trebuie sa declare `supportedEffortsWhenEnabled` (neverificat daca Codex 0.156.1 il emite; contractul si UI-ul il prevad explicit
 * — vezi comentariul din codevalancheComposerFastModeCapability.ts:30-33 si 152-191). Fara el (control) efortul nu se schimba.
 *
 * Aparat: panoul REAL (compozitor + ModelControls reale) in Chromium; doar EffortPicker e stub-ul din testul existent (un buton care apeleaza `onFastModeChange`).
 * Comanda (Chromium: sub heavy-lock): node --experimental-strip-types --experimental-specifier-resolution=node --experimental-test-module-mocks --test --test-concurrency=1 tests/codevalanche-composer-fast-effort-restoration.test.mts
 */

async function open(t: import("node:test").TestContext, entryOptions: Parameters<typeof panelEntrySource>[0]) {
  const browser = await chromium.launch({ headless: true, args: ["--disable-gpu"] })
  t.after(() => browser.close())
  const script = await buildPanelBundle({ entry: panelEntrySource(entryOptions) })
  const page = await browser.newPage({ viewport: { width: 1100, height: 900 } })
  const errors: string[] = []
  page.on("pageerror", (error) => errors.push(error.stack || error.message))
  t.after(() => assert.deepEqual(errors, [], "fara erori de pagina"))
  await page.route("http://127.0.0.1/hunt-panel", (route) => route.fulfill({ contentType: "text/html", body: '<div id="root"></div>' }))
  await page.goto("http://127.0.0.1/hunt-panel")
  await page.evaluate(() => {
    const values = new Map<string, string>()
    Object.defineProperty(window, "localStorage", { configurable: true, value: {
      getItem: (key: string) => values.get(key) ?? null, setItem: (key: string, value: string) => values.set(key, String(value)), removeItem: (key: string) => values.delete(key),
    } })
  })
  await page.addScriptTag({ content: script })
  try {
    await page.waitForSelector('[data-testid="mounted-fast-toggle"]', { timeout: 10_000 })
  } catch (error) {
    assert.deepEqual(errors, [], "mount failed before Fast assertions; page errors identify the missing fixture port")
    throw error
  }
  return page
}

const effort = (page: import("@playwright/test").Page) => page.evaluate(() => (globalThis as any).__panel.read().effort as string)
const fastLabel = (page: import("@playwright/test").Page) => page.getByTestId("mounted-fast-toggle").innerText()

test("the mounted bundle search port keeps real trimming, case and accent folding", async () => {
  const context: { folded?: string } = {}
  const script = await buildPanelBundle({
    entry: `globalThis.folded = require("../../../lib/codevalanche/workspace/workspaceConversationSearchText.ts").normalizeConversationSearchNeedle("  ȘȚÉ A\\u0306  ");`,
  })
  runInNewContext(script, context)
  assert.equal(context.folded, "ste a", "an identity substitute must not satisfy the mounted dependency")
})

test("control: Fast fara restrictie de efort declarata nu schimba efortul (On si Off)", async (t) => {
  const page = await open(t, { initialConversation: "conv-B", effort: "high" })
  assert.equal(await effort(page), "high")
  await page.getByTestId("mounted-fast-toggle").click()
  assert.equal(await fastLabel(page), "Fast on")
  assert.equal(await effort(page), "high")
  await page.getByTestId("mounted-fast-toggle").click()
  assert.equal(await fastLabel(page), "Fast off")
  assert.equal(await effort(page), "high")
})

test("Fast cu restrictie de efort declarata: On coboara efortul (corect), Off trebuie sa-l readuca", async (t) => {
  const page = await open(t, { initialConversation: "conv-B", effort: "high", fastEfforts: ["low", "medium"] })
  assert.equal(await effort(page), "high")
  await page.getByTestId("mounted-fast-toggle").click()
  assert.equal(await fastLabel(page), "Fast on")
  assert.equal(await effort(page), "low", "cu Fast pornit, efortul se aseaza pe contractul harness-ului (High nu e listat)")
  await page.getByTestId("mounted-fast-toggle").click()
  assert.equal(await fastLabel(page), "Fast off")
  assert.equal(
    await effort(page),
    "high",
    `dupa On -> Off efortul a ramas ${await effort(page)}: Fast „reversibil” a schimbat definitiv efortul ales de utilizator (High)`,
  )
})

test("Fast restoration cannot carry another conversation's prior effort", async t => {
  const page = await open(t, { initialConversation: "conv-B", effort: "high", fastEfforts: ["low", "medium"] })
  await page.getByTestId("mounted-fast-toggle").click()
  assert.equal(await effort(page), "low")
  await page.evaluate(() => (globalThis as any).__panel.switchTo("conv-C"))
  await page.waitForFunction(() => (globalThis as any).__panel.read().conv === "conv-C")
  await page.getByTestId("mounted-fast-toggle").click()
  assert.equal(await effort(page), "low", "C keeps its own selected effort instead of restoring B's High")
})
