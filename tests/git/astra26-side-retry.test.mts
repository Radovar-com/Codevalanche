import assert from "node:assert/strict"
import test from "node:test"
import { buildCodevalancheChromiumBundle, CODEVALANCHE_ENGLISH_STUDIO_TRANSLATOR_STUB, openCodevalancheChromiumBundle } from "../_helpers/codevalancheChromiumComponentBundle.mts"
import { onboardingBrowserCss } from "../components/onboardingBrowserFixture.mts"
import { shotsFolder } from "../_helpers/shotsFolder.mts"

test("side chat says what failed once, then Retry reads only the selected chat", async t => {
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
    initialCss: await onboardingBrowserCss(), language: "en", theme: "light", viewport: { width: 490, height: 222 },
  })
  type Fixture = typeof window & { reads: string[]; retry: boolean; completeRead(): void }
  const alert = page.getByTestId("codevalanche-studio-side-chat-error")
  await alert.waitFor()
  assert.equal(await alert.getAttribute("role"), "alert")
  const pane = page.locator('[data-codevalanche-pane="chat"]')
  const tab = page.getByRole("tab", { name: "Chat 2" })
  const snapshot = () => tab.evaluate(el => ({
    selected: el.getAttribute("aria-selected"), tabIndex: (el as HTMLElement).tabIndex,
    focused: document.activeElement === el,
  }))
  const failed = await snapshot()
  assert.equal(await pane.getAttribute("data-editor"), null)
  const button = alert.getByRole("button")
  await button.focus()
  const label = await button.innerText()
  const message = await alert.evaluate(element => {
    const copy = element.cloneNode(true) as HTMLElement
    copy.querySelectorAll("button, svg").forEach(control => control.remove())
    return copy.textContent?.trim()
  })
  if (shotsFolder) await page.screenshot({path: shotsFolder + "/side-retry-1.png", animations: "disabled"})
  const initial = await page.evaluate(() => {
    const fixture = window as Fixture
    fixture.retry = true
    return fixture.reads.slice()
  })
  await button.press("Enter")
  await page.getByTestId("codevalanche-studio-side-chat-loading").getByRole("status").waitFor()
  const loading = await snapshot()
  assert.equal(await pane.getAttribute("data-editor"), null)
  assert.equal(await alert.count(), 0)
  if (shotsFolder) await page.screenshot({path: shotsFolder + "/side-retry-2.png"})
  await page.evaluate(() => (window as Fixture).completeRead())
  await page.getByTestId("codevalanche-studio-side-chat-copy").waitFor()
  assert.equal(await page.getByRole("tab", { name: "Chat 2" }).getAttribute("aria-selected"), "true")
  if (shotsFolder) await page.screenshot({path: shotsFolder + "/side-retry-3.png"})
  assert.equal(initial.length, 1)
  assert.match(initial[0]!, /^GET .*\/side-b\/report$/)
  assert.deepEqual(await page.evaluate(() => (window as Fixture).reads), [initial[0], initial[0]])
  assert.deepEqual(errors, [])
  assert.equal(await pane.getAttribute("data-editor"), "side-b")
  const ready = await snapshot()
  const selected = { selected: "true", tabIndex: 0, focused: true }
  assert.deepEqual({ failed, loading, ready }, { failed: { ...selected, focused: false }, loading: selected, ready: selected })
  assert.deepEqual({label, message}, {label: "Retry", message: "Couldn't load this chat."})
})
