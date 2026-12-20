import assert from "node:assert/strict"
import fs from "node:fs/promises"
import path from "node:path"
import test, { after, before, type TestContext } from "node:test"

import { chromium, type Browser, type BrowserContextOptions } from "@playwright/test"
import { buildCodevalancheChromiumBundle } from "../_helpers/codevalancheChromiumComponentBundle.mts"
import { motionRegressionCss } from "../_helpers/codevalancheMotionRegression.mts"
import { compositeCodevalancheColor, parseCodevalancheCssColor } from "../_helpers/codevalancheAppearanceContrast.mts"
import { PLATFORM_DIALOG_CONTENT_CLASS, PLATFORM_DIALOG_OVERLAY_CLASS } from "../../lib/ui/dialog-styles.ts"
import { codevalancheContrastRatio } from "../../lib/ui/theme-derivation.ts"

/**
 * The companion, mounted in a real browser next to a real text box.
 *
 * WHY CHROMIUM AND NOT A HOOK SHIM. Three of the claims this lane makes are
 * claims about the BROWSER: that an animation tick does not re-render the
 * composer, that typing is not slowed down by a creature animating beside the
 * caret, and that the play panel is keyboard-operable. A hand-rolled hook
 * dispatcher cannot observe any of them — it has no requestAnimationFrame, no
 * focus, and no event loop. So this file mounts the real component with real
 * React in real Chromium and types two hundred real characters.
 *
 * THE HOST COUNTS ITS OWN RENDERS. `__companionHarness.hostRenders()` is
 * incremented inside the harness component that owns the textarea. If the pet's
 * animation ever reached the composer, that number would climb on its own while
 * nobody typed. It is asserted to be EXACTLY the number of keystrokes, with and
 * without the pet, which is a much stronger and far less flaky claim than a
 * millisecond budget on a shared build machine.
 */

const REPO_ROOT = path.join(import.meta.dirname, "..", "..")
const STUDIO = path.join(REPO_ROOT, "app", "studio", "_components")

const TYPED_CHARACTERS = 200

// Share the Chromium process and the compiled script only. Each page still
// has its own context, clock, storage and fresh execution of the harness.
let browser: Browser
before(async () => { browser = await chromium.launch({ headless: true }) })
after(async () => { await browser?.close() })

async function newCompanionPage(t: TestContext, options?: BrowserContextOptions) {
  const page = await browser.newPage(options)
  t.after(async () => { if (!page.isClosed()) await page.close() })
  return page
}

type StoredPosition = {
  mode: string
  xFraction?: number
  yFraction?: number
  edge?: string
}

type HarnessWindow = {
  __companionHarness: {
    mount: (input: Record<string, unknown>) => void
    /** Rebuilds the tree from the stored position: a restart, from here. */
    reload: () => void
    hostRenders: () => number
    typeIntoComposer: (count: number) => number
    scores: () => unknown[]
    /** The settings file, in a variable. */
    position: () => StoredPosition
    /** Every position the pet asked to have persisted, in order. */
    writes: () => StoredPosition[]
  }
}

test("companion mood deadlines expire and reset after a poke or a long running task", async (t) => {
  const page = await newCompanionPage(t, { reducedMotion: "reduce" })
  await page.clock.install({ time: new Date("2026-09-08T12:00:00Z") })
  await page.clock.pauseAt(new Date("2026-09-08T12:00:00Z"))
  await page.setContent('<div id="root"></div>')
  await page.addScriptTag({ content: await buildBrowserBundle() })
  const mount = async (status: string, isRunningAgent = false) => {
    await page.evaluate(({ status, isRunningAgent }) =>
      (globalThis as unknown as HarnessWindow).__companionHarness.mount({ enabled: true, status, isRunningAgent }),
    { status, isRunningAgent })
  }
  const mood = async (value: string) => {
    await page.waitForFunction((expected) =>
      document.querySelector('[data-testid="codevalanche-companion-pet"]')?.getAttribute("data-companion-mood") === expected,
    value)
    // The wait proves the mood arrived; the assertion records it, so the run receipt sees a check.
    assert.equal(await page.locator('[data-testid="codevalanche-companion-pet"]').getAttribute("data-companion-mood"), value)
  }
  await mount("finished")
  await mood("celebrate")
  await page.clock.fastForward(6_000)
  await mood("idle")
  await mount("failed")
  await mood("worried")
  await page.clock.fastForward(8_000)
  await mood("idle")
  await page.clock.fastForward(112_000)
  await mood("asleep")
  await page.getByTestId("codevalanche-companion-poke").dispatchEvent("click")
  await mood("idle")
  await page.clock.fastForward(119_000)
  await mood("idle")
  await page.getByTestId("codevalanche-companion-poke").dispatchEvent("click")
  await page.clock.fastForward(1_000)
  await mood("idle")
  await page.clock.fastForward(119_000)
  await mood("asleep")

  // A running flag can stop without a status change. Its full idle window
  // starts when the work stops, rather than when the work originally began.
  await mount("idle", true)
  await mood("working")
  await page.clock.fastForward(180_000)
  await mount("idle", false)
  await mood("idle")
  await page.clock.fastForward(119_000)
  await mood("idle")
  await page.clock.fastForward(1_000)
  await mood("asleep")
})

test("right click opens a dismissible menu and hiding calls the companion preference action", async (t) => {
  const page = await newCompanionPage(t)
  await page.setContent('<div id="root"></div>')
  await page.addScriptTag({ content: await buildBrowserBundle() })
  await page.evaluate(() => (globalThis as unknown as HarnessWindow).__companionHarness.mount({ enabled: true, isRunningAgent: false, status: "idle" }))
  const pet = page.getByTestId("codevalanche-companion-poke")
  await pet.click({ button: "right" })
  const hide = page.getByRole("menuitem", { name: "Hide companion" })
  await hide.waitFor({ timeout: 2000 })
  assert.equal(await page.getByTestId("codevalanche-companion-speech").count(), 0, "right click does not poke")
  await hide.press("Escape")
  assert.equal(await hide.count(), 0)
  await page.waitForFunction(() => document.activeElement?.getAttribute("data-testid") === "codevalanche-companion-poke")
  assert.equal(await pet.evaluate(node => node === document.activeElement), true)
  await pet.press("Shift+F10")
  await hide.waitFor({ timeout: 2000 })
  await page.getByTestId("composer-input").click()
  assert.equal(await hide.count(), 0, "outside click dismisses without hiding")
  await pet.click({ button: "right" })
  await hide.click()
  await pet.waitFor({ state: "detached" })
  assert.equal(await page.getByTestId("composer-input").isVisible(), true)
})

test("the companion stands on the composer, reads the run, and never re-renders it", async (t) => {
  const page = await newCompanionPage(t)
  await page.setContent('<div id="root"></div>')
  await page.addScriptTag({ content: await buildBrowserBundle() })

  // ---- off means off ------------------------------------------------------
  await page.evaluate(() => (globalThis as unknown as HarnessWindow).__companionHarness.mount({
    enabled: false,
    isRunningAgent: false,
    status: "idle",
  }))
  assert.equal(await page.getByTestId("codevalanche-companion-pet").count(), 0, "a disabled companion renders nothing at all")

  // ---- on, idle -----------------------------------------------------------
  await page.evaluate(() => (globalThis as unknown as HarnessWindow).__companionHarness.mount({
    enabled: true,
    petId: "crownling",
    isRunningAgent: false,
    status: "idle",
  }))
  const pet = page.getByTestId("codevalanche-companion-pet")
  await pet.waitFor()
  assert.equal(await pet.getAttribute("data-companion-mood"), "idle")
  assert.equal(await pet.getAttribute("data-companion-pet"), "crownling")

  // The drawing is decoration; the buttons are the interface.
  const sprite = page.getByTestId("codevalanche-companion-sprite")
  assert.equal(await sprite.getAttribute("aria-hidden"), "true", "the pet itself must never be announced")
  assert.equal(await sprite.evaluate((node) => node.tagName.toLowerCase()), "svg")
  assert.equal(
    await sprite.evaluate((node) => node.getAttribute("shape-rendering")),
    "geometricPrecision",
    "illustrated companions must use smooth rendering",
  )
  assert.ok(
    await sprite.evaluate((node) => node.querySelectorAll("image").length) === 2,
    "both eye states stay mounted so a blink never flashes an unloaded image",
  )
  assert.equal(
    await page.getByTestId("codevalanche-companion-poke").getAttribute("aria-label"),
    "Companion Ninja. Click to poke.",
  )
  // The pet carries no control under it (owner, 2026-09-06): the games open
  // on a double-click of the pet itself.
  assert.equal(await page.getByTestId("codevalanche-companion-play").count(), 0, "no control under the pet")

  // ---- the mood follows the run ------------------------------------------
  await page.evaluate(() => (globalThis as unknown as HarnessWindow).__companionHarness.mount({
    enabled: true,
    petId: "crownling",
    isRunningAgent: true,
    status: "running",
  }))
  await page.waitForFunction(() =>
    document.querySelector('[data-testid="codevalanche-companion-pet"]')?.getAttribute("data-companion-mood") === "working")

  await page.evaluate(() => (globalThis as unknown as HarnessWindow).__companionHarness.mount({
    enabled: true,
    petId: "crownling",
    isRunningAgent: true,
    status: "waiting_approval",
  }))
  await page.waitForFunction(() =>
    document.querySelector('[data-testid="codevalanche-companion-pet"]')?.getAttribute("data-companion-mood") === "waiting")
  assert.equal(
    await page.getByTestId("codevalanche-companion-speech").textContent(),
    "This one needs you.",
    "the mood a user must notice speaks for itself",
  )

  await page.evaluate(() => (globalThis as unknown as HarnessWindow).__companionHarness.mount({
    enabled: true,
    petId: "crownling",
    isRunningAgent: false,
    status: "finished",
  }))
  await page.waitForFunction(() =>
    document.querySelector('[data-testid="codevalanche-companion-pet"]')?.getAttribute("data-companion-mood") === "celebrate")

  // ---- poking -------------------------------------------------------------
  await page.evaluate(() => (globalThis as unknown as HarnessWindow).__companionHarness.mount({
    enabled: true,
    petId: "hoot",
    isRunningAgent: false,
    status: "idle",
  }))
  const poke = page.getByTestId("codevalanche-companion-poke")
  await poke.click()
  assert.equal(await page.getByTestId("codevalanche-companion-speech").textContent(), "That tickles.")
  await poke.click()
  assert.equal(
    await page.getByTestId("codevalanche-companion-speech").textContent(),
    "Again?",
    "a second poke must not repeat the first line",
  )
  assert.equal(
    await page.getByTestId("codevalanche-companion-speech").getAttribute("aria-hidden"),
    "true",
    "the bubble is flavour, not an announcement",
  )

  // ---- the play panel is keyboard-operable --------------------------------
  await page.getByTestId("codevalanche-companion-poke").dblclick()
  const panel = page.getByTestId("codevalanche-companion-play-panel")
  await panel.waitFor()
  assert.equal(await panel.getAttribute("role"), "dialog")
  assert.equal(await panel.getAttribute("aria-modal"), "false", "a modal would hide the answer the user is waiting for")
  assert.equal(await panel.getAttribute("aria-label"), "Play a game with Twill")
  assert.equal(await sprite.evaluate((node) => Array.from(node.querySelectorAll("image")).every((image) => {
    const clip = image.getAttribute("clip-path")
    const id = clip?.slice(5, -1)
    return Boolean(id && node.querySelector(`[id="${id}"]`))
      && image.parentElement?.getAttribute("overflow") === "hidden"
      && !image.parentElement?.getAttribute("style")?.includes("clip-path")
  })), true, "Twill clips the atlas image itself; a CSS clip on the nested viewport can expose adjacent characters")
  assert.equal(
    await page.evaluate(() => document.activeElement?.getAttribute("data-testid")),
    "codevalanche-companion-play-panel",
    "the panel takes focus when it opens",
  )
  await page.keyboard.press("Escape")
  await panel.waitFor({ state: "detached" })
  assert.equal(
    await page.evaluate(() => document.activeElement?.getAttribute("data-testid")),
    "codevalanche-companion-poke",
    "Escape hands focus back to the pet that opened the panel",
  )

  // ---- a finished round reaches the play record ---------------------------
  await page.getByTestId("codevalanche-companion-poke").dblclick()
  await panel.waitFor()
  // Tic-tac-toe is the default game. Take the centre; the pet answers; keep
  // going until the board settles, then confirm a round was recorded.
  for (const cell of [0, 1, 2, 3, 4, 5, 6, 7, 8]) {
    const scored = await page.evaluate(() => (globalThis as unknown as HarnessWindow).__companionHarness.scores().length > 0)
    if (scored) break
    const buttons = panel.getByRole("button", { name: "Tic-tac-toe" })
    if (await buttons.count() <= cell) break
    const target = buttons.nth(cell)
    // aria-disabled, not disabled: a played cell keeps focus inside the panel.
    if (await target.getAttribute("aria-disabled")) continue
    await target.click()
    assert.equal(
      await page.evaluate(() => document.activeElement?.closest('[data-testid="codevalanche-companion-play-panel"]') !== null),
      true,
      "playing a square must never drop focus out of the panel",
    )
  }
  const scores = await page.evaluate(() => (globalThis as unknown as HarnessWindow).__companionHarness.scores())
  assert.equal(Array.isArray(scores) && scores.length > 0, true, "a finished game must reach the play record")
  const record = (scores as { petId: string; gameId: string; plays: number }[])[0]
  assert.equal(record.petId, "hoot", "the record is kept per pet")
  assert.equal(record.gameId, "tictactoe")
  assert.equal(record.plays, 1)
  await page.keyboard.press("Escape")
  await panel.waitFor({ state: "detached" })
})

test("typing 200 characters costs the composer exactly 200 renders, with the pet and without it", async (t) => {
  const page = await newCompanionPage(t)
  await page.setContent('<div id="root"></div>')
  await page.addScriptTag({ content: await buildBrowserBundle() })

  const measure = async (enabled: boolean) => {
    await page.evaluate((on) => (globalThis as unknown as HarnessWindow).__companionHarness.mount({
      enabled: on,
      petId: "crownling",
      // Working is the FASTEST animation in the set (110 ms a frame). If the
      // pet could ever reach the composer, this is when it would.
      isRunningAgent: true,
      status: "running",
    }), enabled)
    if (enabled) await page.getByTestId("codevalanche-companion-pet").waitFor()
    // Let the animation actually run for a beat before the measurement.
    await page.waitForTimeout(400)
    return page.evaluate((count) => {
      const harness = (globalThis as unknown as HarnessWindow).__companionHarness
      const before = harness.hostRenders()
      const started = performance.now()
      harness.typeIntoComposer(count)
      const elapsedMs = performance.now() - started
      return { renders: harness.hostRenders() - before, elapsedMs }
    }, TYPED_CHARACTERS)
  }

  const without = await measure(false)
  const with_ = await measure(true)

  assert.equal(without.renders, TYPED_CHARACTERS, "the harness itself must render once per keystroke")
  assert.equal(
    with_.renders,
    TYPED_CHARACTERS,
    `the companion added ${with_.renders - TYPED_CHARACTERS} composer renders; its ticks must stay inside the pet`,
  )
  // Time is reported rather than asserted: a shared build machine makes a
  // millisecond budget a flaky test, and the render count above is the claim
  // that actually has teeth. This line exists so a regression is VISIBLE.
  console.log(
    `      typing ${TYPED_CHARACTERS} chars: ${without.elapsedMs.toFixed(1)}ms without the pet, ${with_.elapsedMs.toFixed(1)}ms with it`,
  )
  // A generous ceiling that only a real regression (a re-render storm, a
  // synchronous redraw per keystroke) could cross.
  assert.ok(
    with_.elapsedMs < Math.max(250, without.elapsedMs * 6 + 120),
    `typing with the pet took ${with_.elapsedMs.toFixed(1)}ms against ${without.elapsedMs.toFixed(1)}ms without it`,
  )
})

/**
 * REDUCED MOTION, WITH A POSITIVE CONTROL.
 *
 * The first version of this test took one snapshot of the sprite's innerHTML,
 * slept 600 ms, and asserted the markup was unchanged. It could not fail, and
 * three separate checks proved it: deleting BOTH reduced-motion guards from
 * useCodevalancheStudioCompanionTicker.ts left it green, flipping the page to
 * `reducedMotion: "no-preference"` (motion fully ON) left it green, and only a
 * 3000 ms sleep made it red. The reason is that the `working` mood's six frames
 * collapse to three DISTINCT rendered SVGs over a 660 ms cycle, so two samples
 * 600 ms apart can legitimately land on the same one. An assertion that holds
 * whether or not the feature exists is not evidence of the feature.
 *
 * This version fixes both halves of that.
 *
 *   - It does not sample twice; it watches EVERY animation frame for
 *     `SPRITE_SAMPLE_MS` (three full `working` cycles) and counts how many
 *     times the rendered markup actually changed. That count cannot be
 *     defeated by landing on a repeated frame.
 *   - It runs the identical mount on two pages whose ONLY difference is the
 *     media preference. The `no-preference` page is the POSITIVE CONTROL: if
 *     the sprite does not move there, then "nothing moved" on the `reduce`
 *     page is a measurement of nothing, and the test fails rather than passes.
 */
const SPRITE_SAMPLE_MS = 2_000
const RAF_WINDOW_MS = 500

test("prefers-reduced-motion holds the pet still, and motion moves it", async (t) => {
  const bundle = await buildBrowserBundle()

  const watchSprite = async (reducedMotion: "reduce" | "no-preference") => {
    const page = await newCompanionPage(t, { reducedMotion })
    await page.setContent('<div id="root"></div>')
    await page.addScriptTag({ content: bundle })
    await page.evaluate(() => (globalThis as unknown as HarnessWindow).__companionHarness.mount({
      enabled: true,
      petId: "crownling",
      // `working` is the fastest animation in the set (110 ms a frame). If any
      // mood would betray a broken guard, it is this one.
      isRunningAgent: true,
      status: "running",
    }))
    await page.getByTestId("codevalanche-companion-sprite").waitFor()
    // The deadline ticker uses no display-frame callbacks; visible movement is checked below.
    await page.evaluate(() => {
      const w = globalThis as unknown as { __rafCalls: number }
      w.__rafCalls = 0
      const raf = window.requestAnimationFrame.bind(window)
      window.requestAnimationFrame = callback => { w.__rafCalls += 1; return raf(callback) }
    })
    await page.waitForTimeout(RAF_WINDOW_MS)
    const rafCalls = await page.evaluate(() => (globalThis as unknown as { __rafCalls: number }).__rafCalls)
    const result = await page.evaluate((durationMs) => new Promise<{
      changes: number
      distinct: number
      mood: string | null
    }>((resolve) => {
      const el = document.querySelector('[data-testid="codevalanche-companion-sprite"]')
      if (el === null) {
        resolve({ changes: 0, distinct: 0, mood: null })
        return
      }
      let previous = el.innerHTML
      const seen = new Set<string>([previous])
      let changes = 0
      const startedAt = performance.now()
      const sample = () => {
        const html = el.innerHTML
        if (html !== previous) {
          changes += 1
          previous = html
          seen.add(html)
        }
        if (performance.now() - startedAt < durationMs) requestAnimationFrame(sample)
        else resolve({ changes, distinct: seen.size, mood: el.getAttribute("data-companion-mood") })
      }
      requestAnimationFrame(sample)
    }), SPRITE_SAMPLE_MS)
    await page.close()
    return { ...result, rafCalls }
  }

  const moving = await watchSprite("no-preference")
  const still = await watchSprite("reduce")
  console.log(
    `      sprite over ${SPRITE_SAMPLE_MS}ms of a running agent: ${moving.changes} redraws / ${moving.distinct} distinct with motion, ` +
      `${still.changes} redraws / ${still.distinct} distinct with prefers-reduced-motion`,
  )
  console.log(
    `      pet animation scheduling calls in the first ${RAF_WINDOW_MS}ms: ${moving.rafCalls} with motion, ${still.rafCalls} with prefers-reduced-motion`,
  )

  // The control is asserted FIRST, on purpose. Without it, a stillness result
  // is indistinguishable from a harness that never mounted the pet at all.
  assert.equal(moving.mood, "working", "the control page must be in the mood that animates hardest")
  assert.ok(
    moving.changes >= 2 && moving.distinct >= 2,
    `positive control failed: with motion ENABLED the sprite redrew ${moving.changes} times into ${moving.distinct} distinct renders, so a "still" result below would prove nothing`,
  )

  assert.ok(
    moving.rafCalls === 0,
    `deadline-driven animation must not schedule display frames; observed ${moving.rafCalls} animation callbacks in ${RAF_WINDOW_MS}ms`,
  )

  assert.equal(still.mood, "working", "the reduced-motion page must sit in the same mood as the control")
  assert.equal(
    still.changes,
    0,
    `a user who asked for stillness gets stillness, not a gentler bounce: the sprite redrew ${still.changes} times into ${still.distinct} distinct renders`,
  )
  assert.equal(
    still.rafCalls,
    0,
    `the ticker must not run its loop at all under prefers-reduced-motion; it scheduled ${still.rafCalls} animation callbacks in ${RAF_WINDOW_MS}ms`,
  )
})

/**
 * THE COMPANION'S COLOURS, RESOLVED AGAINST THE APP'S OWN STYLESHEET.
 *
 * The three tests above mount the pet on a bare page with no CSS at all, so
 * every background in them was already transparent and every one of them still
 * passed. That blindness let five CSS custom properties that exist NOWHERE in
 * the repository — --ui-accent, --ui-accent-subtle, --ui-surface,
 * --ui-surface-hover, --ui-surface-raised — ship across nineteen call sites: a
 * play panel with no fill compositing straight onto the transcript, a
 * role="status" chip with no fill, a focus ring painted in currentColor
 * instead of the brand accent, and a Settings gallery whose SELECTED card was
 * the only card without a background.
 *
 * So this test compiles app/globals.css with the project's own Tailwind and
 * asks Chromium what the pixels are. Two guards, either of which alone would
 * have caught all five:
 *
 *   1. Every var(--token) the companion's three components name must resolve
 *      to a non-empty value on the document element, in both themes.
 *   2. Every element that asks for a background must actually have one, and
 *      its text must clear WCAG AA against the fill it really renders.
 *
 * The ratios are printed, not only asserted, so a regression is visible in the
 * run output rather than only in a failure.
 */
test("the companion's colours resolve against the app's real stylesheet, in both themes", async (t) => {
  const [stylesheet, bundle] = await Promise.all([buildAppStylesheet(), buildBrowserBundle()])

  // ---- guard 1: no phantom tokens ---------------------------------------
  const named = new Set<string>()
  for (const file of COMPANION_STYLE_SOURCES) {
    const source = await fs.readFile(file, "utf8")
    for (const match of source.matchAll(/var\((--[a-z0-9-]+)\)/g)) named.add(match[1])
  }
  assert.ok(named.size >= 8, `expected the companion to name several tokens, found ${named.size}`)

  const panelFills = new Set<string>()
  for (const theme of ["light", "dark"] as const) {
    const page = await newCompanionPage(t, { colorScheme: theme })
    // The pet sits ABOVE the composer (-translate-y-full) and the play panel
    // opens above the pet, so with the real stylesheet loaded both land off the
    // top of the page unless the composer is pushed down the way it is in Studio.
    await page.setContent(`<style>${stylesheet}</style><div id="root" style="margin-top: 340px"></div>`)
    await page.evaluate((mode) => {
      document.documentElement.classList.toggle("dark", mode === "dark")
      document.body.style.background = "var(--ui-bg-page)"
      document.body.style.color = "var(--ui-text-primary)"
    }, theme)

    const undefinedTokens = await page.evaluate((tokens) => {
      const root = getComputedStyle(document.documentElement)
      return tokens.filter((token) => root.getPropertyValue(token).trim() === "")
    }, [...named])
    assert.deepEqual(
      undefinedTokens,
      [],
      `the companion paints itself with ${undefinedTokens.length} custom propert${undefinedTokens.length === 1 ? "y" : "ies"} the app never defines (${theme}): ${undefinedTokens.join(", ")}`,
    )

    // ---- guard 2: the rendered pixels -----------------------------------
    await page.addScriptTag({ content: bundle })
    await page.evaluate(() => (globalThis as unknown as HarnessWindow).__companionHarness.mount({
      enabled: true,
      petId: "crownling",
      isRunningAgent: true,
      // waiting_approval is the one state that draws BOTH the speech bubble
      // and the run-ready status chip inside the play panel.
      status: "waiting_approval",
    }))
    await page.getByTestId("codevalanche-companion-pet").waitFor()
    await page.getByTestId("codevalanche-companion-poke").dblclick()
    await page.getByTestId("codevalanche-companion-play-panel").waitFor()

    const painted = await page.evaluate(() => {
      const transparent = (value: string) => value === "rgba(0, 0, 0, 0)" || value === "transparent"
      const rows: { name: string; bg: string; color: string; behind: string }[] = []
      const behind = (node: Element): string => {
        let walker: Element | null = node.parentElement
        while (walker) {
          const value = getComputedStyle(walker).backgroundColor
          if (!transparent(value)) return value
          walker = walker.parentElement
        }
        return getComputedStyle(document.body).backgroundColor
      }
      const add = (name: string, node: Element | null) => {
        if (!node) return
        const style = getComputedStyle(node)
        rows.push({ name, bg: style.backgroundColor, color: style.color, behind: behind(node) })
      }
      add("play panel", document.querySelector('[data-testid="codevalanche-companion-play-panel"]'))
      add("speech bubble", document.querySelector('[data-testid="codevalanche-companion-speech"]'))
      add("run-ready chip", document.querySelector('[data-testid="codevalanche-companion-run-ready"]'))
      add("game select", document.querySelector('[data-testid="codevalanche-companion-play-panel"] [role="combobox"]'))
      add("game cell", document.querySelector('[data-testid="codevalanche-companion-play-panel"] [aria-label="Tic-tac-toe"]'))
      return rows
    })

    assert.equal(painted.length, 5, `expected five painted surfaces, measured ${painted.length}`)
    for (const row of painted) {
      if (row.name === "play panel") panelFills.add(row.bg)
      assert.ok(
        row.bg !== "rgba(0, 0, 0, 0)" && row.bg !== "transparent",
        `${theme}: the companion's ${row.name} has NO background of its own and composites straight onto whatever is behind it`,
      )
      const ratio = wcagContrast(row.color, row.bg, row.behind)
      console.log(`      ${theme.padEnd(5)} ${row.name.padEnd(15)} bg=${row.bg.padEnd(20)} text=${row.color.padEnd(20)} ${ratio.toFixed(2)}:1`)
      assert.ok(ratio >= 4.5, `${theme}: ${row.name} text measures ${ratio.toFixed(2)}:1 on its painted fill, under the 4.5:1 WCAG AA floor`)
    }

    // ---- the focus ring is the brand ring token, not currentColor --------
    // Escape closes the panel and hands focus back to the play button, but that
    // return is programmatic and does not arm :focus-visible. Shift+Tab then Tab
    // is a real keyboard journey and arms it exactly as a user's would.
    await page.keyboard.press("Escape")
    await page.getByTestId("codevalanche-companion-play-panel").waitFor({ state: "detached" })
    await page.keyboard.press("Shift+Tab")
    await page.keyboard.press("Tab")
    const ring = await page.evaluate(() => {
      const probe = document.createElement("span")
      probe.style.color = "var(--ui-ring-focus)"
      document.body.append(probe)
      const expected = getComputedStyle(probe).color
      probe.remove()
      const button = document.querySelector('[data-testid="codevalanche-companion-poke"]') as HTMLElement
      return {
        expected,
        focused: document.activeElement === button,
        shadow: getComputedStyle(button).boxShadow,
        behind: getComputedStyle(document.body).backgroundColor,
      }
    })
    assert.notEqual(ring.expected.trim(), "", `${theme}: --ui-ring-focus does not resolve`)
    assert.equal(ring.focused, true, `${theme}: the play button must be reachable with the Tab key`)
    assert.ok(
      ring.shadow.includes(ring.expected),
      `${theme}: the focused play button paints [${ring.shadow}] — the ring must be --ui-ring-focus (${ring.expected}), not currentColor`,
    )
    const ringRatio = wcagContrast(ring.expected, ring.behind)
    assert.ok(
      ringRatio >= 3,
      `${theme}: the focus ring colour ${ring.expected} measures ${ringRatio.toFixed(2)}:1 against the page, under the 3:1 non-text floor`,
    )
    console.log(`      ${theme.padEnd(5)} focus ring      ${ring.expected.padEnd(20)} ${ringRatio.toFixed(2)}:1 on the page`)
    await page.close()
  }
  assert.equal(panelFills.size, 2, "the play panel must use distinct light and dark fills")
})
/**
 * THE DRAG, IN A REAL BROWSER, WITH REAL POINTER EVENTS.
 *
 * The arithmetic of the placement is proved without a browser in
 * tests/adapters/companion-pet-position.test.mts — threshold, clamp, fraction round
 * trip, resize survival, keyboard steps, obstacle nudge. What is left here is
 * everything only Chromium can answer, and every one of these was a real
 * failure mode of an earlier draft:
 *
 *   - a press that travels two pixels must still POKE, because a browser fires
 *     `click` after `pointerup` whether or not the pointer moved;
 *   - a dragged pet must leave the composer's form for the window itself, or a
 *     transformed ancestor puts `position: fixed` somewhere else entirely;
 *   - a drop must write ONCE, and a window resize must write NOTHING, or every
 *     dragged window corner is an atomic settings PUT;
 *   - the pet must come back where it was left after the tree is rebuilt, which
 *     is the only thing "survives a restart" can mean to a component;
 *   - and in the short window of D48 it must not sit on the last transcript
 *     line or the text box once the user has moved it.
 */

const DRAG_VIEWPORT = { width: 1_200, height: 800 }
const SHORT_VIEWPORT = { width: 1_100, height: 420 }
/** COMPANION_PET_VIEWPORT_MARGIN_PX. Duplicated rather than imported: this file
 *  asserts against PIXELS Chromium reports, not against the model's constants. */
const DRAG_MARGIN = 8
/** COMPANION_PET_OBSTACLE_GAP_PX. */
const DRAG_GAP = 8
/** Chromium rounds subpixel layout; one pixel of slack, never more. */
const SLACK = 1

type Rect = { x: number; y: number; width: number; height: number }

/**
 * The bundle AND the app's compiled stylesheet.
 *
 * The first draft of these tests mounted the pet on a bare page, and every
 * rectangle it measured was a lie: with no stylesheet, `absolute`, `fixed` and
 * `-translate-y-full` are inert class names, so the pet rendered as a 1152 px
 * wide block in the document flow and the model was handed a 1152 x 65 box to
 * clamp. Geometry has to be measured against the CSS the product actually
 * ships, so these pages load app/globals.css exactly as the colour test does.
 */
type DragAssets = { readonly bundle: string; readonly stylesheet: string }

async function buildDragAssets(): Promise<DragAssets> {
  const [bundle, stylesheet] = await Promise.all([buildBrowserBundle(), buildAppStylesheet()])
  return { bundle, stylesheet }
}

async function openDragPage(t: TestContext, options: {
  viewport: { width: number; height: number }
  assets: DragAssets
  transcriptRows?: number
  hasTouch?: boolean
}) {
  const page = await newCompanionPage(t, { viewport: options.viewport, hasTouch: options.hasTouch })
  await page.setContent('<div id="root"></div>')
  await page.addStyleTag({ content: options.assets.stylesheet })
  await page.addStyleTag({ content: "body{margin:0}" })
  await page.addScriptTag({ content: options.assets.bundle })
  await page.evaluate((rows) => (globalThis as unknown as HarnessWindow).__companionHarness.mount({
    enabled: true,
    petId: "crownling",
    isRunningAgent: false,
    status: "idle",
    transcriptRows: rows,
  }), options.transcriptRows ?? 8)
  await page.getByTestId("codevalanche-companion-pet").waitFor()
  return page
}

async function rectOf(page: import("@playwright/test").Page, testId: string): Promise<Rect> {
  const box = await page.getByTestId(testId).first().boundingBox()
  assert.ok(box, `${testId} has no box`)
  return box
}

/** The pet's own column: the sprite and the chevron under it, which is the
 *  rectangle the user sees and the rectangle the model is told about. */
const petRect = (page: import("@playwright/test").Page) => rectOf(page, "codevalanche-companion-column")

const storedPosition = (page: import("@playwright/test").Page) =>
  page.evaluate(() => (globalThis as unknown as HarnessWindow).__companionHarness.position())

const writeCount = async (page: import("@playwright/test").Page) =>
  (await page.evaluate(() => (globalThis as unknown as HarnessWindow).__companionHarness.writes())).length

function overlapArea(a: Rect, b: Rect): number {
  const width = Math.min(a.x + a.width, b.x + b.width) - Math.max(a.x, b.x)
  const height = Math.min(a.y + a.height, b.y + b.height) - Math.max(a.y, b.y)
  return width > 0 && height > 0 ? width * height : 0
}

/** A real mouse drag: grab the pet in the middle, walk the pointer, let go. */
async function dragPetTo(page: import("@playwright/test").Page, x: number, y: number) {
  const from = await petRect(page)
  await page.mouse.move(from.x + from.width / 2, from.y + from.height / 2)
  await page.mouse.down()
  await page.mouse.move(x, y, { steps: 12 })
  await page.waitForFunction(() =>
    document.querySelector('[data-testid="codevalanche-companion-pet"]')?.getAttribute("data-companion-mood") === "carried")
  await page.mouse.up()
  await page.waitForFunction(() =>
    document.querySelector('[data-testid="codevalanche-companion-pet"]')?.getAttribute("data-companion-placement") === "free")
}

test("a press that does not travel still pokes, and a press that travels carries the pet", async (t) => {
  const page = await openDragPage(t, { viewport: DRAG_VIEWPORT, assets: await buildDragAssets() })
  const pet = page.getByTestId("codevalanche-companion-pet")

  assert.equal(
    await pet.getAttribute("data-companion-placement"),
    "composer-edge",
    "an untouched pet stands exactly where it always did",
  )
  assert.deepEqual(await storedPosition(page), { mode: "composer-edge" })
  const home = await petRect(page)

  // ---- under the threshold: a poke, not a move -----------------------------
  await page.mouse.move(home.x + home.width / 2, home.y + 8)
  await page.mouse.down()
  // Three pixels, under COMPANION_PET_DRAG_THRESHOLD_PX. A trackpad click moves
  // this far on its own; without the threshold every poke would nudge the pet.
  await page.mouse.move(home.x + home.width / 2 + 3, home.y + 9)
  await page.mouse.up()
  const spoke = await page.getByTestId("codevalanche-companion-speech").textContent()
  assert.ok(spoke && spoke.length > 0, "a press that never travelled must still poke the pet")
  assert.equal(await pet.getAttribute("data-companion-placement"), "composer-edge")
  assert.deepEqual(await storedPosition(page), { mode: "composer-edge" }, "a poke must not persist a position")
  assert.equal(await writeCount(page), 0)
  const afterPoke = await petRect(page)
  assert.ok(Math.abs(afterPoke.x - home.x) <= SLACK && Math.abs(afterPoke.y - home.y) <= SLACK, "the poke moved the pet")

  // ---- over the threshold: carried -----------------------------------------
  await page.mouse.move(home.x + home.width / 2, home.y + 8)
  await page.mouse.down()
  await page.mouse.move(home.x - 240, home.y - 180, { steps: 12 })
  await page.waitForFunction(() =>
    document.querySelector('[data-testid="codevalanche-companion-pet"]')?.getAttribute("data-companion-mood") === "carried")
  assert.equal(
    await pet.getAttribute("data-companion-run-mood"),
    "idle",
    "the RUN's mood is still readable while the pet is in the user's hand",
  )
  assert.equal(await pet.getAttribute("data-companion-state"), "carried", "a carried pet plays the carried animation")
  assert.equal(
    await page.getByTestId("codevalanche-companion-speech").count(),
    0,
    "the speech bubble must not smear across the transcript while the pet is carried",
  )
  await page.mouse.up()
  await page.waitForFunction(() =>
    document.querySelector('[data-testid="codevalanche-companion-pet"]')?.getAttribute("data-companion-placement") === "free")

  assert.notEqual(await pet.getAttribute("data-companion-mood"), "carried", "the pet is put down when the hand lets go")
  /**
   * THE SETTLE. It is an ANIMATION, not a mood — the pet drops back onto its
   * feet and carries on being whatever the run made it — so the only honest
   * place to read it is the state attribute. It must start on the drop and be
   * gone shortly after; a settle that never ended would leave the pet bobbing
   * for the rest of the session.
   */
  assert.equal(await pet.getAttribute("data-companion-state"), "settling", "the drop must play the settle")
  await page.waitForFunction(() =>
    document.querySelector('[data-testid="codevalanche-companion-pet"]')?.getAttribute("data-companion-state") === "still",
    undefined,
    { timeout: 3_000 })
  assert.equal(
    await pet.evaluate((node) => node.parentElement === document.body),
    true,
    "a moved pet must render into the body, or a transformed ancestor decides what `fixed` means",
  )
  assert.equal(await pet.evaluate((node) => getComputedStyle(node).position), "fixed")
  const dropped = await petRect(page)
  assert.ok(
    Math.abs(dropped.x - (home.x - 240)) <= 30 && Math.abs(dropped.y - (home.y - 180)) <= 30,
    `the pet landed at ${Math.round(dropped.x)},${Math.round(dropped.y)}, nowhere near the pointer`,
  )
  assert.equal(await writeCount(page), 1, "one drop is one settings write, not one per pointer move")
  const stored = await storedPosition(page)
  assert.equal(stored.mode, "free")

  /**
   * AND THE DROP ITSELF MUST NOT POKE THE PET.
   *
   * A browser fires `click` after `pointerup` whether or not the pointer
   * travelled, so a drop that is not suppressed pokes the creature the user was
   * only moving. The SECOND drag is where that is load-bearing: the pet is
   * `free` already, its node survives the move, and the click really is
   * dispatched — on the first drag out of composer-edge React destroys the node
   * the press landed on and no click is fired at all. The first bubble is waited
   * out so that anything counted afterwards can only be a new one.
   */
  await page.getByTestId("codevalanche-companion-speech").waitFor({ state: "detached", timeout: 8_000 })
  await dragPetTo(page, 400, 300)
  assert.equal(
    await page.getByTestId("codevalanche-companion-speech").count(),
    0,
    "letting go of a dragged pet must not also poke it",
  )
  assert.equal(await writeCount(page), 2, "the second drop is the second write, and the only one")
})

test("the pet can be dragged into every corner, survives a resize and a restart, and Reset brings it home", async (t) => {
  const page = await openDragPage(t, { viewport: DRAG_VIEWPORT, assets: await buildDragAssets() })
  const pet = page.getByTestId("codevalanche-companion-pet")
  const field = await rectOf(page, "composer-input")

  /**
   * THE FOUR CORNERS, WITH THE COMPOSER IN THE WAY OF TWO OF THEM.
   *
   * The pointer is walked PAST the edge of the window on purpose: the clamp is
   * what has to stop the pet, not the test's arithmetic. The two bottom corners
   * are the interesting ones — the text box lives there, so the correct answer
   * is not "flush against the bottom margin" but "flush against the bottom
   * margin unless that would cover the text box, in which case just above it".
   */
  const corners = [
    { name: "top-left", to: { x: 1, y: 1 }, left: true, top: true },
    { name: "top-right", to: { x: DRAG_VIEWPORT.width - 1, y: 1 }, left: false, top: true },
    { name: "bottom-right", to: { x: DRAG_VIEWPORT.width - 1, y: DRAG_VIEWPORT.height - 1 }, left: false, top: false },
    { name: "bottom-left", to: { x: 1, y: DRAG_VIEWPORT.height - 1 }, left: true, top: false },
  ]
  for (const corner of corners) {
    const writesBefore = await writeCount(page)
    await dragPetTo(page, corner.to.x, corner.to.y)
    const box = await petRect(page)
    const wantX = corner.left ? DRAG_MARGIN : DRAG_VIEWPORT.width - box.width - DRAG_MARGIN
    assert.ok(
      Math.abs(box.x - wantX) <= SLACK,
      `${corner.name}: x ${Math.round(box.x)} is not the clamped ${wantX}`,
    )
    if (corner.top) {
      assert.ok(
        Math.abs(box.y - DRAG_MARGIN) <= SLACK,
        `${corner.name}: y ${Math.round(box.y)} is not the top margin ${DRAG_MARGIN}`,
      )
    } else {
      assert.ok(
        Math.abs(box.y + box.height - (field.y - DRAG_GAP)) <= SLACK,
        `${corner.name}: the pet's bottom ${Math.round(box.y + box.height)} is not ${DRAG_GAP}px above the text box at ${Math.round(field.y)}`,
      )
    }
    assert.equal(overlapArea(box, field), 0, `${corner.name}: the pet is sitting on the text box`)
    assert.ok(
      box.x >= DRAG_MARGIN - SLACK
        && box.y >= DRAG_MARGIN - SLACK
        && box.x + box.width <= DRAG_VIEWPORT.width - DRAG_MARGIN + SLACK
        && box.y + box.height <= DRAG_VIEWPORT.height - DRAG_MARGIN + SLACK,
      `${corner.name}: the pet is outside the window`,
    )
    const stored = await storedPosition(page)
    assert.equal(stored.mode, "free")
    assert.equal(stored.xFraction, corner.left ? 0 : 1, `${corner.name}: the stored x fraction is not the extreme`)
    assert.equal(stored.edge, corner.left ? "left" : "right", `${corner.name}: the popover would open off the screen`)
    assert.equal(await writeCount(page) - writesBefore, 1, `${corner.name}: a drop is exactly one settings write`)
  }

  // ---- a resize keeps the corner, and writes nothing -----------------------
  await dragPetTo(page, DRAG_VIEWPORT.width - 1, 1)
  const parked = await storedPosition(page)
  const writesBeforeResize = await writeCount(page)
  const smaller = { width: 860, height: 560 }
  await page.setViewportSize(smaller)
  // Wait for the PET, not for the window: the resize listener re-resolves the
  // anchor and React commits a frame later, and a test that reads the rectangle
  // in between measures the old window and blames the wrong thing.
  await page.waitForFunction(
    (width) => {
      const node = document.querySelector('[data-testid="codevalanche-companion-column"]')
      if (!node) return false
      return node.getBoundingClientRect().right <= width - 7
    },
    smaller.width,
    { timeout: 5_000 },
  )
  const afterResize = await petRect(page)
  assert.ok(
    Math.abs(afterResize.x - (smaller.width - afterResize.width - DRAG_MARGIN)) <= SLACK
      && Math.abs(afterResize.y - DRAG_MARGIN) <= SLACK,
    `after the resize the pet is at ${Math.round(afterResize.x)},${Math.round(afterResize.y)} instead of the top-right corner of the smaller window`,
  )
  assert.equal(
    await writeCount(page),
    writesBeforeResize,
    "a window resize is not the user moving the pet and must never write to settings",
  )
  assert.deepEqual(await storedPosition(page), parked, "the stored anchor is untouched by a resize")

  // ---- a restart: the tree is thrown away and rebuilt from what was stored --
  await page.evaluate(() => (globalThis as unknown as HarnessWindow).__companionHarness.reload())
  await page.getByTestId("codevalanche-companion-pet").waitFor()
  await page.waitForFunction(() =>
    document.querySelector('[data-testid="codevalanche-companion-pet"]')?.getAttribute("data-companion-placement") === "free")
  const afterRestart = await petRect(page)
  assert.ok(
    Math.abs(afterRestart.x - afterResize.x) <= SLACK && Math.abs(afterRestart.y - afterResize.y) <= SLACK,
    `after a restart the pet is at ${Math.round(afterRestart.x)},${Math.round(afterRestart.y)} instead of ${Math.round(afterResize.x)},${Math.round(afterResize.y)}`,
  )

  // ---- Reset position, from the pet's own popover --------------------------
  await page.getByTestId("codevalanche-companion-poke").dblclick()
  await page.getByTestId("codevalanche-companion-play-panel").waitFor()
  const reset = page.getByTestId("codevalanche-companion-reset-position")
  assert.equal(await reset.count(), 1, "a moved pet must offer a way back")
  /**
   * THE ONE CONTROL THIS LANE ADDS TO A SURFACE, MEASURED ON RENDERED PIXELS.
   * The reset action is new copy on the pet's popover, so it owes the same
   * contrast floor as everything else on that panel, and it owes a visible
   * focus ring — a control a mouse can reach and a keyboard cannot is not a
   * control.
   */
  // The panel takes focus when it opens; two Tabs walk the game picker and land
  // on Reset. A programmatic .focus() would NOT arm :focus-visible, so the ring
  // has to be reached the way a keyboard user reaches it or the check is empty.
  await page.keyboard.press("Tab")
  await page.keyboard.press("Tab")
  assert.equal(
    await page.evaluate(() => document.activeElement?.getAttribute("data-testid")),
    "codevalanche-companion-reset-position",
    "Reset position must be reachable with the Tab key",
  )
  const resetPaint = await reset.evaluate((node) => {
    const style = getComputedStyle(node)
    let behind: Element | null = node
    let background = "rgba(0, 0, 0, 0)"
    while (behind) {
      const value = getComputedStyle(behind).backgroundColor
      if (value && value !== "rgba(0, 0, 0, 0)" && value !== "transparent") {
        background = value
        break
      }
      behind = behind.parentElement
    }
    return {
      color: style.color,
      background,
      focused: document.activeElement === node,
      ring: getComputedStyle(node).boxShadow,
      // Resolved through a probe, so the comparison is rgb against rgb: the
      // token is authored as a hex string and Chromium reports box-shadow in rgb.
      expected: (() => {
        const probe = document.createElement("span")
        probe.style.color = "var(--ui-ring-focus)"
        document.body.append(probe)
        const value = getComputedStyle(probe).color
        probe.remove()
        return value
      })(),
    }
  })
  const resetRatio = wcagContrast(resetPaint.color, resetPaint.background)
  console.log(`      reset control   bg=${resetPaint.background.padEnd(22)} text=${resetPaint.color.padEnd(20)} ${resetRatio.toFixed(2)}:1`)
  assert.ok(resetRatio >= 4.5, `Reset position measures ${resetRatio.toFixed(2)}:1 on the popover, under the 4.5:1 text floor`)
  assert.equal(resetPaint.focused, true, "Reset position must be reachable with the keyboard")
  assert.ok(
    resetPaint.ring.includes(resetPaint.expected),
    `the focused Reset control paints [${resetPaint.ring}] — the ring must be --ui-ring-focus (${resetPaint.expected})`,
  )
  await reset.click()
  await page.waitForFunction(() =>
    document.querySelector('[data-testid="codevalanche-companion-pet"]')?.getAttribute("data-companion-placement") === "composer-edge")
  assert.deepEqual(await storedPosition(page), { mode: "composer-edge" }, "Reset must clear the stored anchor, not park at a corner")
  assert.equal(
    await pet.evaluate((node) => node.parentElement === document.body),
    false,
    "a reset pet is back inside the composer's form, not floating over the window",
  )
  await page.getByTestId("codevalanche-companion-poke").dblclick()
  await page.getByTestId("codevalanche-companion-play-panel").waitFor()
  assert.equal(
    await page.getByTestId("codevalanche-companion-reset-position").count(),
    0,
    "a pet with nothing to reset must not offer a disabled control in a 256px popover",
  )
})

test("a touch drag carries the pet, and the keyboard moves it 8 px at a time", async (t) => {
  const page = await openDragPage(t, {
    viewport: DRAG_VIEWPORT,
    assets: await buildDragAssets(),
    hasTouch: true,
  })
  const pet = page.getByTestId("codevalanche-companion-pet")

  // ---- Tab is not swallowed by a decoration --------------------------------
  await page.getByTestId("codevalanche-companion-poke").focus()
  await page.keyboard.press("Tab")
  assert.notEqual(
    await page.evaluate(() => document.activeElement?.getAttribute("data-testid")),
    "codevalanche-companion-poke",
    "the pet must consume the arrow keys and NOTHING else, or it traps the keyboard",
  )

  // ---- arrow keys ----------------------------------------------------------
  await page.getByTestId("codevalanche-companion-poke").focus()
  const home = await petRect(page)
  await page.keyboard.press("ArrowLeft")
  await page.waitForFunction(() =>
    document.querySelector('[data-testid="codevalanche-companion-pet"]')?.getAttribute("data-companion-placement") === "free")
  const stepped = await petRect(page)
  assert.ok(
    Math.abs(stepped.x - (home.x - 8)) <= SLACK && Math.abs(stepped.y - home.y) <= SLACK,
    `one arrow press moved the pet from ${Math.round(home.x)},${Math.round(home.y)} to ${Math.round(stepped.x)},${Math.round(stepped.y)} instead of 8px left`,
  )
  await page.keyboard.press("Shift+ArrowUp")
  const shifted = await petRect(page)
  assert.ok(
    Math.abs(shifted.y - (stepped.y - 32)) <= SLACK && Math.abs(shifted.x - stepped.x) <= SLACK,
    `Shift+Arrow moved the pet ${Math.round(stepped.y - shifted.y)}px instead of 32`,
  )
  assert.equal(await writeCount(page), 2, "each arrow press is one settings write, and only one")
  await page.keyboard.press("Home")
  await page.waitForFunction(() =>
    document.querySelector('[data-testid="codevalanche-companion-pet"]')?.getAttribute("data-companion-placement") === "composer-edge")
  const back = await petRect(page)
  assert.ok(
    Math.abs(back.x - home.x) <= SLACK && Math.abs(back.y - home.y) <= SLACK,
    "Home must put the pet back on the composer's edge",
  )
  assert.deepEqual(await storedPosition(page), { mode: "composer-edge" })

  /**
   * ---- a REAL touch drag -------------------------------------------------
   *
   * Not a synthesised PointerEvent: CDP touch input on a touch-enabled context,
   * which is what a finger on a Windows tablet produces. It is here because the
   * pointer handlers are shared between mouse, pen and touch and `touch-action:
   * none` is the only thing stopping a finger from scrolling the transcript
   * instead of carrying the pet — and neither of those is observable from a
   * mouse test.
   */
  const grab = await petRect(page)
  const cdp = await page.context().newCDPSession(page)
  const point = { x: grab.x + grab.width / 2, y: grab.y + grab.height / 2 }
  await cdp.send("Input.dispatchTouchEvent", {
    type: "touchStart",
    touchPoints: [{ x: point.x, y: point.y }],
  })
  for (const step of [40, 120, 240]) {
    await cdp.send("Input.dispatchTouchEvent", {
      type: "touchMove",
      touchPoints: [{ x: point.x - step, y: point.y - step }],
    })
  }
  await page.waitForFunction(() =>
    document.querySelector('[data-testid="codevalanche-companion-pet"]')?.getAttribute("data-companion-mood") === "carried")
  await cdp.send("Input.dispatchTouchEvent", { type: "touchEnd", touchPoints: [] })
  await page.waitForFunction(() =>
    document.querySelector('[data-testid="codevalanche-companion-pet"]')?.getAttribute("data-companion-placement") === "free")
  const carriedTo = await petRect(page)
  assert.ok(
    Math.abs(carriedTo.x - (grab.x - 240)) <= 30 && Math.abs(carriedTo.y - (grab.y - 240)) <= 30,
    `a finger dragged the pet to ${Math.round(carriedTo.x)},${Math.round(carriedTo.y)} instead of about ${Math.round(grab.x - 240)},${Math.round(grab.y - 240)}`,
  )
  assert.equal(
    await pet.evaluate((node) => getComputedStyle(node.querySelector('[data-testid="codevalanche-companion-poke"]') as Element).touchAction),
    "none",
    "without touch-action:none a finger scrolls the transcript instead of carrying the pet",
  )
})

/**
 * D48, THE DEFECT THIS LANE ANSWERS.
 *
 * Reported by the integrator against the installed 0.2.6626: "the pet stands on
 * the composer's top edge and, when the window is short, sits over the last
 * transcript line." The owner's instruction was not "move the default" but
 * "let the user move it", so this test measures the default overlap (which is
 * the placement the product shipped, reproduced exactly) and then proves that
 * once the user HAS moved it, the pet covers neither the last transcript line
 * nor the text box — in a short window, after the window gets shorter still,
 * and even when the user drops it directly onto the text box.
 */
test("D48: in a short window a moved pet covers neither the last transcript line nor the text box", async (t) => {
  const page = await openDragPage(t, {
    viewport: SHORT_VIEWPORT,
    assets: await buildDragAssets(),
    transcriptRows: 14,
  })
  // The transcript is scrolled to the bottom, which is where a user reading an
  // answer leaves it and the condition D48 was reported under.
  await page.getByTestId("transcript").evaluate((node) => { node.scrollTop = node.scrollHeight })

  const lastRow = async () => {
    const box = await page.getByTestId("transcript-row").last().boundingBox()
    assert.ok(box, "the transcript has no last row")
    return box
  }
  const field = await rectOf(page, "composer-input")

  const before = await petRect(page)
  const beforeOverlap = overlapArea(before, await lastRow())
  console.log(
    `      D48 baseline in a ${SHORT_VIEWPORT.width}x${SHORT_VIEWPORT.height} window: the default pet overlaps the last transcript row by ${Math.round(beforeOverlap)}px²`,
  )
  assert.ok(
    beforeOverlap > 0,
    "the D48 condition did not reproduce, so everything below would prove nothing: the default pet must be the placement the product shipped",
  )

  // ---- the user moves it out of the way -----------------------------------
  await dragPetTo(page, 1, 1)
  const moved = await petRect(page)
  assert.equal(overlapArea(moved, await lastRow()), 0, "a moved pet is still sitting on the last transcript line")
  assert.equal(overlapArea(moved, field), 0, "a moved pet is sitting on the text box")

  // ---- and the window gets shorter still ----------------------------------
  const shorter = { width: 900, height: 300 }
  await page.setViewportSize(shorter)
  await page.waitForFunction((height) => Math.abs(window.innerHeight - height) < 2, shorter.height)
  await page.getByTestId("transcript").evaluate((node) => { node.scrollTop = node.scrollHeight })
  const shrunk = await petRect(page)
  const shrunkField = await rectOf(page, "composer-input")
  assert.equal(overlapArea(shrunk, await lastRow()), 0, "the shorter window put the pet back on the transcript")
  assert.equal(overlapArea(shrunk, shrunkField), 0, "the shorter window put the pet on the text box")
  assert.ok(
    shrunk.x >= DRAG_MARGIN - SLACK && shrunk.y >= DRAG_MARGIN - SLACK
      && shrunk.x + shrunk.width <= shorter.width - DRAG_MARGIN + SLACK
      && shrunk.y + shrunk.height <= shorter.height - DRAG_MARGIN + SLACK,
    `the shorter window left the pet at ${Math.round(shrunk.x)},${Math.round(shrunk.y)}, outside itself`,
  )

  // ---- dropped straight onto the caret ------------------------------------
  await dragPetTo(page, shrunkField.x + shrunkField.width / 2, shrunkField.y + shrunkField.height / 2)
  const onField = await petRect(page)
  assert.equal(overlapArea(onField, shrunkField), 0, "a pet dropped on the text box must be lifted off it")
  assert.ok(
    Math.abs(onField.y + onField.height - (shrunkField.y - DRAG_GAP)) <= SLACK,
    `the nudged pet's bottom is ${Math.round(onField.y + onField.height)}, not ${DRAG_GAP}px above the text box at ${Math.round(shrunkField.y)}`,
  )
  const stored = await storedPosition(page)
  assert.equal(stored.mode, "free")
  // What is stored is where it ENDED UP: restoring it must not need a second
  // nudge, or the pet creeps upward a little every time the app opens.
  await page.evaluate(() => (globalThis as unknown as HarnessWindow).__companionHarness.reload())
  await page.getByTestId("codevalanche-companion-pet").waitFor()
  await page.waitForFunction(() =>
    document.querySelector('[data-testid="codevalanche-companion-pet"]')?.getAttribute("data-companion-placement") === "free")
  const restored = await petRect(page)
  assert.ok(
    Math.abs(restored.y - onField.y) <= SLACK && Math.abs(restored.x - onField.x) <= SLACK,
    `the restored pet is at ${Math.round(restored.x)},${Math.round(restored.y)} instead of ${Math.round(onField.x)},${Math.round(onField.y)} — the nudge is being applied twice`,
  )
})

/**
 * THE MODAL LAYER, READ OUT OF THE COMPONENTS THAT OWN IT.
 *
 * The claim this test makes is a RELATION — a parked pet is BELOW whatever the
 * app's dialogs use — so the number comes from their shared dialog styles,
 * with both primitives checked as consumers, rather than a constant here. A lane that
 * moves the dialogs moves this test with them; a lane that drops them under the
 * pet fails it.
 */
const MODAL_LAYER_SOURCES = [
  path.join(REPO_ROOT, "components", "ui", "dialog.tsx"),
  path.join(REPO_ROOT, "components", "ui", "alert-dialog.tsx"),
]

async function readModalLayerZIndex(): Promise<number> {
  const levels: number[] = []
  for (const file of MODAL_LAYER_SOURCES) {
    const source = await fs.readFile(file, "utf8")
    for (const [name, classes] of [
      ["PLATFORM_DIALOG_OVERLAY_CLASS", PLATFORM_DIALOG_OVERLAY_CLASS],
      ["PLATFORM_DIALOG_CONTENT_CLASS", PLATFORM_DIALOG_CONTENT_CLASS],
    ]) {
      // The modal content may sit behind the anchored (nonmodal) branch of the same cn() call.
      assert.match(source, new RegExp(`className=\\{cn\\(\\s*(?:presentation === 'anchored' \\? PLATFORM_DIALOG_ANCHORED_CONTENT_CLASS : )?${name},`), `${file} must use the shared ${name}`)
      const matches = [...classes.matchAll(/(?:^|\s)z-\[?(\d+)\]?/g)]
      assert.equal(matches.length, 1, `${name} must declare exactly one stacking level`)
      levels.push(Number(matches[0]![1]))
    }
  }
  // Two apiece: the full-screen scrim and the panel.
  assert.ok(levels.length >= 4, `the dialog components must declare a stacking level; found ${levels.length}`)
  return Math.min(...levels)
}

/**
 * MUST-FIX FROM THE FIRST VERIFICATION PASS: a dialog that opens UNDER a pet.
 *
 * WHAT WAS WRONG. A parked pet portals into `document.body` at z-[60] and turns
 * its own pointer events back on. The app's dialogs — scrim and panel both — are
 * z-50 in the same body, so the pet won every stacking comparison: a bright
 * 56 x 72 creature on top of the dark scrim of every confirmation, and a patch
 * of it over the dialog that ate the click meant for the dialog's button. The
 * lane's obstacle rule names `[role="dialog"][aria-modal="true"]`, but it is
 * evaluated on DROP and on resize — never when a dialog opens under a pet that
 * is already parked — and a scrim that is `inset-0` leaves nowhere to nudge to.
 *
 * WHAT THIS ASSERTS. Both halves, against the real hostile condition: the real
 * z-index read from the real dialog components, and `pointer-events: none` on
 * `body`, which is what Radix does while a modal is open and what the pet's own
 * `pointer-events-auto` used to survive. The dim must cover the pet, the
 * dialog's button must get the click, and the pet must be the user's again the
 * moment the dialog closes.
 */
test("a dialog opened over a parked pet takes the pixels and the click, and hands them back when it closes", async (t) => {
  const page = await openDragPage(t, { viewport: DRAG_VIEWPORT, assets: await buildDragAssets() })
  const pet = page.getByTestId("codevalanche-companion-pet")
  const modalZ = await readModalLayerZIndex()

  // Parked in the middle of the window, which is where a centred confirmation
  // lands — but the scrim is inset-0, so any corner would do just as well.
  await dragPetTo(page, 620, 360)
  // The settle from the drop plays for COMPANION_SETTLE_MS; wait it out, so
  // that what this test reads afterwards is the pet at rest and nothing else.
  await page.waitForFunction(() =>
    document.querySelector('[data-testid="codevalanche-companion-pet"]')?.getAttribute("data-companion-state") === "still",
    undefined,
    { timeout: 3_000 })
  const parked = await petRect(page)
  const zIndexOf = () => pet.evaluate((node) => getComputedStyle(node).zIndex)
  assert.equal(await zIndexOf(), "60", "with no dialog open the pet stands above the app, as it always has")
  const writesBefore = await writeCount(page)

  await page.evaluate((input: { z: number; rect: Rect }) => {
    const scrim = document.createElement("div")
    scrim.setAttribute("data-testid", "modal-scrim")
    scrim.style.cssText = `position:fixed;inset:0;z-index:${input.z};background:rgba(0,0,0,0.5);pointer-events:auto`
    const panel = document.createElement("div")
    panel.setAttribute("role", "dialog")
    panel.setAttribute("aria-modal", "true")
    panel.setAttribute("data-testid", "modal-panel")
    // Deliberately over the pet's RIGHT half only, so that one sample point is
    // covered by the panel and another by the bare scrim.
    panel.style.cssText = [
      "position:fixed",
      `left:${input.rect.x + input.rect.width / 2}px`,
      `top:${input.rect.y - 20}px`,
      "width:320px",
      "height:200px",
      `z-index:${input.z}`,
      "background:#ffffff",
      "pointer-events:auto",
    ].join(";")
    const confirm = document.createElement("button")
    confirm.type = "button"
    confirm.setAttribute("data-testid", "modal-confirm")
    confirm.style.cssText = "position:absolute;inset:0;width:100%;height:100%"
    confirm.textContent = "Confirm"
    const counter = globalThis as unknown as { __modalClicks: number }
    counter.__modalClicks = 0
    confirm.addEventListener("click", () => { counter.__modalClicks += 1 })
    panel.append(confirm)
    // Radix takes the page's pointer events away for the duration of a modal.
    // The pet's column put them back on itself, which is exactly how a
    // decoration ended up eating a confirmation's click.
    document.body.style.pointerEvents = "none"
    document.body.append(scrim, panel)
  }, { z: modalZ, rect: parked })

  // A short wait, and the assertion below reports the numbers whether the pet
  // yielded or not: a timeout here would hide WHICH stacking level lost.
  await page.waitForFunction((z) => {
    const node = document.querySelector('[data-testid="codevalanche-companion-pet"]')
    return node !== null && Number(getComputedStyle(node).zIndex) < z
  }, modalZ, { timeout: 4_000 }).catch(() => undefined)

  const yielded = Number(await zIndexOf())
  assert.ok(
    yielded < modalZ,
    `a parked pet stacks at ${yielded}, at or above the app's modal layer at ${modalZ}`,
  )

  const scrimPoint = { x: parked.x + 6, y: parked.y + 6 }
  const panelPoint = { x: parked.x + parked.width - 6, y: parked.y + 20 }
  const topmost = await page.evaluate((points: { x: number; y: number }[]) => points.map((point) => {
    const element = document.elementFromPoint(point.x, point.y)
    const petNode = document.querySelector('[data-testid="codevalanche-companion-pet"]')
    return {
      inPet: element !== null && petNode !== null && petNode.contains(element),
      id: element === null ? null : element.getAttribute("data-testid") ?? element.tagName.toLowerCase(),
    }
  }), [scrimPoint, panelPoint])
  assert.equal(topmost[0].inPet, false, `the pet is still the top thing under the dim: ${JSON.stringify(topmost[0])}`)
  assert.equal(topmost[0].id, "modal-scrim", "the dim must cover the pet, not the pet the dim")
  assert.equal(topmost[1].inPet, false, `the pet is still on top of the dialog: ${JSON.stringify(topmost[1])}`)
  assert.equal(topmost[1].id, "modal-confirm", "the dialog's own control must own its pixels")

  // The click a user aims at the dialog's button, straight through the pet.
  await page.mouse.click(panelPoint.x, panelPoint.y)
  assert.equal(
    await page.evaluate(() => (globalThis as unknown as { __modalClicks?: number }).__modalClicks ?? 0),
    1,
    "the click over the pet never reached the dialog's button",
  )
  await page.mouse.click(scrimPoint.x, scrimPoint.y)
  assert.equal(
    await page.getByTestId("codevalanche-companion-speech").count(),
    0,
    "a click aimed at the dialog also poked the pet",
  )
  assert.equal(await pet.getAttribute("data-companion-state"), "still")

  // THE KEYBOARD MUST NOT REACH IT EITHER. The focus is dropped to the start of
  // the document and walked forward: a decoration a modal is standing on is not
  // a tab stop, on any press. This is the `inert` attribute doing the work — the
  // one thing that takes a whole subtree out of hit-testing AND out of the tab
  // order at once, so the pet cannot be reached even by a modal with no scrim.
  await page.evaluate(() => {
    const active = document.activeElement
    if (active instanceof HTMLElement) active.blur()
  })
  for (let press = 1; press <= 6; press += 1) {
    await page.keyboard.press("Tab")
    const landed = await page.evaluate(() => {
      const petNode = document.querySelector('[data-testid="codevalanche-companion-pet"]')
      const active = document.activeElement
      return {
        inPet: petNode !== null && active !== null && petNode.contains(active),
        id: active === null ? null : active.getAttribute("data-testid") ?? active.tagName.toLowerCase(),
      }
    })
    assert.equal(landed.inPet, false, `Tab ${press} walked into the pet (${landed.id}) while a modal was open`)
  }
  assert.equal(await pet.evaluate((node) => node.hasAttribute("inert")), true, "the pet must go inert under a modal")

  // Yielding is not moving: nothing is written and the pet has not budged.
  const duringModal = await petRect(page)
  assert.ok(
    Math.abs(duringModal.x - parked.x) <= SLACK && Math.abs(duringModal.y - parked.y) <= SLACK,
    `the pet jumped to ${Math.round(duringModal.x)},${Math.round(duringModal.y)} when a dialog opened`,
  )
  assert.equal(await writeCount(page), writesBefore, "a dialog opening must never write to the settings file")

  // ---- and the dialog closes -----------------------------------------------
  await page.evaluate(() => {
    document.querySelector('[data-testid="modal-scrim"]')?.remove()
    document.querySelector('[data-testid="modal-panel"]')?.remove()
    document.body.style.pointerEvents = ""
  })
  await page.waitForFunction(() => {
    const node = document.querySelector('[data-testid="codevalanche-companion-pet"]')
    return node !== null && getComputedStyle(node).zIndex === "60"
  })
  assert.equal(await pet.evaluate((node) => node.hasAttribute("inert")), false, "the pet must come back when the dialog goes")
  await page.mouse.click(parked.x + parked.width / 2, parked.y + 28)
  await page.getByTestId("codevalanche-companion-speech").waitFor({ timeout: 3_000 }).catch(() => undefined)
  assert.equal(
    await page.getByTestId("codevalanche-companion-speech").count(),
    1,
    "with the dialog gone the pet must answer a poke again",
  )
  const after = await petRect(page)
  assert.ok(
    Math.abs(after.x - parked.x) <= SLACK && Math.abs(after.y - parked.y) <= SLACK,
    "the pet stands where it was left, dialog or no dialog",
  )
})

// ---------------------------------------------------------------------------
// Harness
// ---------------------------------------------------------------------------

let browserBundle: Promise<string> | undefined
function buildBrowserBundle(): Promise<string> {
  return browserBundle ??= buildCodevalancheChromiumBundle({
    entry: compileEntry().replace('require("pet")', 'require("@/app/studio/_components/CodevalancheStudioCompanionPet")'),
    stubsByModule: {
      "lib/localization/codevalancheStudioLocalization": localizationStub(),
      "lib/localization/codevalancheLocalizationRuntime": 'exports.useCodevalancheTextDirection = () => "ltr";',
    },
  })
}
/**
 * The composer stand-in: a controlled textarea that counts its own renders,
 * with the pet mounted beside it exactly as the real form mounts it — and, for
 * the drag tests, a transcript above it and the SAME keyboard-surface attribute
 * the real composer's textarea carries, which is how the pet finds the one
 * rectangle it must never sit on.
 *
 * `position` is the settings file, in a variable: the pet writes to it through
 * `onPositionChange` exactly as the composer's preference hook writes to the
 * settings PUT, `reload()` throws the tree away and builds it again from what
 * is stored (which is all a restart looks like from here), and `writes()` is
 * how a test proves that a RESIZE is not a move and never persists anything.
 */
function compileEntry(): string {
  return `
    const React = require("react");
    const { createRoot } = require("react-dom/client");
    const { CodevalancheStudioCompanionPet } = require("pet");

    let hostRenders = 0;
    let scores = [];
    let position = { mode: "composer-edge" };
    const writes = [];
    let root = null;
    let lastInput = null;

    function Harness(input) {
      const [hidden, setHidden] = React.useState(false);
      const [text, setValue] = React.useState("");
      const [stored, setStored] = React.useState(position);
      hostRenders += 1;
      const rows = [];
      for (let index = 0; index < (input.transcriptRows || 0); index += 1) {
        rows.push(React.createElement("p", {
          key: index,
          "data-testid": "transcript-row",
          style: { margin: 0, padding: "10px 24px", lineHeight: "20px" },
        }, "transcript line " + (index + 1)));
      }
      return React.createElement("div", {
        style: { display: "flex", flexDirection: "column", height: "100vh" },
      },
        React.createElement("div", {
          "data-testid": "transcript",
          style: { flex: "1 1 auto", overflowY: "auto" },
        }, rows),
        React.createElement("form", { style: { position: "relative", padding: "12px 24px" } },
          input.enabled && !hidden ? React.createElement(CodevalancheStudioCompanionPet, {
            companion: {
              enabled: true,
              petId: input.petId || "crownling",
              sounds: false,
              customSprite: null,
              scores: scores,
              position: stored,
            },
            isRunningAgent: Boolean(input.isRunningAgent),
            status: input.status || null,
            onPersistScores: (next) => { scores = next; },
            onHide: () => setHidden(true),
            onPositionChange: (next) => {
              position = next;
              writes.push(next);
              setStored(next);
            },
          }) : null,
          React.createElement("textarea", {
            "data-testid": "composer-input",
            "data-codevalanche-keyboard-surface": "composer",
            rows: 2,
            style: { width: "100%", boxSizing: "border-box", display: "block", resize: "none" },
            value: text,
            onChange: (event) => setValue(event.target.value),
          })));
    }

    globalThis.__companionHarness = {
      mount(input) {
        lastInput = input;
        if (input.position) position = input.position;
        if (!root) root = createRoot(document.getElementById("root"));
        root.render(React.createElement(Harness, input));
      },
      // A RESTART, as far as this component can tell: the tree is destroyed and
      // built again from the STORED position, which is what the composer does
      // when the app is relaunched and the settings read lands.
      reload() {
        if (root) { root.unmount(); root = null; }
        root = createRoot(document.getElementById("root"));
        root.render(React.createElement(Harness, lastInput));
      },
      hostRenders: () => hostRenders,
      scores: () => scores,
      position: () => position,
      writes: () => writes.slice(),
      clearWrites() { writes.length = 0; },
      typeIntoComposer(count) {
        const node = document.querySelector('[data-testid="composer-input"]');
        const setter = Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, "value").set;
        for (let index = 0; index < count; index += 1) {
          setter.call(node, node.value + "a");
          node.dispatchEvent(new Event("input", { bubbles: true }));
        }
        return node.value.length;
      },
    };
  `
}

function localizationStub(): string {
  return `
    const messages = {
      "studio.companion.hide": "Hide companion",
      "studio.companion.aria.pet": "Companion {name}. Click to poke.",
      "studio.companion.aria.play": "Play a game with {name}",
      "studio.companion.aria.close": "Close the games",
      "studio.companion.say.idle": "Take your time.",
      "studio.companion.say.idle2": "I'll be right here.",
      "studio.companion.say.working": "Working on it…",
      "studio.companion.say.working2": "Still going.",
      "studio.companion.say.waiting": "This one needs you.",
      "studio.companion.say.celebrate": "Done!",
      "studio.companion.say.worried": "That did not go well.",
      "studio.companion.say.asleep": "Zzz…",
      "studio.companion.say.poke1": "Hey!",
      "studio.companion.say.poke2": "That tickles.",
      "studio.companion.say.poke3": "Again?",
      "studio.companion.game.tictactoe": "Tic-tac-toe",
      "studio.companion.game.rps": "Rock, paper, scissors",
      "studio.companion.game.memory": "Memory pairs",
      "studio.companion.game.bug": "Catch the bug",
      "studio.companion.game.tiles": "Tile merge",
      "studio.companion.result.win": "You win.",
      "studio.companion.result.lose": "You lose.",
      "studio.companion.result.draw": "A draw.",
      "studio.companion.playAgain": "Play again",
      "studio.companion.best": "Best {value}",
      "studio.companion.streak": "Streak {value}",
      "studio.companion.score": "Score {value}",
      "studio.companion.runReady": "Your answer is ready above.",
      "studio.companion.rps.rock": "Rock",
      "studio.companion.rps.paper": "Paper",
      "studio.companion.rps.scissors": "Scissors",
      "studio.companion.tiles.hint": "Use the arrow keys.",
    };
    exports.translateCodevalancheStudio = (key, values) => {
      const template = messages[key];
      if (template === undefined) return key;
      if (!values) return template;
      return template.replace(/\\{(\\w+)\\}/g, (whole, name) =>
        Object.hasOwn(values, name) ? String(values[name]) : whole);
    };
  `
}

const COMPANION_STYLE_SOURCES = [
  path.join(STUDIO, "CodevalancheStudioCompanionPet.tsx"),
  path.join(STUDIO, "CodevalancheStudioCompanionGames.tsx"),
  path.join(STUDIO, "CodevalancheStudioCompanionGallery.tsx"),
]

function buildAppStylesheet(): Promise<string> { return motionRegressionCss() }

/** WCAG 2.1 relative luminance contrast, on the colours Chromium reports. */
function wcagContrast(a: string, b: string, behind?: string): number {
  const parse = (value: string) => {
    const rgb = parseCodevalancheCssColor(value)
    if (rgb) return rgb
    const srgb = /^color\(srgb ([\d.]+) ([\d.]+) ([\d.]+)(?:\s*\/\s*([\d.]+))?\)$/u.exec(value)
    if (srgb) return { red: Number(srgb[1]) * 255, green: Number(srgb[2]) * 255, blue: Number(srgb[3]) * 255, alpha: Number(srgb[4] ?? 1) }
    throw new Error(`cannot read the colour ${value}`)
  }
  const background = parse(b)
  const backdrop = behind === undefined ? undefined : parse(behind)
  if (backdrop && background.alpha < 1) assert.equal(backdrop.alpha, 1, "a translucent fill needs an opaque backdrop")
  const painted = backdrop ? compositeCodevalancheColor(background, backdrop) : background
  return codevalancheContrastRatio(compositeCodevalancheColor(parse(a), painted), painted)
}
