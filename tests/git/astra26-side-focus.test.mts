import assert from "node:assert/strict"
import test from "node:test"
import { buildCodevalancheChromiumBundle, CODEVALANCHE_ENGLISH_STUDIO_TRANSLATOR_STUB, openCodevalancheChromiumBundle } from "../_helpers/codevalancheChromiumComponentBundle.mts"
import { onboardingBrowserCss } from "../components/onboardingBrowserFixture.mts"
import { shotsFolder } from "../_helpers/shotsFolder.mts"

test("keyboard focus fits the side chat tab strip at 100%, 125% and 150%, including after Retry", async t => {
  const script = await buildCodevalancheChromiumBundle({
    stubsBySpec: { "next/dynamic": "module.exports = () => () => null;" },
    stubsByModule: {
      "lib/localization/codevalancheLocalizationRuntime": "exports.useCodevalancheTextDirection = () => 'ltr';",
      "lib/codevalanche/errorReports/codevalancheErrorReports": "exports.recordCodevalancheError = () => {};",
      "app/studio/_components/CodevalancheStudioGitChangesPanel": "exports.CodevalancheStudioGitChangesPanel = () => null;",
      "app/studio/_components/CodevalancheStudioArtifactsPane": "exports.CodevalancheStudioArtifactsPane = () => null;",
      "app/studio/_components/containers/FileEditorContainer": "exports.FileEditorContainer = () => null;",
      "lib/localization/codevalancheStudioLocalization": CODEVALANCHE_ENGLISH_STUDIO_TRANSLATOR_STUB,
      "app/studio/_components/CodevalancheAppIconBadge": "exports.useAppIconBadgeCurrentConversation = () => {};",
      "app/studio/_components/containers/AgentChatContainer": "exports.AgentChatContainer = () => null;",
    },
    entry: `
      import React from "react"
      import { createRoot } from "react-dom/client"
      import { CodevalancheStudioSideChatPanel } from "@/app/studio/_components/CodevalancheStudioSideChatPanel"
      import { useCodevalancheStudioSideChat } from "@/app/studio/_components/containers/useCodevalancheStudioSideChat"
      import { CodevalancheStudioPaneContent } from "@/app/studio/_components/CodevalancheStudioPaneContent"
      import { writeCodevalancheStudioSideChatTabs, addCodevalancheStudioSideChatTab as add, CODEVALANCHE_STUDIO_SIDE_CHAT_TABS_EMPTY as EMPTY } from "@/app/studio/_components/codevalancheStudioSideChatTabs"
      writeCodevalancheStudioSideChatTabs("w", add(add(EMPTY, "main", "side-a"), "main", "side-b"), localStorage)
      const conversations = [{id:"main",title:"Layout"}, {id:"side-b",title:"Spacing",sideChat:true, forkedFromConversationId:"main"}]
      window.reads = []
      window.fetch = async (input, init) => {
        const path = new URL(String(input), location.href).pathname
        window.reads.push((init?.method ?? "GET") + " " + path)
        if (!window.retry) return Response.json({ok:false, error:"disk_busy"}, {status:503})
        await new Promise(resolve => { window.completeRead = resolve })
        return Response.json({ok:true,report:{conversationId:"side-b",entries:[],entryTotal:0},agentLoopHistory:[]})
      }
      function App(){
        const [active, select] = React.useState("side-b")
        const controller = useCodevalancheStudioSideChat({workspaceId:"w",conversationId:"main",conversations,
          isActive:true,activeTabId:active,onActiveTabChange:select})
        return <section data-codevalanche-pane="chat" data-editor={controller.conversationId}>
          <CodevalancheStudioPaneContent kind="chat" selectedWorkspaceId="w" sideChat={controller} controls={null}
            sideChatActiveId={active} sideChatUnread={new Set()} onLastSideChatClosed={() => {}}
            renderSideChat={() => <CodevalancheStudioSideChatPanel controller={controller}
              selectedWorkspace={{id:"w"}} conversations={conversations} />} />
        </section>
      }
      createRoot(document.getElementById("root")).render(<App/>)
      window.__ready = true
    `,
  })
  const { page, errors } = await openCodevalancheChromiumBundle(t, script, {
    initialCss: await onboardingBrowserCss(), language: "en", theme: "light", viewport: { width: 420, height: 312 },
  })
  type Fixture = typeof window & { reads: string[]; retry: boolean; completeRead(): void }
  const tab = page.getByRole("tab", {name:"Chat 2"})
  const retry = page.getByRole("button", {name:"Retry",exact:true})
  const clipped: string[] = []
  async function inspect(step: string) {
    const bounds = await page.evaluate(async () => {
      const field = document.activeElement as HTMLElement
      const strip = field.closest('[role="tablist"]')
      if (!strip) return null
      await Promise.allSettled(field.getAnimations().filter(a => a instanceof CSSTransition).map(a => a.finished))
      const style = getComputedStyle(field)
      const rect = field.getBoundingClientRect()
      const track = strip.getBoundingClientRect()
      const zoom = parseFloat(getComputedStyle(document.documentElement).zoom) || 1
      // The shared focus ring is a zero-offset shadow. Measure its actual spread;
      // rounded edges can look intact even when the horizontal strokes are cut off.
      const spreads = style.boxShadow.split(/,(?![^(]*\))/).flatMap(shadow => {
        if (shadow.includes("inset") || shadow.includes("rgba(0, 0, 0, 0)")) return []
        const lengths = shadow.match(/-?[\d.]+px/g)?.map(parseFloat)
        return lengths?.length === 4 && lengths[0] === 0 && lengths[1] === 0 ? [lengths[3]!] : []
      })
      const outer = Math.max(0, ...spreads) * zoom
      return { key: field.dataset.codevalanchePaneFocus, visible: field.matches(":focus-visible"),
        shadow: style.boxShadow, outer,
        clips: getComputedStyle(strip).overflowY !== "visible",
        top: rect.top - track.top, bottom: track.bottom - rect.bottom }
    })
    if (!bounds) return
    t.diagnostic(JSON.stringify({step, ...bounds}))
    assert.ok(bounds.visible && bounds.shadow !== "none", step + " has a keyboard focus cue")
    if (bounds.clips && Math.min(bounds.top, bounds.bottom) + 0.5 < bounds.outer) clipped.push(step)
  }
  for (const scale of [100, 125, 150]) {
    if (scale !== 100) await page.reload()
    await retry.waitFor()
    await page.evaluate(percent => { document.documentElement.style.zoom = percent + "%" }, scale)
    for (let i = 0; i < 7; i++) {
      if (await retry.evaluate(el => document.activeElement === el)) break
      await page.keyboard.press("Tab")
      await inspect(scale + "-tab-" + i)
    }
    assert.ok(await retry.evaluate(el => document.activeElement === el), "Retry is reachable with Tab")
    if (shotsFolder) await page.screenshot({path: shotsFolder + "/side-focus-" + scale + "-1.png", animations:"disabled"})
    await page.evaluate(() => { (window as Fixture).retry = true })
    await page.keyboard.press("Enter")
    await page.getByTestId("codevalanche-studio-side-chat-loading").getByRole("status").waitFor()
    assert.ok(await tab.evaluate(el => document.activeElement === el))
    await inspect(scale + "-retry")
    if (shotsFolder) await page.screenshot({path: shotsFolder + "/side-focus-" + scale + "-2.png", animations:"disabled"})
    await page.evaluate(() => (window as Fixture).completeRead())
    await page.getByTestId("codevalanche-studio-side-chat-copy").waitFor()
    assert.equal(await page.locator('[data-codevalanche-pane="chat"]').getAttribute("data-editor"), "side-b")
    assert.equal(await tab.getAttribute("aria-selected"), "true")
    assert.ok(await tab.evaluate(el => document.activeElement === el))
    await inspect(scale + "-loaded")
    if (shotsFolder) await page.screenshot({path: shotsFolder + "/side-focus-" + scale + "-3.png", animations:"disabled"})
    const reads = await page.evaluate(() => (window as Fixture).reads)
    assert.equal(reads.length, 2)
    for (const read of reads) assert.match(read, /^GET .*\/side-b\/report$/)
  }
  assert.deepEqual(errors, [])
  assert.deepEqual(clipped, [], "the tab strip must leave room for both horizontal strokes of the focus ring")
})
