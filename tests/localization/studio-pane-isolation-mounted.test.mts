// P17. The real split, portal, pane switch and tab headers. Only the editor, chat
// payloads and native services are replaced with deterministic failure points.
import assert from "node:assert/strict"
import test, { after } from "node:test"
import { chromium } from "playwright"
import {
  buildCodevalancheChromiumBundle, openCodevalancheChromiumBundle,
  CODEVALANCHE_ENGLISH_STUDIO_TRANSLATOR_STUB, CODEVALANCHE_ICON_STUB,
} from "../_helpers/codevalancheChromiumComponentBundle.mts"

const entry = `
import React from "react"
import { createRoot } from "react-dom/client"
import { CodevalancheStudioPaneHost } from "@/app/studio/_components/CodevalancheStudioPaneHost"
import { CodevalancheStudioPaneContent } from "@/app/studio/_components/CodevalancheStudioPaneContent"
import { CodevalancheStudioPanelBoundary as Boundary } from "@/app/studio/_components/CodevalancheStudioPanelBoundary"

const regionElement = document.body.appendChild(document.createElement("div"))
regionElement.id = "region"
const noop = () => {}
const panes = {
  regionElement, ownedFocusRef: {current:null}, rememberPaneFocus:noop, focus:noop,
  openKinds:["files","chat"], layout:{maximized:null,root:{type:"split",axis:"row",ratio:0.5,
    first:{type:"pane",kind:"files"},second:{type:"pane",kind:"chat"}}},
}
window.reports = []
function App() {
  const [path, select] = React.useState("first.txt")
  const [id, selectTab] = React.useState("alpha")
  const [fault, fail] = React.useState("")
  const [draft, type] = React.useState("")
  const [maximized, maximize] = React.useState(null)
  const [closed, close] = React.useState(null)
  window.maximize = maximize
  window.closedPane = closed
  window.maximized = maximized
  const host = {...panes, close, toggleMaximized:kind=>maximize(maximized===kind?null:kind),
    restore:()=>maximize(null), layout:{...panes.layout,maximized}}
  window.fail = fail
  const sideChat = {tabs:["alpha","beta"],conversationId:id,selectTab}
  const controller = {state:{openCodeFileTabs:["first.txt","second.txt"]}, activeCodeSelectedPath:path, onSelectPath:select}
  return <Boundary name="conversation">
    <textarea value={draft} onChange={event=>type(event.target.value)} />
    <output>{draft}</output>
    <CodevalancheStudioPaneHost panes={fault==="layout" ? {...host, layout: { ...host.layout, get root(){throw Error("synthetic layout")} }} : host}
        resetKeys={{files:path,chat:id}} renderPane={(kind, chrome) => {
      if (fault === "factory" && kind === "files") throw Error("synthetic factory")
      return <CodevalancheStudioPaneContent {...chrome} kind={kind} selectedWorkspaceId="project"
          selectedPath={path} fileEditorController={{...controller, fault}} sideChat={sideChat}
          sideChatUnread={new Set()} conversations={[{id:"alpha",title:"Alpha"},{id:"beta",title:"Beta"}]}
          renderSideChat={()=>{
            if (fault==="chat" && id==="alpha") throw Error("synthetic chat")
            return <input aria-label="side" defaultValue={id}/>
          }}/>
    }}/>
  </Boundary>
}
createRoot(document.getElementById("root")).render(<App/>)
window.__ready = true
`
let browser: ReturnType<typeof chromium.launch> | undefined
after(async () => { if (browser) await (await browser).close() })

let bundle: Promise<string> | undefined
async function mount(t: test.TestContext) {
  bundle ??= buildCodevalancheChromiumBundle({
    entry,
    stubsBySpec: { "lucide-react": CODEVALANCHE_ICON_STUB, "next/dynamic": "module.exports=()=>()=>null" },
    stubsByModule: {
      "lib/localization/codevalancheLocalizationRuntime": "exports.useCodevalancheTextDirection=()=> 'ltr'",
      "lib/localization/codevalancheStudioLocalization": CODEVALANCHE_ENGLISH_STUDIO_TRANSLATOR_STUB,
      "lib/codevalanche/errorReports/codevalancheErrorReports": "exports.recordCodevalancheError=e=>window.reports.push(e.code)",
      "app/studio/_components/CodevalancheStudioGitChangesPanel": "exports.CodevalancheStudioGitChangesPanel=()=>null",
      "app/studio/_components/CodevalancheStudioArtifactsPane": "exports.CodevalancheStudioArtifactsPane=()=>null",
      "app/studio/_components/containers/FileEditorContainer": `
        const React=require('react')
        exports.FileEditorContainer=({selectedPath,controller})=>{
          if(controller.fault==="files" && selectedPath==="first.txt") throw Error("synthetic files")
          return React.createElement("span",{id:"editor"},selectedPath)
        }`,
    },
  })
  browser ??= chromium.launch({ headless:true })
  const { page, errors } = await openCodevalancheChromiumBundle(t, await bundle, { browser: await browser })
  t.after(() => page.context().close())
  page.setDefaultTimeout(10000)
  const draft = page.locator("textarea")
  await draft.pressSequentially("aZ")
  await page.keyboard.press("ArrowLeft")
  await draft.evaluate(el => { (window as any).original = el })
  return { page, errors, draft }
}

for (const [fault, boundary] of [["files","file-editor"], ["chat","side-chat"], ["factory","pane"], ["layout","pane-host"]] as const) {
  test(`P17: ${fault} stays local, keeps the caret and recovers without remounting its neighbours`, async t => {
    const { page, errors, draft } = await mount(t)
    await page.evaluate(f => (window as any).fail(f), fault)
    const fallback = page.locator("[data-panel-error]")
    await fallback.first().waitFor()
    assert.deepEqual(await fallback.evaluateAll(nodes => nodes.map(n => n.getAttribute("data-panel-error"))), [boundary])
    assert.equal(await draft.evaluate(el => el === document.activeElement && el === (window as any).original), true)
    await page.keyboard.type(" typing ")
    assert.equal(await page.locator("output").innerText(), "a typing Z")
    const reports = () => page.evaluate(() => (window as any).reports)
    assert.deepEqual(await reports(), ["SCREEN_CRASHED"], "no retry while typing")
    assert.equal(await fallback.getByRole("alert").count(), 1)
    assert.doesNotMatch(await fallback.innerText(), /synthetic/)
    if (fault === "chat") {
      assert.equal(await page.locator("#editor").innerText(), "first.txt")
      await page.getByRole("tab", {name:"Beta"}).click()
      await page.getByLabel("side", {exact:true}).waitFor()
      assert.equal(await page.getByLabel("side", {exact:true}).inputValue(), "beta")
    } else if (fault === "layout") {
      assert.equal(await fallback.evaluate(el => !!el.closest("#region")), true)
      await page.evaluate(() => (window as any).fail(""))
      await fallback.getByRole("button").click()
      await page.locator("#editor").waitFor()
    } else {
      await page.getByLabel("side", {exact:true}).fill("side draft")
      if (fault === "files") {
        await page.getByRole("tab", {name:"second.txt"}).click()
        assert.equal(await page.locator("#editor").innerText(), "second.txt")
      } else {
        await page.evaluate(() => (window as any).fail(""))
        await fallback.getByRole("button",{name:"Try again",exact:true}).click()
        assert.equal(await page.locator("#editor").innerText(), "first.txt")
      }
      assert.equal(await page.getByLabel("side", {exact:true}).inputValue(), "side draft")
    }
    assert.equal(await fallback.count(), 0)
    assert.deepEqual(await reports(), ["SCREEN_CRASHED"])
    assert.equal(await draft.inputValue(), "a typing Z")
    assert.deepEqual(errors.filter(error => !error.includes("synthetic " + fault)), [])
  })
}

for (const fault of ["factory", "layout"]) {
  test(`P17: a maximized ${fault} failure still lets the user return to the draft`, async t => {
    const { page, errors, draft } = await mount(t)
    await page.evaluate(cause => {
      const w = window as any
      w.maximize("files")
      w.fail(cause)
    }, fault)
    const fallback = page.locator("[data-panel-error]")
    await fallback.waitFor()
    if (fault === "layout") {
      await fallback.getByRole("button").press("Escape")
    } else {
      const controls = page.getByTestId("codevalanche-pane-controls-files")
      assert.equal(await controls.count(), 1)
      await controls.getByTestId("codevalanche-pane-maximize-files").click()
      await controls.getByTestId("codevalanche-pane-close-files").click()
      assert.equal(await page.evaluate(() => (window as any).closedPane), "files")
    }
    assert.equal(await page.evaluate(() => (window as any).maximized), null)
    await draft.press("End")
    await page.keyboard.type(" keep")
    assert.equal(await draft.inputValue(), "aZ keep")
    assert.equal(await draft.evaluate(el => el === (window as any).original), true)
    assert.deepEqual(await page.evaluate(() => (window as any).reports), ["SCREEN_CRASHED"])
    assert.deepEqual(errors.filter(error => !error.includes("synthetic " + fault)), [])
  })
}
