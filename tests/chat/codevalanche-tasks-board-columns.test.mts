import assert from "node:assert/strict"
import test, { type TestContext } from "node:test"
import { columnsCodevalancheStudioConversationBoard, listCodevalancheStudioConversationBoard, layoutCodevalancheStudioTasks, revealTaskBoardRequests, toggleTaskBoardSection, type TaskBoardFolds } from "../../app/studio/_components/codevalancheStudioHomeBoardsModel.ts"
import { shortSidebarModelLabel } from "../../app/studio/_components/codevalancheStudioSidebarCardModel.ts"
import { isCodevalancheStudioUnusedTask } from "../../app/studio/_components/codevalancheStudioUnusedTask.ts"
import { shortenWorkspaceConversationPromptTitle } from "../../lib/codevalanche/workspace/workspaceConversationShortTitle.ts"
import { createCodevalancheStudioTranslatorStub, buildCodevalancheChromiumBundle, openCodevalancheChromiumBundle, CODEVALANCHE_ENGLISH_STUDIO_TRANSLATOR_STUB, CODEVALANCHE_ICON_STUB } from "../_helpers/codevalancheChromiumComponentBundle.mts"
import { motionRegressionCss } from "../_helpers/codevalancheMotionRegression.mts"

import { localizedTexts } from "../helpers/localizedTexts.mts"

const at = (day: number) => `2026-12-${String(day).padStart(2, "0")}T10:00:00.000Z`
const item = (title: string, day: number, state: { waiting?: boolean; working?: boolean; searchText?: string } = {}) =>
  ({ title, updatedAt: at(day), waiting: false, working: false, ...state })

test("each task is in one column, waiting beats working, newest first", () => {
  const shown = listCodevalancheStudioConversationBoard([item("old", 1), item("both", 2, { waiting: true, working: true }), item("busy", 3, { working: true }), item("new", 4)], "")
  const columns = columnsCodevalancheStudioConversationBoard(shown)
  assert.deepEqual([columns.waiting, columns.working, columns.done].map(list => list.map(entry => entry.title)), [["both"], ["busy"], ["new", "old"]])
})

test("the search also reads the last reply and the model", () => {
  const items = [item("one", 1, { searchText: "Calculator opened claude:opus" }), item("two", 2)]
  assert.deepEqual(listCodevalancheStudioConversationBoard(items, "OPUS").map(entry => entry.title), ["one"])
})

test("a prompt title ends where its first thought ends, in any language", () => {
  for (const [from, to] of [
    ["Reply only ASTRA86-CLC. No tools, no", "Reply only ASTRA86-CLC"],
    ["Pagină de probă 1.1.84.2: publică o", "Pagină de probă 1.1.84.2"],
    ["Use a tool, e.g. this one", "Use a tool, e.g. this one"],
    ["Fix this: the button", "Fix this: the button"],
    ["帮我检查这个项目的测试。然后修复", "帮我检查这个项目的测试"],
    ["Short", "Short"],
  ]) assert.equal(shortenWorkspaceConversationPromptTitle(from!), to)
})

test("a downloaded model reads as the model, any other name is untouched", () => {
  for (const [from, to] of [
    ["Qwen4-35B-A3B UD-IQ1_M", "Qwen4 35B"], ["Qwen4-35B-A3B-UD-Q4_K_XL.gguf", "Qwen4 35B"], ["unsloth/Qwen4-8B-GGUF:Q4_K_M", "Qwen4 8B"],
    ["GPT-6.2-Sol", "GPT-6.2-Sol"], ["Claude Opus 5.6", "Opus 5.6"], ["Qwen4 35B", "Qwen4 35B"],
  ]) assert.equal(shortSidebarModelLabel(from), to)
})

test("only a task nobody wrote in counts as empty", () => {
  const empty = { id: "a", title: "New task", titleSource: "default" as const, lastRunId: null, lastActivityId: null, archived: false, deletedAt: null, forkedFromConversationId: null }
  assert.equal(isCodevalancheStudioUnusedTask(empty), true)
  assert.equal(isCodevalancheStudioUnusedTask({ ...empty, titleSource: "user" }), false)
  assert.equal(isCodevalancheStudioUnusedTask({ ...empty, lastRunId: "run" }), false)
})

test("Tasks page: three columns, readable cards, one column when narrow", async t => {
  const bundle = await buildCodevalancheChromiumBundle({
    stubsBySpec: { "lucide-react": CODEVALANCHE_ICON_STUB, "next/link": "const R=require('react');module.exports=({prefetch,...p})=>R.createElement('a',p,p.children);" },
    stubsByModule: {
      "lib/localization/codevalancheStudioLocalization": CODEVALANCHE_ENGLISH_STUDIO_TRANSLATOR_STUB,
      "app/studio/_components/CodevalancheStudioProjectTabBar": "exports.useCodevalancheStudioProjectStatuses=()=>()=>({waiting:0,errors:0,working:false})",
      "app/studio/_components/CodevalancheStudioVisualPicker": "exports.ProjectCover=()=>null",
      "app/studio/_components/CodevalancheStudioProjectIcon": "exports.CodevalancheStudioProjectIcon=()=>null",
      "app/studio/_components/CodevalancheStudioBoardProjectCard": "exports.CodevalancheStudioBoardProjectCard=()=>null",
      "app/studio/_components/project-settings/codevalancheStudioArchiveProject": "exports.unarchiveCodevalancheStudioProject=()=>false",
    },
    entry: `
      import React from "react"
      import {createRoot} from "react-dom/client"
      import {CodevalancheStudioConversationsBoardView as Board} from "@/app/studio/_components/CodevalancheStudioHomeBoards"
      import {CodevalancheStudioConversationRowView as Row} from "@/app/studio/_components/CodevalancheStudioConversationRowView"
      const tasks=[
        {id:"w",title:"Use Notepad",titleSource:"generated",waiting:true,branch:"feature/notes"},
        {id:"b",title:"Write the page",titleSource:"generated",working:true},
        {id:"p",title:"Reply only OK-1. No tools, no",titleSource:"prompt",lastReplyRecap:"OK-1"},
        {id:"n",title:"New task",titleSource:"default",lastReplyRecap:"The report is ready"},
        {id:"m",title:"Lost model",titleSource:"user",modelLabel:"Model unavailable"},
        ...Array.from({length:20},(_,i)=>({id:"d"+i,title:"Done "+i,titleSource:"user"})),
      ]
      const updatedAt="${at(1)}"
      createRoot(document.getElementById("root")).render(<Board embedded creating={false} onNew={()=>{}} onOpenArchived={()=>{}}
        conversations={tasks.map(({waiting=false,working=false,branch="main",modelLabel="Opus 5.6",...task})=>({key:task.id,title:task.title,updatedAt,waiting,working,
          card:<Row presentation={{conversation:{...task,updatedAt},href:"#",tabIndex:0,isActive:false,boardCard:true,branch,modelLabel,isAwaitingApproval:waiting,isRunning:working,onClick:e=>e.preventDefault()}}/>}))}/>)
      window.__ready=true
    `,
  })
  const { page, errors } = await openCodevalancheChromiumBundle(t, bundle, { viewport: { width: 1200, height: 800 }, initialCss: await motionRegressionCss() })
  const column = (name: string) => page.getByTestId(`board-column-${name}`)
  await column("done").waitFor()
  assert.deepEqual(await page.locator(".cv-tb-column > h3").allInnerTexts().then(all => all.map(text => text.replace(/\s+/g, " "))), ["Waiting for you 1", "Working 1", "Done 23"])
  assert.equal(await column("done").getByTestId("sidebar-card-title").filter({ visible: true }).count(), 3)
  await column("done").getByRole("button", { name: "Show all" }).click()
  const titles = await column("done").getByTestId("sidebar-card-title").allInnerTexts()
  assert.ok(titles.includes("Reply only OK-1") && titles.includes("The report is ready"))
  assert.deepEqual(await page.getByTestId("sidebar-card-branch").allInnerTexts(), ["feature/notes"], "main says nothing")
  assert.equal(await page.getByText("Model unavailable").count(), 0)
  assert.equal(await column("waiting").getByTestId("sidebar-card-signal").count(), 1)
  await column("done").getByRole("button", { name: "Show less" }).click()
  const tops = () => page.locator(".cv-tb-column").evaluateAll(nodes => nodes.map(node => Math.round(node.getBoundingClientRect().top)))
  assert.equal(new Set(await tops()).size, 1, "side by side")

  await page.setViewportSize({ width: 560, height: 800 })
  await page.waitForFunction(() => new Set([...document.querySelectorAll(".cv-tb-column")].map(node => Math.round(node.getBoundingClientRect().top))).size === 3)
  assert.ok(await page.evaluate(() => document.documentElement.scrollWidth <= window.innerWidth), "nothing is cut sideways")
  await page.getByTestId("board-search").fill("report")
  await page.waitForFunction(() => document.querySelectorAll("[data-testid=board-conversation]").length === 0)
  await page.getByTestId("board-empty").waitFor()
  assert.deepEqual(errors, [])
})

test("Tasks: empty headers, shared space, temporary expansion, search and fresh requests", () => {
  const done = Array.from({ length: 6 }, (_, index) => ({ ...item("task " + index, index + 1), key: "" + index }))
  const waiting = { ...item("task waiting", 8, { waiting: true }), key: "w" }
  const working = { ...item("task working", 7, { working: true }), key: "b" }
  const all = [waiting, working, ...done]
  const layout = (entries: typeof all, state: TaskBoardFolds = {}, query = "") =>
    layoutCodevalancheStudioTasks(entries, query, state)
  assert.equal(layout([]).openCount, 0)
  assert.equal(layout(done).openCount, 1)
  assert.equal(layout(done).cards.done.length, 6)
  assert.equal(layout([waiting, ...done]).openCount, 2)
  assert.equal(layout([working, ...done.slice(0, 4)]).cards.done.length, 4)
  assert.equal(layout(all).openCount, 3)
  assert.deepEqual(layout(all).cards.done.map(t => t.key), ["5", "4", "3"])
  const folded = toggleTaskBoardSection({}, "waiting")
  assert.equal(layout(all, folded).openCount, 2)
  assert.equal(layout(all, folded).cards.waiting.length, 0)
  const expanded = toggleTaskBoardSection(folded, "more")
  assert.equal(layout(all, expanded).openCount, 1)
  assert.equal(layout(all, expanded).cards.done.length, 6)
  assert.deepEqual(layout(all, toggleTaskBoardSection(expanded, "more")), layout(all, folded))
  assert.equal(layout(all, expanded, "task").openCount, 3)
  assert.equal(layout(all, folded, "task").cards.done.length, 6)
  assert.equal(layout(all, folded, "waiting").cards.waiting.length, 1)
  assert.deepEqual(revealTaskBoardRequests(expanded, ["w"], ["w"]), expanded)
  const next = revealTaskBoardRequests(expanded, ["w"], ["other"])
  assert.equal(layout(all, next).openCount, 3)
  assert.equal(layout(all, revealTaskBoardRequests(folded, [], ["w"])).cards.waiting.length, 1)
})

async function mountTasks(t: TestContext, locale = "en") {
  const translator = createCodevalancheStudioTranslatorStub({ ...localizedTexts(locale+"Studio"), ...localizedTexts(locale+"Settings") }, locale)
  const bundle = await buildCodevalancheChromiumBundle({
    stubsBySpec: {
      "next/link": "const R=require('react');module.exports=({prefetch,...p})=>R.createElement('a',p,p.children);",
      "next/navigation": "exports.useRouter=()=>window.router",
    },
    stubsByModule: {
      "lib/localization/codevalancheStudioLocalization": translator,
      "lib/localization/codevalancheSettingsLocalization": translator + ";exports.translateCodevalancheSettings=exports.translateCodevalancheStudio",
      "lib/localization/codevalancheLocalizationRuntime": `
        const {translator}=require('@/lib/localization/codevalancheStudioLocalization').useCodevalancheStudioLocalization()
        exports.getCodevalancheLocalizationSnapshot=()=>({translator,resolution:{resolvedLocale:translator.locale,direction:document.documentElement.dir}})
        exports.useCodevalancheTextDirection=()=>document.documentElement.dir`,
      "app/studio/_components/CodevalancheStudioProjectTabBar": "exports.useCodevalancheStudioProjectStatuses=()=>()=>({waiting:0,errors:0,working:false})",
      "app/studio/_components/CodevalancheStudioVisualPicker": "exports.ProjectCover=()=>null",
      "app/studio/_components/CodevalancheStudioProjectIcon": "exports.CodevalancheStudioProjectIcon=()=>null",
      "app/studio/_components/CodevalancheStudioBoardProjectCard": "exports.CodevalancheStudioBoardProjectCard=()=>null",
      "app/studio/_components/project-settings/codevalancheStudioArchiveProject": "exports.unarchiveCodevalancheStudioProject=()=>false",
      "app/studio/_components/useCodevalancheConversationImportSync": "exports.useCodevalancheConversationImportSync=()=>({provenance:null,load:()=>{},refreshProvenance:()=>{}})",
      "app/studio/_components/containers/studioComposerDraftStorage": "exports.readStoredComposerDraftState=()=>null;exports.readCodevalancheStudioComposerDraftPersistedDetail=()=>null",
    },
    entry: `
      import React from "react"
      import {createRoot} from "react-dom/client"
      import {TooltipProvider} from "@/components/ui/tooltip"
      import {CodevalancheStudioConversationsBoardView as Board} from "@/app/studio/_components/CodevalancheStudioHomeBoards"
      import {ConversationRow} from "@/app/studio/_components/CodevalancheStudioConversationRow"
      const locale="${locale}"
      document.documentElement.lang=locale
      document.documentElement.dir=locale==="ar"?"rtl":"ltr"
      const workspace={id:"tasks",name:"Tasks",rootDir:"",reservedRole:"tasks_home",createdAt:"2026-12-19T13:00:00Z",updatedAt:"2026-12-19T13:00:00Z"}
      const titles=["Confirmă numele fișierului","Verifică gruparea conversațiilor","Reply only ASTRA86-CHECKE1","Reply only ASTRA86-CLEAN4","Reply only ASTRA86-CLEAN3","Reply only ASTRA86-CLEAN2","Reply only ASTRA86-CLEAN1","Folosește uneltele Computer Use","QA Grup Plus – draft netrimis","Asistent AI pentru proiecte și fișiere","QA Grup Luna – test de grupare"]
      const time=i=>new Date(Date.now()-(i+1)*3600000).toISOString()
      const make=(i)=>({id:"t"+i,workspaceId:workspace.id,title:titles[i]||"Task "+i,titleSource:"user",pinned:false,
        readAt:i===2?null:time(i),archived:false,createdAt:time(i),updatedAt:time(i),lastActivityId:"a"+i,
        lastReplyRecap:i===7?"Fereastra nu apare în lista aplicațiilor.":null,modelId:"gpt-5.5",waiting:i===0,working:i===1})
      const rows=Array.from({length:11},(_,i)=>make(i))
      window.opens=[]
      window.router={refresh(){},push(url){window.opens.push(url)}}
      function App(){
        const [tasks,set]=React.useState(rows)
        window.setTasks=set
        window.populate=(count,active)=>set(Array.from({length:count},(_,i)=>make(active?i:i+2)))
        window.fetch=async (url,options)=>{
          if(options?.method!=="PATCH")return Response.json({ok:true})
          const id=decodeURIComponent(url.split('/').pop()), patch=JSON.parse(options.body)
          const conversation={...tasks.find(t=>t.id===id),...patch}
          set(list=>list.map(t=>t.id===id?conversation:t))
          return Response.json({ok:true,conversation})
        }
        React.useEffect(()=>{window.__ready=true},[])
        return <TooltipProvider><Board embedded creating={false} onNew={()=>{}} onOpenArchived={()=>{}}
          conversations={tasks.map(task=>({...task,key:task.id,searchText:task.lastReplyRecap||"",
            card:<ConversationRow boardCard favoriteMode workspace={workspace} workspaceId={workspace.id}
              conversation={task} conversations={tasks} rovingTabIndex={-1} isActive={false}
              isAwaitingApproval={task.waiting} isRunning={task.working} isRecentlyCompleted={false}
              onOpenConversation={()=>{window.opens.push(task.id);return true}}/>}))}/></TooltipProvider>
      }
      createRoot(document.getElementById("root")).render(<App/>)
    `,
  })
  return openCodevalancheChromiumBundle(t, bundle, { viewport: { width: 1600, height: 980 }, initialCss: await motionRegressionCss() })
}

test("Tasks: one Tab stop, spatial navigation, search and live requests", async t => {
  const { page, errors } = await mountTasks(t)
  const search = page.getByTestId("board-search")
  const card = (id: number) => page.locator(`a[data-codevalanche-sidebar-row="t${id}"]`)
  const focus = async (id: number) => {
    await card(id).and(page.locator(":focus")).waitFor({ timeout: 3000 })
    assert.equal(await page.locator('[data-board-card] :is(button,a)').evaluateAll(nodes =>
      nodes.filter(node => (node as HTMLElement).tabIndex >= 0).length), 1)
  }
  const header = (name: string) => page.getByTestId("board-column-" + name).locator("h3 button")
  const setWaiting = (index: number, waiting: boolean) => page.evaluate(([i, value]) => {
    type Task = { id: string; waiting: boolean }
    const host = window as unknown as { setTasks: (change: (rows: Task[]) => Task[]) => void }
    host.setTasks(rows => rows.map(row => row.id === "t" + i ? { ...row, waiting: value } : row))
  }, [index, waiting] as const)
  await search.waitFor()
  await header("waiting").focus()
  await page.keyboard.press("Tab")
  await focus(0)
  await page.keyboard.press("Tab")
  assert.equal(await header("working").evaluate(node => node === document.activeElement), true)
  await page.keyboard.press("/")
  assert.equal(await search.evaluate(node => node === document.activeElement), true)
  for (const flags of [{ isComposing: true }, { repeat: true }]) {
    for (const key of ["ArrowDown", "Enter"]) await search.dispatchEvent("keydown", { key, ...flags })
  }
  assert.equal(await search.evaluate(node => node === document.activeElement), true)
  assert.deepEqual(await page.evaluate(() => (window as unknown as { opens: string[] }).opens), [])
  await search.press("ArrowDown")
  await focus(0)
  await page.keyboard.press("ArrowRight")
  await focus(1)
  await page.keyboard.press("ArrowRight")
  await focus(2)
  await page.keyboard.press("ArrowDown")
  await focus(3)
  await setWaiting(3, true)
  await focus(3)
  await header("waiting").click()
  assert.equal(await header("waiting").getAttribute("aria-expanded"), "false")
  await search.fill("ASTRA86")
  assert.equal(await page.locator("a.cv-tb:visible").count(), 5)
  await search.press("Escape")
  assert.equal(await header("waiting").getAttribute("aria-expanded"), "false")
  await setWaiting(8, true)
  await card(8).waitFor()
  assert.equal(await header("waiting").getAttribute("aria-expanded"), "true")
  await card(8).focus()
  await setWaiting(8, false)
  await focus(8)
  assert.equal(await header("waiting").getAttribute("aria-expanded"), "false")
  await page.locator(".cv-tb-more").click()
  await search.fill("CLEAN1")
  await search.press("Enter")
  assert.deepEqual(await page.evaluate(() => (window as unknown as { opens: string[] }).opens), ["t6"])
  assert.deepEqual(errors, [])
})

test("Tasks: real card actions, menu handoff and dialog keys leave search intact", async t => {
  const { page, errors } = await mountTasks(t)
  const card = page.locator('[data-task-key="t2"]')
  const link = card.locator("a.cv-tb")
  const search = page.getByTestId("board-search")
  const menu = page.getByRole("menu")
  const dialog = page.locator('[role="dialog"],[role="alertdialog"]').first()
  await search.fill("ASTRA86")
  const trigger = card.getByTestId("conversation-row-menu").locator("button").last()
  assert.equal(await trigger.evaluate(node => getComputedStyle(node.parentElement!).opacity), "1")
  await link.hover()
  await card.getByTestId("conversation-row-pin").click()
  await card.getByTestId("conversation-row-unpin").waitFor()
  await trigger.click()
  await menu.first().waitFor()
  await page.keyboard.press("/")
  assert.equal(await search.evaluate(node => node === document.activeElement), false)
  await page.keyboard.press("Escape")
  await menu.first().waitFor({ state: "hidden" })
  await link.click({ button: "right" })
  await menu.first().waitFor()
  await page.keyboard.press("Escape")
  await menu.first().waitFor({ state: "hidden" })
  for (const key of ["F2", "Delete"]) {
    await link.press(key)
    await dialog.waitFor()
    await page.keyboard.press("Escape")
    await dialog.waitFor({ state: "hidden" })
    assert.equal(await search.inputValue(), "ASTRA86")
  }
  await trigger.click()
  await menu.first().waitFor()
  await page.evaluate(() => {
    type Task = { id: string; waiting: boolean }
    const host = window as unknown as { setTasks: (change: (rows: Task[]) => Task[]) => void }
    host.setTasks(rows => rows.map(row => row.id === "t2" ? { ...row, waiting: true } : row))
  })
  await page.getByTestId("board-column-waiting").locator('[data-task-key="t2"] a.cv-tb').waitFor()
  await menu.first().waitFor({ state: "detached" })
  await link.and(page.locator(":focus")).waitFor({ timeout: 3000 })
  assert.deepEqual(await page.evaluate(() => (window as unknown as { opens: string[] }).opens), [])
  assert.deepEqual(errors, [])
})

test("Tasks: mirror arrows in Arabic and adapt to the board width, not the viewport", async t => {
  const { page, errors } = await mountTasks(t, "ar")
  await page.emulateMedia({ reducedMotion: "reduce" })
  await page.getByTestId("board-search").press("ArrowDown")
  await page.keyboard.press("ArrowLeft")
  assert.equal(await page.locator(":focus").getAttribute("data-codevalanche-sidebar-row"), "t1")
  await page.locator(".cv-tb-more").click()
  const done = page.getByTestId("board-column-done")
  assert.equal(await done.locator("a.cv-tb:visible").count(), 9)
  for (const [width, count] of [[1600, 3], [1200, 3], [840, 2], [680, 2], [560, 1], [380, 1]] as const) {
    await page.locator("#root").evaluate((root, w) => { root.style.width = w + "px" }, width)
    const result = await done.locator("a.cv-tb").evaluateAll(links => ({
      positions: new Set(links.map(node => Math.round(node.getBoundingClientRect().x))).size,
      reduced: links.every(node => getComputedStyle(node).transitionDuration === "0s"),
      fits: links.every(node => node.scrollWidth <= node.clientWidth + 1),
    }))
    assert.deepEqual(result, { positions: count, reduced: true, fits: true })
  }
  await page.locator(".cv-tb-more").click()
  assert.equal(await done.locator("a.cv-tb:visible").count(), 3)
  assert.deepEqual(errors, [])
})
