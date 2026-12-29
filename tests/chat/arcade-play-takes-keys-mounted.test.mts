import type { Page } from "@playwright/test"
import assert from "node:assert/strict"
import test from "node:test"
import { solve } from "../../lib/arcade/engine/index.ts"
import { examples } from "../../lib/arcade/contracts/v1.ts"
import { chromeOnly, mixPage } from "../helpers/mixBrowser.mts"

const MADE = "11111111-1111-4111-8111-111111111111"
const arrow = { L: "ArrowLeft", R: "ArrowRight", U: "ArrowUp", D: "ArrowDown", W: " " }[solve(examples[0])![0] as "L"]
const fixture = `
import { useMemo, useState } from "react"
import { createRoot } from "react-dom/client"
import Arcade from "./components/arcade/Arcade.tsx"
import { examples } from "./lib/arcade/contracts/v1.ts"
const beside = document.body.appendChild(document.createElement("section"))
const words = document.body.appendChild(document.createElement("textarea"))
words.id = "message"
const dock = { target: beside, claim: () => () => {} }, here = JSON.stringify(["w", "c"])
const Frame = ({ path, action, children }) => <main>{path?.map((step, at) => <button key={at} data-testid={at === path.length - 1 ? "board-back" : "board-back-home"} onClick={step.onClick}>{step.label}</button>)}{action}{children}</main>
const disk = new Map([["cv.arcade.v1.p.library.v1", JSON.stringify([{ id: "${MADE}", spec: examples[0], best: 0, conversation: here }])]])
const storage = { getItem: key => disk.get(key) ?? null, setItem: (key, value) => { disk.set(key, value) }, removeItem: key => { disk.delete(key) } }
const qa = window.qa = {}
function Window() {
  const [board, show] = useState(true), [action, act] = useState(), [agent, tell] = useState({})
  qa.tell = tell; qa.act = act; qa.show = show
  const page = useMemo(() => ({ active: board, presses: 0, show: () => show(true), leave: () => show(false), Frame }), [board])
  return <Arcade profileKey="p" locale="en" storage={storage} page={page} workshopDock={dock} action={action} agentConversationId={here} agentReady {...agent} onLaunchInAgent={async () => "accepted"} onClose={() => {}}/>
}
qa.workshop = () => { qa.show(false); qa.act({ workshop: { conversation: here } }) }
createRoot(document.getElementById("app")).render(<Window/>)
`
const arcade = (run: (page: Page) => Promise<void>) => () => mixPage(fixture, async page => {
  await page.locator('[data-game="merge"]').waitFor()
  await run(page)
}, [])
const moved = (page: Page, player: string) => page.waitForFunction(([player]) => {
  const board = document.querySelector<HTMLElement>(player)
  return board?.contains(document.activeElement) && document.querySelector(player + " [data-cell]") && board.dataset.turns
}, [player]).then(async turns => {
  const before = await turns.jsonValue()
  await page.keyboard.press(arrow)
  await page.waitForFunction(([player, before]) => document.querySelector<HTMLElement>(player)?.dataset.turns !== before, [player, String(before)])
})

test("the arrows move a made game right after Play, on its page and in the workshop", chromeOnly, arcade(async page => {
  await page.locator(`[data-creation="${MADE}"] button`).first().click()
  await page.getByTestId("game-page-play").click()
  await moved(page, "[data-running] [data-testid=workshop-player]")
  await page.evaluate("qa.workshop()")
  await page.getByTestId("arcade-pane").getByRole("button", { name: examples[0].title }).click()
  await page.getByTestId("workshop-test-game").click()
  await moved(page, "[data-testid=arcade-pane] [data-testid=workshop-player]")
}))

test("the agent's finished task, already seen, does not stop the game at Play; a question of his does", chromeOnly, arcade(async page => {
  await page.evaluate("qa.tell({ agentState: 'finished', agentEventId: '1' })")
  await page.locator(`[data-creation="${MADE}"] button`).first().click()
  await page.getByTestId("arcade-attention").waitFor()
  await page.getByTestId("game-page-play").click()
  await moved(page, "[data-running] [data-testid=workshop-player]")
  await page.evaluate("qa.tell({ agentState: 'needs_attention', agentEventId: '2' })")
  await page.getByTestId("arcade-resume").waitFor()
  await page.getByTestId("board-back").click()
  await page.getByTestId("game-page-play").click()
  assert.equal(await page.locator("[data-running]").getAttribute("data-paused"), "true")
  await page.getByTestId("arcade-resume").click()
  await page.waitForFunction(() => document.activeElement?.matches("[data-running] [data-testid=workshop-player]"))
}))

test("Play gives the keys to every game of the library", chromeOnly, arcade(async page => {
  const games = await page.locator("[data-game]").evaluateAll(all => [...new Set(all.map(one => (one as HTMLElement).dataset.game!))])
  assert.equal(games.length, 12)
  const without: string[] = []
  for (const game of games) {
    await page.locator(`[data-game="${game}"]`).first().click()
    await page.getByTestId("game-page-play").click()
    const inside = await page.waitForFunction(() => {
      const area = document.querySelector("[data-running]")
      return area?.contains(document.activeElement) && document.activeElement !== area
    }, undefined, { timeout: 4_000 }).then(() => true, () => false)
    if (!inside) without.push(game + ":" + await page.evaluate("document.activeElement.outerHTML.slice(0, 120)"))
    await page.getByTestId("board-back").click()
    await page.getByTestId("board-back").click()
    await page.locator(`[data-game="${game}"]`).first().waitFor()
  }
  assert.deepEqual(without, [])
}))

test("someone who writes a message keeps the keys, whatever the game does", chromeOnly, arcade(async page => {
  await page.locator(`[data-creation="${MADE}"] button`).first().click()
  // The words begin the moment the game's place appears.
  await page.evaluate(`new MutationObserver((_, watch) => { if (document.querySelector('[data-testid="arcade-dock"]')) { watch.disconnect(); document.getElementById("message").focus() } }).observe(document.body, { childList: true, subtree: true })`)
  await page.getByTestId("game-page-play").click()
  await page.getByTestId("arcade-resume").waitFor()
  await page.locator("[data-running] [data-testid=workshop-player]").waitFor()
  await page.keyboard.type("hello")
  assert.equal(await page.locator("#message").inputValue(), "hello")
  assert.equal(await page.evaluate("document.activeElement.id"), "message")
}))
