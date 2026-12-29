import assert from "node:assert/strict"
import test from "node:test"
import { buildCodevalancheChromiumBundle, CODEVALANCHE_ENGLISH_STUDIO_TRANSLATOR_STUB, openCodevalancheChromiumBundle } from "../_helpers/codevalancheChromiumComponentBundle.mts"
import { onboardingBrowserCss } from "../components/onboardingBrowserFixture.mts"
import { shotsFolder } from "../_helpers/shotsFolder.mts"

test("Command palette at 960×680 returns focus on Escape and accepts typing immediately after clearing an empty search", async t => {
  const script = await buildCodevalancheChromiumBundle({
    stubsByModule: {
      "lib/localization/codevalancheStudioLocalization": CODEVALANCHE_ENGLISH_STUDIO_TRANSLATOR_STUB,
      "lib/localization/codevalancheLocalizationRuntime": "exports.useCodevalancheTextDirection = () => 'ltr';",
      "lib/ui/codevalancheKeymapRuntime": "exports.useCodevalancheKeymap = () => ({});",
      "lib/ui/codevalancheAppearanceRuntime": "exports.useCodevalancheAppearance = () => { throw Error('expected preview appearance') };",
      "app/studio/_components/useCodevalancheDesktopMenuKeyboard": "exports.readCodevalancheDesktopMenuKeyRouting = () => 'none';",
    },
    entry: `
      import React from "react"
      import { createRoot } from "react-dom/client"
      import { Button } from "@/components/ui/button"
      import { DEFAULT_CODEVALANCHE_THEME_STATE } from "@/lib/ui/theme-state"
      import { CodevalancheStudioCommandPalette } from "@/app/studio/_components/CodevalancheStudioCommandPalette"
      import { useCodevalancheStudioDialogOpenState } from "@/app/studio/_components/useCodevalancheStudioPanelFocusReturn"

      window.actions = []
      window.fetch = async () => { throw Error("unexpected request") }
      const preview = { state:DEFAULT_CODEVALANCHE_THEME_STATE, variant:"light", updateState:() => window.actions.push("appearance") }
      const extras = ["Atlas", "Beacon"].map(name => ({
        id:"sample-" + name, title:name + " release notes", description:"Open the project draft",
        group:"Projects", keywords:["draft26"], onSelect:() => window.actions.push(name),
      }))
      function Host() {
        const [open, setOpen, returnFocusRef] = useCodevalancheStudioDialogOpenState()
        return <>
          <header className="flex items-center border-b p-2">
            <Button type="button" variant="outline" data-testid="palette-launch" onClick={() => setOpen(true)}>Commands</Button>
          </header>
          <CodevalancheStudioCommandPalette open={open} onOpenChange={setOpen} returnFocusRef={returnFocusRef}
            onSelectAction={id => window.actions.push(id)} previewAppearance={preview} extraItems={extras} />
        </>
      }
      createRoot(document.getElementById("root")).render(<Host/>)
      window.__ready = true
    `,
  })
  const { page, errors } = await openCodevalancheChromiumBundle(t, script, {
    initialCss:await onboardingBrowserCss(), language:"en", theme:"light", viewport:{ width:960, height:680 },
  })
  const launcher = page.getByTestId("palette-launch")
  const dialog = page.getByTestId("codevalanche-studio-command-palette")
  const input = dialog.getByRole("combobox")
  const list = dialog.getByRole("listbox")
  const options = list.getByRole("option")
  const active = list.getByRole("option", { selected:true })
  const readActions = () => page.evaluate(() => (window as typeof window & { actions:string[] }).actions)
  const shot = async (step: number) => {
    if (shotsFolder) await page.screenshot({path:shotsFolder + "/palette-" + step + ".png", animations:"disabled"})
  }
  async function checkActive() {
    assert.ok(await input.evaluate(el => document.activeElement === el))
    assert.equal(await active.count(), 1)
    assert.equal(await input.getAttribute("aria-activedescendant"), await active.getAttribute("id"))
    await page.waitForFunction(() => {
      const row = document.querySelector('[role="option"][aria-selected="true"]')?.getBoundingClientRect()
      const box = document.querySelector('[role="listbox"]')?.getBoundingClientRect()
      return row && box && row.top >= box.top - 1 && row.bottom <= box.bottom + 1 && row.bottom <= innerHeight
    })
  }
  async function open() {
    await page.keyboard.press("Enter")
    await input.waitFor()
    await page.waitForFunction(() => document.activeElement?.getAttribute("role") === "combobox")
    assert.equal(await input.inputValue(), "")
    assert.ok((await options.count()) > 2)
    assert.equal(await input.getAttribute("aria-controls"), await list.getAttribute("id"))
    await checkActive()
  }
  async function returned() {
    await dialog.waitFor({ state:"detached" })
    await page.waitForFunction(() => document.activeElement?.getAttribute("data-testid") === "palette-launch")
  }
  await launcher.waitFor()
  await page.keyboard.press("Tab")
  assert.ok(await launcher.evaluate(el => document.activeElement === el))
  await open()
  await shot(1)
  await page.keyboard.press("End")
  await checkActive()
  assert.equal(await active.getAttribute("id"), await options.last().getAttribute("id"))
  await shot(2)
  await page.keyboard.press("Home")
  await checkActive()
  assert.equal(await active.getAttribute("id"), await options.first().getAttribute("id"))
  await page.keyboard.type("draft26")
  assert.equal(await options.count(), 2)
  await page.keyboard.press("ArrowDown")
  await checkActive()
  assert.match(await active.innerText(), /Beacon release notes/)
  await shot(3)
  await page.keyboard.press("Escape")
  await returned()
  await shot(4)
  assert.deepEqual(await readActions(), [])

  await open()
  await page.keyboard.type("draft26")
  await page.keyboard.press("ArrowUp")
  await checkActive()
  assert.match(await active.innerText(), /Beacon release notes/)
  await page.keyboard.press("Enter")
  await returned()
  assert.deepEqual(await readActions(), ["Beacon"])

  const failures: string[] = []
  const footers: { step: number; hints: string[] }[] = []
  async function observeFooter(step: number) {
    const hints: string[] = []
    for (const text of ["↑↓ Navigate", "Enter Run", "Esc Close"]) {
      const visible = await dialog.getByText(text, { exact:true }).and(page.locator(":visible")).count()
      for (let i = 0; i < visible; i++) hints.push(text)
    }
    footers.push({ step, hints })
  }
  for (const [index, navigateEmpty] of [false, true].entries()) {
    await open()
    await page.keyboard.type("zqxnoresults26")
    const clear = dialog.getByRole("button", { name:"Clear", exact:true })
    await clear.waitFor()
    assert.ok(await dialog.getByText("No matching Codevalanche commands", { exact:true }).isVisible())
    assert.equal(await options.count(), 0)
    assert.equal(await input.getAttribute("aria-activedescendant"), null)
    if (navigateEmpty) await page.keyboard.press("ArrowDown")
    await page.keyboard.press("Enter")
    assert.ok(await input.evaluate(el => document.activeElement === el))
    await page.keyboard.press("Tab")
    assert.ok(await clear.evaluate(el => document.activeElement === el))
    await shot(5 + index * 3)
    await observeFooter(5 + index * 3)
    await page.keyboard.press("Enter")
    await options.first().waitFor()
    assert.equal(await input.inputValue(), "")
    await shot(6 + index * 3)
    await observeFooter(6 + index * 3)
    const focus = await page.evaluate(() => document.activeElement?.getAttribute("role") ?? document.activeElement?.tagName)
    const selected = await input.getAttribute("aria-activedescendant")
    // No fill(), focus() or locator.press(): those could repair lost focus for the product.
    await page.keyboard.type("draft26")
    await shot(7 + index * 3)
    const query = await input.inputValue()
    const matches = await options.count()
    t.diagnostic(JSON.stringify({ navigateEmpty, focus, selected, query, matches }))
    if (focus !== "combobox" || !selected || query !== "draft26" || matches !== 2) failures.push(navigateEmpty ? "ArrowDown then Clear" : "Clear")
    await page.keyboard.press("Escape")
    await returned()
  }
  assert.deepEqual(await readActions(), ["Beacon"])
  assert.deepEqual(errors, [])
  assert.deepEqual(failures, [], "Clear should return to a searchable list with a valid active choice")
  await t.test("the empty palette advertises only Escape and Clear restores navigation and execution hints", () => {
    const full = ["↑↓ Navigate", "Enter Run", "Esc Close"]
    assert.deepEqual(footers, [
      { step:5, hints:["Esc Close"] },
      { step:6, hints:full },
      { step:8, hints:["Esc Close"] },
      { step:9, hints:full },
    ])
  })
})
