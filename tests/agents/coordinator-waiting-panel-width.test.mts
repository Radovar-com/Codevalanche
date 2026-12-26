// The Coordinator's "Waiting on you" panel (Maintainer, 22 Dec 2026): a long agent name in the rows under the
// decisions made every card wider than the panel, so the card's right edge and its text were cut.
// Mounted in real Chromium with the app's stylesheet: nothing in the panel reaches past its visible width.
import { getEnvironment } from "../../lib/config/environment.ts"
import test from "node:test"
import assert from "node:assert/strict"
import { mkdir } from "node:fs/promises"
import type { Page } from "@playwright/test"
import { mountU1a, u1aTask } from "../_helpers/n10U1aMount.mts"

const LONG_PATH = "C:\\Work\\SampleApp\\working-copies\\independent-check\\reports\\2026-12-08\\benchmark-ademark-windows-laborator-complet-final.json"
const LONG_TITLE = "Verificare independentă 8 dec: ramura 1182, benchmark, cele trei probe de viteză și raportul final 1.1.82"
const refused = (id: string, title: string, note: string) => u1aTask(id, title, null, "accept_or_send_back",
  { check: { outcome: "refused", note, tests: null, round: 1 } })
const row = (id: string, title: string, group: string) => u1aTask(id, title, null, null, { ownerStatus: { group, ownerNeed: null } })
const tasks = [
  refused("a1", LONG_TITLE, "Report delivered as partial by design: the benchmark could not run (app open, single-instance lock, EXEs not unpacked, script reads fields the app no longer writes); ADEMark not in the repo."),
  refused("a2", "Diagnoză voce: texte inventate, fundal, ecou", `Read ${LONG_PATH} in full. ${"x".repeat(120)}`),
  row("w1", LONG_TITLE, "working"), row("c1", `${LONG_TITLE} ${"y".repeat(60)}`, "to_check"), row("f1", LONG_TITLE, "can_close"),
]

async function openPanel(page: Page, scale: number) {
  await page.evaluate(value => document.documentElement.style.setProperty("--ui-text-scale", String(value)), scale)
  await page.getByTestId("coordinator-decisions-toggle").click()
  await page.getByTestId("decision-card").first().waitFor()
  await page.getByTestId("worker-dock-show-finished").click()
  await page.getByTestId("worker-dock-finished").waitFor()
  await page.getByTestId("coordinator-decisions-scroll").evaluate(panel => panel.scrollTo(0, 0))
  await page.evaluate(() => Promise.all(document.getAnimations().filter(a => a.effect?.getTiming().iterations !== Infinity).map(a => a.finished.catch(() => {}))))
}

/** Every box and every drawn line of text that passes the panel's visible inner width. */
const overflowing = (page: Page) => page.getByTestId("coordinator-decisions-scroll").evaluate(panel => {
  const frame = panel.getBoundingClientRect(), style = getComputedStyle(panel)
  // Boxes are measured on screen; widths and paddings are before the owner's text size (a zoom).
  const zoom = frame.width / (panel as HTMLElement).offsetWidth
  const left = frame.left + zoom * parseFloat(style.paddingLeft) - 1, right = frame.left + zoom * (panel.clientWidth - parseFloat(style.paddingRight)) + 1
  const out: string[] = panel.scrollWidth > panel.clientWidth ? [`panel scrolls sideways: ${panel.scrollWidth} > ${panel.clientWidth}`] : []
  const say = (el: Element, box: DOMRect) => out.push(`${el.getAttribute("data-testid") ?? el.className}: ${Math.round(box.left)}..${Math.round(box.right)} outside ${Math.round(left)}..${Math.round(right)}`)
  for (const el of panel.querySelectorAll("*")) {
    const box = el.getBoundingClientRect()
    if (box.width && (box.left < left || box.right > right)) say(el, box)
  }
  // The words of a card wrap; they are never cut by an ellipsis or a clipped box.
  for (const card of panel.querySelectorAll('[data-testid="decision-card"]')) {
    const words = document.createRange()
    words.selectNodeContents(card)
    for (const box of words.getClientRects()) if (box.width && (box.left < left || box.right > right)) say(card, box)
    for (const el of card.querySelectorAll("*")) if (getComputedStyle(el).textOverflow === "ellipsis" && el.scrollWidth > el.clientWidth) out.push(`cut: ${el.textContent}`)
  }
  return out
})

for (const [width, height, scale, theme] of [[1180, 800, 1, "dark"], [1180, 800, 1.5, "light"], [360, 800, 1, "light"], [360, 800, 1.5, "dark"], [900, 420, 1.5, "dark"]] as const)
  test(`waiting_panel_cards_fit_its_width_${width}x${height}_text_${scale}`, async t => {
    const { page } = await mountU1a(t, { tasks, panel: true, elsewhere: [{ workspaceId: "w2", name: `${LONG_TITLE} ${LONG_TITLE}`, count: 2 }], theme, width, height })
    await openPanel(page, scale)
    if (getEnvironment().U1A_SHOTS) {
      await mkdir(getEnvironment().U1A_SHOTS, { recursive: true })
      await page.screenshot({ path: `${getEnvironment().U1A_SHOTS}/${width}x${height}-${scale}.png` })
    }
    assert.equal(await page.getByTestId("decision-card").count(), 2)
    assert.equal(await page.getByTestId("worker-dock-row").count(), 3, "working, to check and finished rows are all on screen")
    assert.deepEqual(await overflowing(page), [])
    // The panel itself stays inside the window, also at a large text size in a narrow window.
    const outside = await page.getByTestId("coordinator-decisions-panel").evaluate(el => {
      const box = el.getBoundingClientRect()
      return box.left < 0 || box.top < 0 || box.right > innerWidth || box.bottom > innerHeight ? box.toJSON() : null
    })
    assert.equal(outside, null)
    // Its size comes from the role tokens in globals.css: 22.5rem wide when the window has room.
    if (width === 1180) assert.equal(await page.getByTestId("coordinator-decisions-panel").evaluate(el => (el as HTMLElement).offsetWidth), 360)
    // A long agent name in a row still ends in an ellipsis beside its whole status.
    const title = page.locator('[data-testid="worker-dock-row"][data-status="working"] .cv-sb-decision-row-title')
    assert.ok(await title.evaluate(el => el.scrollWidth > el.clientWidth && el.clientWidth > 0))
  })
