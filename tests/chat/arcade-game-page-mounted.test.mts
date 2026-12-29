import type { Page } from "@playwright/test"
import assert from "node:assert/strict"
import test from "node:test"
import { solve } from "../../lib/arcade/engine/index.ts"
import { examples } from "../../lib/arcade/contracts/v1.ts"
import { chromeOnly, mixPage } from "../helpers/mixBrowser.mts"

const MADE = "11111111-1111-4111-8111-111111111111"
const route = solve(examples[0])!
// The real Arcade with one game made in a conversation that no longer exists.
const fixture = `
import { useMemo, useState } from "react"
import { createRoot } from "react-dom/client"
import { flushSync } from "react-dom"
import Arcade from "./components/arcade/Arcade.tsx"
import { arcadePlaces } from "./app/studio/_components/codevalancheArcadePlaces.ts"
import { examples } from "./lib/arcade/contracts/v1.ts"
const beside = document.body.appendChild(document.createElement("section"))
const dock = { target: beside, claim: () => () => {} }
const Frame = ({ title, subtitle, path, action, search, filters, children }) => <main><h1>{title}</h1><p data-testid="subtitle">{subtitle}</p>{path?.map((step, at) => <button key={at} data-testid={at === path.length - 1 ? "board-back" : "board-back-home"} onClick={step.onClick}>{step.label}</button>)}{action}{search}{filters}{children}</main>
const disk = new Map([["cv.arcade.v1.p.library.v1", JSON.stringify([{ id: "${MADE}", spec: examples[0], best: 0, conversation: JSON.stringify(["w", "old"]) }])]])
const storage = { getItem: key => disk.get(key) ?? null, setItem: (key, value) => { disk.set(key, value) }, removeItem: key => { disk.delete(key) } }
const qa = window.qa = { conversations: [], allow: true, asked: 0, made: 0, dropped: 0, games: () => JSON.parse(disk.get("cv.arcade.v1.p.library.v1")) }
window.fetch = async (url, init) => {
  if (init?.method !== "POST" || !String(url).includes("/conversations")) return Response.json({ ok: true })
  qa.made++
  return Response.json({ ok: true, conversation: { id: "new", workspaceId: String(url).split("/workspaces/")[1].split("/")[0], title: "x", archived: false, createdAt: "2026-12-28T00:00:00Z", updatedAt: "2026-12-28T00:00:00Z" } })
}
function Window() {
  const [board, show] = useState(true), [here, go] = useState(JSON.stringify(["w", "c"])), [list, know] = useState([]), [action, act] = useState(), [project, own] = useState("w"), [put, putAway] = useState([]), [open, visit] = useState(true)
  qa.know = know; qa.here = here; qa.act = act; qa.own = own; qa.putAway = putAway
  const places = useMemo(() => arcadePlaces({ projects: project ? [{ id: project, name: "Shop" }] : [], archived: () => put, selected: { workspaceId: "w", conversationId: "c" }, conversations: () => list,
    mayOpen: () => { qa.asked++; return qa.allow }, projectMade() {}, reveal: (project, conversation) => {
      // A new conversation is shown after a wait, so the page is gone before Arcade hears of it.
      const move = () => { go(JSON.stringify([project, conversation])); show(false) }
      if (conversation === "new") flushSync(move); else move()
    } }, { current: undefined }), [list, project, put])
  const page = useMemo(() => ({ active: board, presses: 0, show: () => show(true), leave: () => show(false), Frame }), [board])
  qa.show = next => { show(next); visit(true) }
  return (board || open) && <Arcade profileKey="p" locale="en" storage={storage} page={page} places={places} workshopDock={dock} action={action} agentConversationId={here} agentReady
    onLaunchInAgent={async () => "accepted"} onClose={() => { qa.dropped++; visit(false) }}/>
}
createRoot(document.getElementById("app")).render(<Window/>)
`
const arcade = (run: (page: Page) => Promise<void>) => () => mixPage(fixture, async page => {
  await page.locator('[data-game="merge"]').waitFor()
  await run(page)
}, [])
const running = (page: Page) => page.getByTestId("arcade-dock").count()
const heading = (page: Page) => page.locator("h1").textContent()
const fact = (page: Page, name: string) => page.locator("dl > div", { hasText: name }).locator("dd").textContent()
const made = (page: Page) => page.locator(`[data-creation="${MADE}"] button`).first()

test("a game in the list opens its page, Play starts it, and the way back is the page and then the list", chromeOnly, arcade(async page => {
  await page.locator('[data-game="merge"]').click()
  await page.getByTestId("arcade-game-page").waitFor()
  assert.equal(await running(page), 0)
  assert.equal(await fact(page, "Last played"), "–")
  assert.equal(await fact(page, "Progress"), "Not started")
  assert.equal(await page.getByTestId("arcade-more-games").locator("article").count(), 4)
  assert.equal(await page.evaluate("document.activeElement.dataset.testid"), "game-page-play")
  await page.getByTestId("game-page-play").click()
  await page.getByTestId("arcade-dock").waitFor()
  assert.equal(await heading(page), "Playing")
  await page.getByTestId("board-back").click()
  await page.getByTestId("arcade-game-page").waitFor()
  assert.equal(await running(page), 0)
  assert.equal(await fact(page, "Last played"), "today")
  await page.keyboard.press("Escape")
  await page.locator('[data-game="merge"]').waitFor()
  assert.equal(await page.evaluate("document.activeElement.dataset.game"), "merge")
}))

test("the daily challenge and another game are pages too, and the large button still starts at once", chromeOnly, arcade(async page => {
  await page.getByTestId("arcade-daily").click()
  await page.getByTestId("arcade-game-page").waitFor()
  assert.equal(await running(page), 0)
  await page.locator('[data-more="reef"]').click()
  await page.getByTestId("game-page-like").click()
  assert.equal(await page.getByTestId("game-page-like").getAttribute("aria-pressed"), "true")
  await page.getByTestId("board-back").click()
  await page.getByTestId("arcade-play").click()
  await page.getByTestId("arcade-dock").waitFor()
}))

test("a game kept in the corner goes on while other pages are read", chromeOnly, arcade(async page => {
  await page.getByTestId("arcade-play").click()
  await page.getByTestId("arcade-corner").click()
  await page.evaluate("qa.show(true)")
  await page.getByTestId("board-back").click()
  await page.locator('[data-game="reef"]').click()
  await page.getByTestId("arcade-game-page").waitFor()
  await page.getByTestId("board-back").click()
  await page.locator('[data-game="reef"]').waitFor()
  assert.equal(await running(page), 1)
}))

test("a made game is played, pictured and changed after its conversation was deleted", chromeOnly, arcade(async page => {
  await made(page).click()
  await page.getByTestId("game-page-gone").waitFor()
  assert.equal(await page.getByTestId("reel-dot").count(), 0)
  await page.getByTestId("game-page-play").click()
  await page.getByTestId("workshop-player").focus()
  const keys: Record<string, string> = { L: "ArrowLeft", R: "ArrowRight", U: "ArrowUp", D: "ArrowDown", W: "Space" }
  for (let at = 0; at < 3; at++) {
    await page.keyboard.press(keys[route[at]])
    await page.waitForFunction(count => JSON.parse((window as unknown as { qa: { games(): { progress: string }[] } }).qa.games()[0].progress).moves.length === count, at + 1)
  }
  await page.getByTestId("board-back").click()
  assert.equal(await page.getByTestId("arcade-played-board").getAttribute("data-moves"), route.slice(0, 3))
  assert.equal(await page.getByTestId("reel-dot").count(), 2)
  assert.equal(await fact(page, "Progress"), "Saved")
  // Unfinished work elsewhere says no before anything is made.
  await page.evaluate("qa.allow = false")
  await page.getByTestId("game-page-change").click()
  await page.locator("main").waitFor({ state: "detached" })
  assert.equal(await page.evaluate("qa.made"), 0)
  // With nothing on its way the host drops Arcade: it comes back on its list.
  await page.waitForFunction("qa.dropped === 1")
  await page.evaluate(() => new Promise<void>(done => requestAnimationFrame(() => requestAnimationFrame(() => done()))))
  await page.evaluate("qa.allow = true; qa.show(true)")
  await made(page).click()
  await page.getByTestId("game-page-change").click()
  await page.getByTestId("arcade-pane").waitFor()
  assert.equal(await page.evaluate("qa.made"), 1)
  assert.equal(await page.evaluate("qa.here"), JSON.stringify(["w", "new"]))
  assert.equal(await page.evaluate("qa.games()[0].conversation"), JSON.stringify(["w", "new"]))
}))

test("a made game whose project is gone too is changed where a new game would go, never in the conversation on screen", chromeOnly, arcade(async page => {
  // No project known yet says nothing about this one.
  await page.evaluate("qa.own('')")
  await made(page).click()
  await page.getByTestId("arcade-game-page").waitFor()
  assert.equal(await page.getByTestId("game-page-gone").count(), 0)
  await page.evaluate(`localStorage.setItem("codevalanche-studio:project-kinds:v1", JSON.stringify({ other: { kind: "game", tools: [] } })); qa.own("other")`)
  await page.getByTestId("game-page-gone").waitFor()
  await page.getByTestId("game-page-change").click()
  await page.getByTestId("arcade-pane").waitFor()
  assert.equal(await page.evaluate("qa.made"), 1)
  assert.equal(await page.evaluate("qa.here"), JSON.stringify(["other", "new"]))
  assert.equal(await page.evaluate("qa.games()[0].conversation"), JSON.stringify(["other", "new"]))
}))

test("a made game whose project is archived is changed in its own conversation, and nothing says it was deleted", chromeOnly, arcade(async page => {
  await page.evaluate(`qa.own("other"); qa.putAway([{ id: "w", name: "Shop" }]); qa.know(null)`)
  await made(page).click()
  await page.getByTestId("arcade-game-page").waitFor()
  assert.equal(await page.getByTestId("game-page-gone").count(), 0)
  await page.evaluate(`qa.know([{ id: "old", title: "Star hunt", archived: false }])`)
  assert.equal(await page.getByTestId("game-page-conversation").textContent(), "Star hunt")
  await page.getByTestId("game-page-change").click()
  await page.getByTestId("arcade-pane").waitFor()
  assert.equal(await page.evaluate("qa.made"), 0)
  assert.equal(await page.evaluate("qa.here"), JSON.stringify(["w", "old"]))
}))

test("a made game leads to the conversation it came from, and is deleted only after a second press", chromeOnly, arcade(async page => {
  await page.evaluate(`qa.know([{ id: "old", title: "Star hunt", archived: false }])`)
  await made(page).click()
  await page.getByTestId("game-page-conversation").waitFor()
  assert.equal(await page.getByTestId("game-page-conversation").textContent(), "Star hunt")
  assert.equal(await page.getByTestId("subtitle").textContent(), "Your game · Shop")
  await page.getByTestId("created-remove").click()
  assert.equal(await page.evaluate("qa.games().length"), 1)
  await page.getByTestId("created-remove").click()
  await page.locator('[data-game="merge"]').waitFor()
  assert.equal(await page.evaluate("qa.games().length"), 0)
}))

test("the card in a conversation opens the page of its game", chromeOnly, arcade(async page => {
  await page.evaluate(level => (window as unknown as { qa: { act(action: unknown): void } }).qa.act({ message: { agentConversationId: JSON.stringify(["w", "c"]), generatedRequestId: "ARCADE_BUILD_11111111-1111-4111-8111-111111111111", generatedLevel: level } }), JSON.stringify(examples[1]))
  await page.getByTestId("arcade-game-page").waitFor()
  assert.equal(await heading(page), examples[1].title)
  assert.equal(await running(page), 0)
}))

test("pictures move on, wait under the pointer and stay still with reduced motion", chromeOnly, () => mixPage(fixture, async page => {
  const at = () => page.getByTestId("game-reel").getAttribute("data-at")
  await page.locator('[data-game="merge"]').waitFor()
  await page.clock.install()
  await page.locator('[data-game="merge"]').click()
  await page.getByTestId("game-reel").waitFor()
  await page.mouse.move(0, 0)
  await page.clock.runFor(4600)
  assert.equal(await at(), "1")
  await page.getByTestId("game-reel").hover()
  await page.clock.runFor(10_000)
  assert.equal(await at(), "1")
  await page.getByTestId("reel-next").click()
  await page.getByTestId("reel-next").click()
  assert.equal(await at(), "0")
  await page.emulateMedia({ reducedMotion: "reduce" })
  await page.getByTestId("board-back").click()
  await page.locator('[data-game="merge"]').click()
  await page.mouse.move(0, 0)
  await page.clock.runFor(10_000)
  assert.equal(await at(), "0")
}, []))
