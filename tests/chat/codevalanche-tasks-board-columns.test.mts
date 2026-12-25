import assert from "node:assert/strict"
import test from "node:test"
import { columnsCodevalancheStudioConversationBoard, listCodevalancheStudioConversationBoard } from "../../app/studio/_components/codevalancheStudioHomeBoardsModel.ts"
import { shortSidebarModelLabel } from "../../app/studio/_components/codevalancheStudioSidebarCardModel.ts"
import { isCodevalancheStudioUnusedTask } from "../../app/studio/_components/codevalancheStudioUnusedTask.ts"
import { shortenWorkspaceConversationPromptTitle } from "../../lib/codevalanche/workspace/workspaceConversationShortTitle.ts"
import { buildWorkspaceConversationTitleFromPrompt } from "../../lib/codevalanche/workspace/workspaceConversationTitle.ts"
import { buildCodevalancheChromiumBundle, openCodevalancheChromiumBundle, CODEVALANCHE_ENGLISH_STUDIO_TRANSLATOR_STUB, CODEVALANCHE_ICON_STUB } from "../_helpers/codevalancheChromiumComponentBundle.mts"
import { motionRegressionCss } from "../_helpers/codevalancheMotionRegression.mts"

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
  assert.equal(buildWorkspaceConversationTitleFromPrompt("Check the login page. Then write a report about it"), "Check the login page")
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
  const titles = await column("done").getByTestId("sidebar-card-title").allInnerTexts()
  assert.ok(titles.includes("Reply only OK-1") && titles.includes("The report is ready"))
  assert.deepEqual(await page.getByTestId("sidebar-card-branch").allInnerTexts(), ["feature/notes"], "main says nothing")
  assert.equal(await page.getByText("Model unavailable").count(), 0)
  assert.equal(await column("waiting").getByTestId("sidebar-card-signal").count(), 1)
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
