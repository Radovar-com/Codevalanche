/**
 * Voice mode in the composer's send slot, in a real Chromium with the real
 * stylesheet (owner-approved redesign, 9 Nov 2026, mockup
 * https://claude.ai/artifact/UVJW7Cp9JxcZpLutDcKPMn):
 *
 * - "Stop" and the typing capsule are the same 84 x 32 box (lighter since 10 Nov 2026): going from one to
 *   the other (and back) moves nothing.
 * - Hovering the capsule's bars shows the X.
 * - Tooltips are the library's, and open ABOVE their button.
 * - The light takes the person's colour (the theme accent) while they speak and
 *   a second, different colour derived from the theme while the agent speaks,
 *   in EVERY theme, light and dark; it fades out over 0.6 s; reduced motion
 *   stills it.
 *
 * Screenshots of the states are written to `test-results/composer-voice`
 * when CODEVALANCHE_VOICE_SLOT_SCREENSHOTS=1 (for the owner's report only).
 */

import assert from "node:assert/strict"
import fs from "node:fs/promises"
import path from "node:path"
import test from "node:test"
import postcss from "postcss"
import tailwind from "@tailwindcss/postcss"
import { chromium, type Page } from "@playwright/test"

import {
  buildCodevalancheChromiumBundle,
  openCodevalancheChromiumBundle,
  CODEVALANCHE_ENGLISH_STUDIO_TRANSLATOR_STUB,
} from "../_helpers/codevalancheChromiumComponentBundle.mts"
import { getCodevalancheCodeThemeSeeds, listCodevalancheCodeThemes } from "../../lib/ui/theme-state.ts"
import { deriveCodevalancheThemeTokens } from "../../lib/ui/theme-derivation.ts"

const root = path.resolve(import.meta.dirname, "../..")
let cssPromise: Promise<string> | undefined
function appCss() {
  return cssPromise ??= (async () => {
    const source = await fs.readFile(path.join(root, "app/globals.css"), "utf8")
    const presentation = await fs.readFile(path.join(root, "app/studio-presentation.css"), "utf8")
    return (await postcss([tailwind({ optimize: false })]).process(`${source}\n${presentation}\n@source "../components/ui";\n@source "./studio/_components/CodevalancheComposerVoiceSendSlot.tsx";\n`, { from: path.join(root, "app/voice-slot-fixture.css") })).css
  })()
}

const ENTRY = `
import React from 'react'
import { createRoot } from 'react-dom/client'
import { flushSync } from 'react-dom'
import { TooltipProvider } from '@/components/ui/tooltip'
import { VoiceGlow } from '@/components/ui/voice-live'
import { CodevalancheComposerVoiceSendSlot } from '@/app/studio/_components/CodevalancheComposerVoiceSendSlot'
let state = { running: false, mood: 'off', hasContent: false }
const level = () => 0.12 + 0.08 * Math.sin(performance.now() / 120)
function Fixture() {
  const slot = { running: state.running, mood: state.mood, paused: false, start: () => { window.__started = (window.__started || 0) + 1 },
    stop: () => { window.__stopped = (window.__stopped || 0) + 1 }, readLevel: level, shortcutLabel: 'Ctrl+Shift+Space',
    stopTitle: 'Stop voice mode · Ctrl+Shift+Space', noticeId: null, setTyping: () => {}, isSpoken: () => false }
  return (
    <TooltipProvider delayDuration={0}>
      <div style={{ padding: '170px 24px 24px', background: 'var(--ui-bg-page)', minHeight: '100vh', boxSizing: 'border-box' }}>
        <form data-testid="fixture-form" className="relative z-10" onSubmit={e => { e.preventDefault(); window.__sent = (window.__sent || 0) + 1 }} style={{ maxWidth: 640, margin: '0 auto' }}>
          <VoiceGlow mood={state.running ? state.mood : 'off'} readLevel={state.running ? level : null} className="cv-composer-voice-glow" />
          <div className="cv-composer-surface relative z-10 border bg-[var(--ui-bg-surface-2)] rounded-[var(--ui-radius-md)]" style={{ padding: '10px 10px 10px 16px', display: 'flex', alignItems: 'center', gap: 10 }}>
            <span data-testid="fixture-text" style={{ flex: 1, color: state.hasContent ? 'var(--ui-text-primary)' : 'var(--ui-text-muted)' }}>{state.hasContent ? 'And put the link in the chat' : state.running ? 'Listening…' : 'Describe what to change in this project…'}</span>
            <span data-testid="fixture-slot" style={{ display: 'inline-flex' }}>
              <CodevalancheComposerVoiceSendSlot slot={slot} hasContent={state.hasContent} />
            </span>
          </div>
          <div style={{ height: 40 }} />
        </form>
      </div>
    </TooltipProvider>
  )
}
const rootNode = createRoot(document.getElementById('root'))
window.__set = next => { state = { ...state, ...next }; flushSync(() => rootNode.render(<Fixture />)) }
window.__theme = (tokens, dark) => {
  const html = document.documentElement
  for (const [name, value] of Object.entries(tokens)) html.style.setProperty(name, value)
  html.classList.toggle('dark', dark)
}
window.__colors = () => {
  const probe = document.createElement('span'); document.body.appendChild(probe)
  probe.style.color = 'var(--cv-voice-user)'; const user = getComputedStyle(probe).color
  probe.style.color = 'var(--cv-voice-agent)'; const agent = getComputedStyle(probe).color
  probe.remove(); return { user, agent }
}
window.__set({})
window.__ready = true
`

async function openFixture(t: test.TestContext, options: { reducedMotion?: boolean } = {}): Promise<{ page: Page; errors: string[] }> {
  const script = await buildCodevalancheChromiumBundle({
    entry: ENTRY,
    stubsByModule: { "lib/localization/codevalancheStudioLocalization": CODEVALANCHE_ENGLISH_STUDIO_TRANSLATOR_STUB },
  })
  const browser = await chromium.launch({ headless: true })
  t.after(() => browser.close())
  const context = await browser.newContext({ viewport: { width: 720, height: 420 }, deviceScaleFactor: 2, reducedMotion: options.reducedMotion ? "reduce" : "no-preference" })
  const page = await context.newPage()
  return openCodevalancheChromiumBundle(t, script, { page, initialCss: await appCss(), theme: "dark" })
}

const set = (page: Page, next: Record<string, unknown>) => page.evaluate(value => (window as unknown as { __set(v: unknown): void }).__set(value), next)
const box = async (page: Page, testId: string) => {
  const found = await page.getByTestId(testId).boundingBox()
  assert.ok(found, `${testId} is not on the page`)
  return found
}

const shotsDir = process.env.CODEVALANCHE_VOICE_SLOT_SCREENSHOTS === "1"
  ? path.join(root, "test-results", "composer-voice")
  : null
async function shot(page: Page, name: string) {
  if (!shotsDir) return
  await fs.mkdir(shotsDir, { recursive: true })
  await page.waitForTimeout(700)
  await page.screenshot({ path: path.join(shotsDir, `${name}.png`) })
}

/** The open tooltip's surface: the library's variant, its side, and its box. */
const openTooltip = async (page: Page) => (await page.waitForFunction(() => document.getAnimations().every(animation => animation.playState !== "running")), page.evaluate(() => {
  const content = document.querySelector('[role="tooltip"]')?.closest("[data-variant]") as HTMLElement | null
  if (!content) return null
  const r = content.getBoundingClientRect()
  return { variant: content.dataset.variant, side: content.dataset.side, top: r.top, bottom: r.bottom, left: r.left, width: r.width }
}))

test("Stop and the typing capsule are one 84 x 32 box: the morph moves nothing", async t => {
  const { page, errors } = await openFixture(t)
  await shot(page, "1-gol-buton-mod-vocal")
  // Empty composer: the round voice button, 32 x 32, in the send slot.
  const start = await box(page, "composer-voice-mode-start")
  assert.deepEqual([Math.round(start.width), Math.round(start.height)], [32, 32])
  await page.getByTestId("composer-voice-mode-start").click()
  assert.equal(await page.evaluate(() => (window as unknown as { __started?: number }).__started), 1)

  await set(page, { running: true, mood: "starting" })
  await shot(page, "4-porneste")
  await set(page, { mood: "listening" })
  await shot(page, "5-tu-vorbesti")
  const stop = await box(page, "voice-live-control")
  assert.deepEqual([Math.round(stop.width), Math.round(stop.height)], [84, 32])
  const slotBefore = await box(page, "fixture-slot")

  await set(page, { mood: "typing", hasContent: true })
  await shot(page, "8-scrii-in-timpul-vocii")
  const split = await box(page, "voice-live-control")
  const slotAfter = await box(page, "fixture-slot")
  assert.deepEqual(split, stop, "the capsule is not the exact box of Stop")
  assert.deepEqual(slotAfter, slotBefore, "the send slot moved when Stop became the capsule")
  // Both halves are inside the box; the hidden face cannot be clicked or focused.
  const stopVoice = await box(page, "voice-live-stop-voice")
  assert.ok(stopVoice.x >= split.x && stopVoice.x + stopVoice.width <= split.x + split.width)
  assert.equal(await page.getByTestId("voice-live-stop").evaluate(element => element.closest("[inert]") !== null), true)

  // Hover on the bars: the X shows, the bars hide, and the tooltip opens ABOVE the half.
  await page.getByTestId("voice-live-stop-voice").hover()
  assert.equal(await page.locator(".cv-voice-duo-x").isVisible(), true, "no X on hover")
  assert.equal(await page.locator(".cv-voice-duo-stop .cv-voice-bars").isVisible(), false, "the bars stay under the X")
  const tooltip = page.getByRole("tooltip")
  await tooltip.waitFor()
  assert.match((await tooltip.textContent()) ?? "", /Stop voice · your text stays/)
  const tip = await tooltip.boundingBox()
  assert.ok(tip && tip.y + tip.height <= stopVoice.y + 1, "the tooltip is not above the bars")
  // The same hover as the composer's "+" (owner, 9 Nov 2026): the library's surface tooltip.
  const stopTip = (await openTooltip(page))!
  assert.deepEqual({ variant: stopTip.variant, side: stopTip.side }, { variant: "surface", side: "top" })
  // CHANGED 9 Nov 2026 (owner: "the 8b hover is still in the wrong place"): centred
  // over the X it names -- it used to start at the X and run off to the right -- and
  // clear of the composer's top edge instead of sitting on its border.
  const card = (await page.locator(".cv-composer-surface").boundingBox())!
  const centre = stopTip.left + stopTip.width / 2
  assert.ok(Math.abs(centre - (stopVoice.x + stopVoice.width / 2)) <= 1, `the tooltip is not centred over the X (${centre} vs ${stopVoice.x + stopVoice.width / 2})`)
  assert.ok(stopTip.bottom <= card.y - 2, `the tooltip sits on the composer's edge (${stopTip.bottom} vs ${card.y})`)
  await shot(page, "8b-hover-opreste-vocea")
  await page.getByTestId("voice-live-stop-voice").click()
  assert.equal(await page.evaluate(() => (window as unknown as { __stopped?: number }).__stopped), 1)

  // Back to Stop when the text is cleared: same box again.
  await page.mouse.move(0, 0)
  await set(page, { mood: "listening", hasContent: false })
  assert.deepEqual(await box(page, "voice-live-control"), stop)
  assert.deepEqual(errors, [])
})

test("the start button's tooltip is the library's, opens above it and names the shortcut", async t => {
  const { page, errors } = await openFixture(t)
  const button = await box(page, "composer-voice-mode-start")
  await page.getByTestId("composer-voice-mode-start").hover()
  const tooltip = page.getByRole("tooltip")
  await tooltip.waitFor()
  assert.match((await tooltip.textContent()) ?? "", /Start voice mode · Ctrl\+Shift\+Space/)
  const tip = await tooltip.boundingBox()
  assert.ok(tip && tip.y + tip.height <= button.y + 1, "the tooltip opened under or over the button")
  // CHANGED 9 Nov 2026 (owner: "the hover in the first example dropped under the
  // composer"): the library's surface tooltip, like the "+", wholly above the button.
  const surface = await openTooltip(page)
  assert.deepEqual(surface && { variant: surface.variant, side: surface.side }, { variant: "surface", side: "top" })
  assert.ok(surface && surface.bottom <= button.y + 1, `the tooltip's box reaches below the button's top (${surface?.bottom} > ${button.y})`)
  const card = (await page.locator(".cv-composer-surface").boundingBox())!
  assert.ok(surface && surface.bottom <= card.y - 2, `the tooltip sits on the composer's edge (${surface?.bottom} vs ${card.y})`)
  await shot(page, "1b-hover-mod-vocal")
  assert.deepEqual(errors, [])
})

test("the light takes the theme's accent for the person and a different theme colour for the agent, in every theme", async t => {
  const { page, errors } = await openFixture(t)
  await set(page, { running: true, mood: "listening" })
  let checked = 0
  for (const variant of ["light", "dark"] as const) {
    for (const theme of listCodevalancheCodeThemes(variant)) {
      const seeds = getCodevalancheCodeThemeSeeds(theme.id, variant)
      const tokens = deriveCodevalancheThemeTokens(seeds, variant)
      await page.evaluate(({ tokens, dark }) => (window as unknown as { __theme(t: unknown, d: boolean): void }).__theme(tokens, dark), { tokens, dark: variant === "dark" })
      const colors = await page.evaluate(() => (window as unknown as { __colors(): { user: string; agent: string } }).__colors())
      const accent = await page.evaluate(() => { const p = document.createElement("span"); document.body.appendChild(p); p.style.color = "var(--ui-brand-accent)"; const c = getComputedStyle(p).color; p.remove(); return c })
      assert.equal(colors.user, accent, `${theme.id}/${variant}: the person's light is not the theme accent`)
      assert.notEqual(colors.agent, colors.user, `${theme.id}/${variant}: the agent's light is the person's colour`)
      assert.doesNotMatch(colors.agent, /rgba\(0, 0, 0, 0\)|^$/u, `${theme.id}/${variant}: the agent's light did not resolve`)
      checked += 1
    }
  }
  assert.ok(checked >= 20, `only ${checked} theme variants checked`)
  // Speaking switches the light to the agent's colour.
  await set(page, { mood: "speaking" })
  assert.equal(await page.getByTestId("voice-glow").getAttribute("data-mood"), "speaking")
  // Fully lit once the 0.6 s fade-in is over.
  await page.waitForFunction(() => getComputedStyle(document.querySelector('[data-testid="voice-glow"]')!).opacity === "1", undefined, { timeout: 2_000 })
  assert.deepEqual(errors, [])
})

test("the light fades out over 0.6 s when voice mode stops, and the composer edge follows the speaker", async t => {
  const { page, errors } = await openFixture(t)
  await set(page, { running: true, mood: "listening" })
  const glow = page.getByTestId("voice-glow")
  assert.equal(await glow.evaluate(element => getComputedStyle(element).transitionDuration.split(",")[0]), "0.6s")
  await page.waitForFunction(() => getComputedStyle(document.querySelector('[data-testid="voice-glow"]')!).opacity === "1", undefined, { timeout: 2_000 })
  const edge = await page.locator(".cv-composer-surface").evaluate(element => getComputedStyle(element).borderTopColor)
  await set(page, { running: false, mood: "off" })
  assert.equal(await glow.getAttribute("data-mood"), "off")
  // Mid-fade: still partly visible, then gone.
  await page.waitForTimeout(150)
  const mid = Number(await glow.evaluate(element => getComputedStyle(element).opacity))
  assert.ok(mid > 0 && mid < 1, `opacity mid-fade was ${mid}`)
  await page.waitForFunction(() => getComputedStyle(document.querySelector('[data-testid="voice-glow"]')!).opacity === "0")
  const idleEdge = await page.locator(".cv-composer-surface").evaluate(element => getComputedStyle(element).borderTopColor)
  assert.notEqual(edge, idleEdge, "the composer edge did not take the person's colour while listening")
  assert.deepEqual(errors, [])
})

test("reduced motion stills the light and the bars", async t => {
  const { page, errors } = await openFixture(t, { reducedMotion: true })
  await set(page, { running: true, mood: "listening" })
  assert.equal(await page.locator(".cv-voice-glow-blob--1").evaluate(element => getComputedStyle(element).transitionDuration), "0s")
  const first = await page.getByTestId("voice-glow").evaluate(element => element.style.getPropertyValue("--cv-voice-lvl"))
  await page.waitForTimeout(200)
  const later = await page.getByTestId("voice-glow").evaluate(element => element.style.getPropertyValue("--cv-voice-lvl"))
  assert.equal(first, "0.500")
  assert.equal(later, first, "the light moved under reduced motion")
  assert.deepEqual(errors, [])
})

test("screenshots of the other states (report only)", { skip: !shotsDir }, async t => {
  const { page } = await openFixture(t)
  await set(page, { running: true, mood: "thinking" })
  await shot(page, "6-se-gandeste")
  await set(page, { mood: "speaking" })
  await shot(page, "7-agentul-vorbeste")
  for (const [id, variant] of [["codevalanche", "light"], ["cobalt", "light"], ["dracula", "dark"], ["night-owl", "dark"]] as const) {
    const tokens = deriveCodevalancheThemeTokens(getCodevalancheCodeThemeSeeds(id, variant), variant)
    await page.evaluate(({ tokens, dark }) => (window as unknown as { __theme(t: unknown, d: boolean): void }).__theme(tokens, dark), { tokens, dark: variant === "dark" })
    await set(page, { mood: "listening" })
    await shot(page, `tema-${id}-${variant}-tu`)
    await set(page, { mood: "speaking" })
    await shot(page, `tema-${id}-${variant}-agent`)
  }
})

// Owner, 9 Nov 2026: the light read as a grainy rectangle. It is soft light
// now: along every visible edge of its box the pixels just inside match the
// pixels just outside, so no container shows.
test("the light has no visible box: its edges melt into the page", async t => {
  const { page, errors } = await openFixture(t, { reducedMotion: true })
  await set(page, { running: true, mood: "speaking" })
  const glow = page.getByTestId("voice-glow")
  // The lowest points lie over the composer card. Its own words are not the light: with another
  // system font a letter can sit exactly on a measured pixel.
  await page.getByTestId("fixture-text").evaluate(element => { element.style.visibility = "hidden" })
  await page.waitForFunction(() => getComputedStyle(document.querySelector('[data-testid="voice-glow"]')!).opacity === "1", undefined, { timeout: 2_000 })
  const box = (await glow.boundingBox())!
  const { PNG } = (await import("pngjs")).default as typeof import("pngjs")
  const png = PNG.sync.read(await page.screenshot())
  const scale = png.width / 720 // the fixture draws at device scale 2
  const at = (x: number, y: number) => { const i = (Math.round(y * scale) * png.width + Math.round(x * scale)) * 4; return [png.data[i], png.data[i + 1], png.data[i + 2]] }
  const diff = (a: number[], b: number[]) => Math.max(...a.map((value, index) => Math.abs(value - b[index])))
  let worst = 0
  for (let step = 0.1; step <= 0.9; step += 0.1) {
    const x = box.x + box.width * step, y = box.y + box.height * step
    worst = Math.max(worst,
      diff(at(x, box.y + 3), at(x, box.y - 3)),                               // top edge
      diff(at(box.x + 3, y), at(box.x - 3, y)),                               // start edge
      diff(at(box.x + box.width - 3, y), at(box.x + box.width + 3, y)))       // end edge
  }
  assert.ok(worst <= 6, `an edge of the light's box shows (colour step ${worst} across it)`)
  // And it is still light: its middle is coloured, not the page.
  const column = [0.1, 0.2, 0.3, 0.4, 0.5, 0.6, 0.7].map(f => diff(at(box.x + box.width / 2, box.y + box.height * f), at(box.x - 3, box.y + box.height * f)))
  assert.ok(Math.max(...column) > 10, `the light is gone altogether (${JSON.stringify(column)})`)
  assert.match(await glow.evaluate(element => getComputedStyle(element).maskImage || getComputedStyle(element).webkitMaskImage), /radial-gradient/)
  assert.deepEqual(errors, [])
})
