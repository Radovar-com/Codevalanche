import type { Page } from "@playwright/test"
import type { Plugin } from "esbuild"
import assert from "node:assert/strict"
import test from "node:test"
import { chromeOnly, mixPage } from "../helpers/mixBrowser.mts"

// The real place beside the chat, the real bar and the real video editor. Only its sound desk is synthetic: it says when there is a cut to lose.
const fixture = `
import { useContext, useState } from "react"
import { createRoot } from "react-dom/client"
import { createPortal } from "react-dom"
import Editor from "./app/studio/_components/video/Editor.tsx"
import { confirmStudioMixNavigation } from "./app/studio/_components/codevalancheStudioMixProtection.ts"
import { CodevalancheStudioPaneWorkspace } from "./app/studio/_components/CodevalancheStudioPaneWorkspace.tsx"
import { CodevalancheStudioPaneBar } from "./app/studio/_components/CodevalancheStudioPaneBar.tsx"
import { TooltipProvider } from "./components/ui/tooltip.tsx"
import { StudioCreativeDock } from "./app/studio/_components/studioCreativeDock.ts"
import { bindArcadeStudio, useArcadeWorkshopRequest } from "./app/studio/_components/codevalancheArcadeEntry.ts"
import { writeCodevalancheStudioProjectSetup } from "./app/studio/_components/codevalancheStudioProjectKind.ts"
import { useWorkshopTarget } from "./components/arcade/workshop/useWorkshopTarget.ts"
const qa = window.qa = { leave: confirmStudioMixNavigation }
writeCodevalancheStudioProjectSetup("a", { kind: "game", tools: ["files", "game"] })
bindArcadeStudio({ projects: [], selected: { workspaceId: "a", conversationId: "c" }, conversations: () => [], mayOpen: () => true, projectMade() {}, reveal() {} })
function Workshop() {
  const place = useWorkshopTarget(useContext(StudioCreativeDock), !!useArcadeWorkshopRequest(), () => {})
  return place ? createPortal(<div data-testid="workshop">Workshop</div>, place) : place === null ? <p data-testid="over-the-app">Over</p> : null
}
const panes = { anyOpen: false, narrow: false, layout: { root: null, maximized: null, regionRatio: .5 }, openKinds: [], content: { width: 1200 }, contentAreaRef: { current: null }, regionRef: { current: null }, regionSize: null }
function Window() {
  const [video, edit] = useState("open")
  qa.close = () => edit("closed")
  return <CodevalancheStudioPaneWorkspace panes={panes} workspaceId="a" bar={<CodevalancheStudioPaneBar selectedWorkspaceId="a" mix={{ active: video === "open", open() {} }} presentKinds={[]} openKinds={[]}
    badges={{ changedFileCount: 0, terminalBusy: false, sideChatUnread: false }} onToggle={() => {}}/>}>{video === "open" && <Editor locale="en" scope="s" project={{}} onClose={qa.close}/>}<Workshop/></CodevalancheStudioPaneWorkspace>
}
qa.start = () => createRoot(document.getElementById("app")).render(<TooltipProvider><Window/></TooltipProvider>)
`
const desk: Plugin = { name: "desk", setup(build) {
  build.onLoad({ filter: /audio[\\/]AudioDesk\.tsx$/ }, () => ({ loader: "tsx", contents: `
    import { useLayoutEffect } from "react"
    export function AudioDesk({ dirty, onBack }) {
      useLayoutEffect(() => { dirty.current = true })
      return <button type="button" onClick={onBack} data-testid="sound-back">Sound</button>
    }` }))
} }
const beside = (run: (page: Page) => Promise<void>) => () => mixPage(fixture, async page => {
  await page.evaluate("qa.start()")
  await page.getByTestId("codevalanche-pane-bar-game").waitFor()
  await run(page)
}, [desk])
const cutSound = async (page: Page) => {
  await page.locator('input[type="file"][accept*="wav"], input[type="file"][accept*="audio"]').setInputFiles({ name: "a.wav", mimeType: "audio/wav", buffer: Buffer.from("sound") })
  await page.getByTestId("sound-back").waitFor()
}
const game = (page: Page) => page.getByTestId("codevalanche-pane-bar-game").click()
const question = (page: Page, answer: "stay" | "discard") => page.getByTestId("clip-question-" + answer).click()
const noWorkshop = async (page: Page) => {
  await page.locator('[data-testid="studio-creative-pane"]:not([data-tool])').waitFor({ state: "attached" })
  assert.equal(await page.getByTestId("workshop").count() + await page.getByTestId("over-the-app").count(), 0)
}

test("Game puts the video editor away and opens the workshop in its place", chromeOnly, beside(async page => {
  await game(page)
  await page.getByTestId("workshop").waitFor()
  assert.equal(await page.getByTestId("over-the-app").count(), 0)
}))

test("Game opens the workshop once the person drops the sound they were cutting", chromeOnly, beside(async page => {
  await cutSound(page)
  await game(page)
  await question(page, "discard")
  await page.getByTestId("workshop").waitFor()
  assert.equal(await page.getByTestId("sound-back").count(), 0)
}))

test("keeping the sound opens nothing later", chromeOnly, beside(async page => {
  await cutSound(page)
  await game(page)
  await question(page, "stay")
  await page.evaluate("qa.close()")
  await noWorkshop(page)
}))

test("a conversation change with the question unanswered opens no workshop", chromeOnly, beside(async page => {
  await cutSound(page)
  await game(page)
  await page.getByTestId("clip-question").waitFor()
  await page.evaluate("qa.close()")
  await noWorkshop(page)
}))

test("another way out asked after Game takes its place, and no workshop opens when the conversation changes later", chromeOnly, beside(async page => {
  await cutSound(page)
  await game(page)
  await page.getByTestId("clip-question").waitFor()
  assert.equal(await page.evaluate("qa.leave()"), false)
  await question(page, "discard")
  await page.getByTestId("sound-back").waitFor({ state: "detached" })
  assert.equal(await page.evaluate("qa.leave()"), true)
  await page.evaluate("qa.close()")
  await noWorkshop(page)
}))

test("the question about the sound is in sight even when the video editor is set aside", chromeOnly, beside(async page => {
  await page.addStyleTag({ path: "app/studio-creative-dock.css" })
  await cutSound(page)
  await page.getByTestId("studio-creative-park").click()
  await page.getByTestId("studio-creative-frame").waitFor({ state: "hidden" })
  assert.equal(await page.evaluate("qa.leave()"), false)
  await page.getByTestId("clip-question").waitFor({ state: "visible", timeout: 3000 })
  await question(page, "stay")
  assert.equal(await page.getByTestId("sound-back").count(), 1)
}))
