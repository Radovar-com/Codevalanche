// Execute T118 and the shared guards with synthetic UI/HTTP boundaries.
// This verifies the scenario precondition and refusal checks, not an app run.
import assert from "node:assert/strict"
import { readFileSync } from "node:fs"
import test from "node:test"
import ts from "typescript"
import { mountMotionRegression } from "../../tests/_helpers/codevalancheMotionRegression.mts"
import { CODEVALANCHE_ENGLISH_STUDIO_TRANSLATOR_STUB } from "../../tests/_helpers/codevalancheChromiumComponentBundle.mts"

const root = new URL("../../", import.meta.url)
const helperSource = ts.createSourceFile("d.ts", readFileSync(new URL("teste/specs/areas/d.ts", root), "utf8"), ts.ScriptTarget.Latest, true)
const names = new Set(["workspaceRoute", "queued", "queueBubbles", "queueBubble", "holdQueuedMessagesForEditing", "expectQueueHeld"])
const helpers = helperSource.statements.filter(node =>
  ts.isFunctionDeclaration(node) ? names.has(node.name?.text ?? "")
    : ts.isVariableStatement(node) && node.declarationList.declarations.some(item => names.has(item.name.getText(helperSource))),
).map(node => node.getText(helperSource)).join("\n")
const compile = (source: string) => ts.transpileModule(source, {
  compilerOptions: { target: ts.ScriptTarget.ES2022, module: ts.ModuleKind.CommonJS },
}).outputText

function apparatus() {
  const workspace = { id: "workspace", conversationId: "conversation", rootDir: "C:/contract/workspace" }
  const state = { status: "running", dispatchPaused: false, rows: [] as any[], claims: [] as unknown[], steering: [] as unknown[],
    clicks: [] as string[], selected: "", fileStatus: 404, waitingControls: false, afterStop: () => {},
    runs: [{ workspaceId: workspace.id, conversationId: workspace.conversationId, runId: "run" }] }
  class Locator {
    body?: string
    id?: string
    index?: number
    constructor(body?: string, id?: string, index?: number) { this.body = body; this.id = id; this.index = index }
    getByTestId(id: string) { return new Locator(this.body, id, this.index) }
    filter(input: { hasText: string }) { return new Locator(input.hasText) }
    nth(index: number) { return new Locator(undefined, undefined, index) }
    get rows() { return this.body ? state.rows.filter(row => row.payload.body.includes(this.body!)) : this.index === undefined ? state.rows : state.rows.slice(this.index, this.index + 1) }
    get visible() { return this.id?.includes("menu-trigger") || this.id?.endsWith("-edit") ? state.dispatchPaused || state.waitingControls : this.rows.length > 0 }
    count() { return this.id?.includes("menu-trigger") || this.id?.endsWith("-edit") ? Number(this.visible) : this.rows.length }
    getAttribute() { return state.dispatchPaused ? "held" : "waiting" }
    async click() {
      state.clicks.push(this.id ?? "")
      if (this.id === "stop") { state.status = "cancelled"; state.dispatchPaused = true; state.afterStop() }
      else if (this.id?.endsWith("menu-trigger")) { assert.ok(this.visible); state.selected = this.rows[0].rowId }
      else if (this.id?.endsWith("menu-make-next")) {
        assert.ok(state.dispatchPaused)
        const row = state.rows.find(row => row.rowId === state.selected)
        state.rows = [row, ...state.rows.filter(item => item !== row)]
      }
    }
  }
  const expect = (value: any, message?: string) => ({
    toBe: (expected: unknown) => assert.equal(value, expected, message),
    toEqual: (expected: unknown) => assert.deepEqual(value, expected, message),
    toBeGreaterThan: (expected: number) => assert.ok(value > expected, message),
    toHaveLength: (expected: number) => assert.equal(value.length, expected, message),
    toMatchObject: (expected: Record<string, unknown>) => { for (const key of Object.keys(expected)) assert.deepEqual(value[key], expected[key], message) },
    toBeVisible: async () => assert.equal(value.visible, true, message),
    toHaveCount: async (expected: number) => assert.equal(value.count(), expected, message),
    toHaveAttribute: async (_name: string, expected: string) => assert.equal(value.getAttribute(), expected, message),
    toContainText: async (expected: string) => assert.ok(value.rows.some((row: any) => row.payload.body.includes(expected)), message),
  })
  expect.poll = (read: () => Promise<unknown>) => ({
    toBe: async (expected: unknown) => expect(await read()).toBe(expected),
    toEqual: async (expected: unknown) => expect(await read()).toEqual(expected),
  })
  const snapshot = () => ({ ...workspace, workspaceId: workspace.id, dispatchPaused: state.dispatchPaused,
    rows: structuredClone(state.rows), claims: structuredClone(state.claims), steering: structuredClone(state.steering) })
  const api = async (_app: unknown, route: string) => {
    if (route.startsWith("/api/codevalanche-desktop/agent/runs")) return { ok: true, runs: structuredClone(state.runs) }
    assert.ok(route.includes("/prompt-queue?")); return { snapshot: snapshot() }
  }
  const readRun = async () => ({ state: { status: state.status, pendingApprovalIds: state.status === "running" ? ["pending"] : [] } })
  const app = { page: {
    getByTestId: (id: string) => new Locator(undefined, id),
    reload: async () => { state.clicks.push("reload") },
    evaluate: async (_read: unknown, route: string) => { assert.ok(route.includes("/files?path=")); return state.fileStatus },
  } }
  const ids = { stop: "stop" }
  const readHistory = async (input: { workspaceRoot: string; fetchImpl: (route: string) => Promise<{ json(): unknown }> }) => {
    assert.equal(input.workspaceRoot, workspace.rootDir)
    return (await input.fetchImpl("/api/codevalanche-desktop/agent/runs")).json()
  }
  const shared = new Function("expect", "api", "readRun", "ids", "getCodevalancheAgentRunHistory", "exports", compile(helpers) + "\nreturn exports")(expect, api, readRun, ids, readHistory, {})
  return { state, expect, shared, app, workspace, readRun, snapshot }
}

test("T118 establishes a held queue through Stop before showing mutation controls", async () => {
  const f = apparatus()
  let scenario: (input: unknown) => Promise<void>
  const register = Object.assign((_name: string, run: typeof scenario) => { scenario = run }, { setTimeout() {} })
  const d = { ...f.shared,
    holdQueue: async () => ({ w: f.workspace, runId: "run" }),
    enqueue: async (_app: unknown, _workspace: unknown, body: string) => {
      f.state.rows.push({ rowId: "row-" + f.state.rows.length, revision: 1, payload: { body, attachments: [] } })
    },
  }
  const require = (name: string) => name.includes("fixtures/installed") ? { test: register, expect: f.expect }
    : name.endsWith("areas/d") ? d : { readRun: f.readRun }
  new Function("require", "exports", compile(readFileSync(new URL("teste/specs/T118.spec.ts", root), "utf8")))(require, {})
  await scenario!({ app: f.app })
  assert.equal(f.state.status, "cancelled")
  assert.equal(f.state.dispatchPaused, true)
  assert.equal(f.state.clicks[0], "stop")
  assert.ok(f.state.clicks.indexOf("stop") < f.state.clicks.indexOf("codevalanche-mid-run-message-menu-trigger"))
})

for (const failure of ["cancel-unconfirmed", "pause-unconfirmed", "row-changed", "attachment-lost", "claimed", "steering", "file-written", "implicit-run"] as const) {
  test("the held-queue guard refuses " + failure, async () => {
    const f = apparatus()
    f.state.rows = [{ rowId: "row", revision: 2, payload: { body: "same words", attachments: [{ id: "retained-file" }] } }]
    f.state.afterStop = () => {
      if (failure === "cancel-unconfirmed") f.state.status = "running"
      if (failure === "pause-unconfirmed") f.state.dispatchPaused = false
      if (failure === "row-changed") f.state.rows[0].revision++
      if (failure === "attachment-lost") f.state.rows[0].payload.attachments = []
      if (failure === "claimed") f.state.claims = [{}]
      if (failure === "steering") f.state.steering = [{}]
      if (failure === "file-written") f.state.fileStatus = 200
      if (failure === "implicit-run") f.state.runs.push({ workspaceId: f.workspace.id, conversationId: f.workspace.conversationId, runId: "unexpected-run" })
    }
    await assert.rejects(() => f.shared.holdQueuedMessagesForEditing(f.app, f.workspace, "run", "T118"))
    assert.deepEqual(f.state.clicks, ["stop"])
  })
}

test("the held-queue guard verifies waiting controls are absent before Stop", async () => {
  const f = apparatus()
  f.state.rows = [{ rowId: "row", revision: 1, payload: { body: "words", attachments: [] } }]
  f.state.waitingControls = true
  await assert.rejects(() => f.shared.holdQueuedMessagesForEditing(f.app, f.workspace, "run", "T118"))
  assert.deepEqual(f.state.clicks, [])
})

test("real queue projection and bubbles expose mutation controls only after a paused snapshot", async t => {
  const { page, errors } = await mountMotionRegression(t, {
    stubsByModule: {
      "lib/localization/codevalancheStudioLocalization": CODEVALANCHE_ENGLISH_STUDIO_TRANSLATOR_STUB,
      "app/studio/_components/CodevalancheStudioChatTimeline": "const React=require('react');exports.ChatMessage=props=>React.createElement('article',null,props.body);",
    },
    entry: `
      import React from 'react';import {createRoot} from 'react-dom/client';
      import {CodevalancheStudioQueuedMessageBubbles} from '@/app/studio/_components/CodevalancheStudioMidRunMessage';
      import {projectQueueSnapshotToRunPrompts} from '@/app/studio/_components/containers/agentChatQueueClientModel';
      const stamp='2026-11-07T00:00:00.000Z';
      const snapshot={workspaceId:'w',conversationId:'c',dispatchPaused:false,claims:[],rows:['first','second'].map((id,index)=>({
        rowId:'row-'+id,revision:1,payload:{id,body:id,modelId:'codex:model',createdAt:stamp,workspaceRevision:'main',
          reasoningEffort:null,mode:'agent',attachments:[]}
      }))};
      function Probe(){
        const[paused,setPaused]=React.useState(false);window.__pauseQueueFixture=()=>setPaused(true);
        const prompts=projectQueueSnapshotToRunPrompts({...snapshot,dispatchPaused:paused});
        return <CodevalancheStudioQueuedMessageBubbles input={{conversationId:'c',selectedWorkspace:{id:'w'},queuedPrompts:prompts,
          onEditQueuedPrompt:()=>{},onMakeQueuedPromptNext:()=>{},onMoveQueuedPrompt:()=>{},onRemoveQueuedPrompt:()=>{}}}
          chatTranscriptSurfaceId="queue-contract" openAttachmentPreview={()=>{}}/>
      }
      createRoot(document.getElementById('root')).render(<Probe/>);window.__ready=true;
    `,
  })
  const rows = page.getByTestId("codevalanche-queued-message")
  assert.equal(await rows.count(), 2)
  assert.deepEqual(await rows.evaluateAll(nodes => nodes.map(node => node.getAttribute("data-mid-run-phase"))), ["waiting", "waiting"])
  assert.equal(await rows.getByTestId("codevalanche-mid-run-message-edit").count(), 0)
  assert.equal(await rows.getByTestId("codevalanche-mid-run-message-menu-trigger").count(), 0)
  await page.evaluate(() => (window as unknown as { __pauseQueueFixture(): void }).__pauseQueueFixture())
  await page.waitForFunction(() => document.querySelectorAll('[data-mid-run-phase="held"]').length === 2)
  assert.equal(await rows.getByTestId("codevalanche-mid-run-message-edit").count(), 2)
  await rows.nth(1).getByTestId("codevalanche-mid-run-message-menu-trigger").click()
  assert.equal(await page.getByTestId("codevalanche-mid-run-message-menu-make-next").count(), 1)
  assert.equal(await page.getByTestId("codevalanche-mid-run-message-menu-delete").count(), 1)
  assert.deepEqual(await rows.locator("article").allTextContents(), ["first", "second"])
  assert.deepEqual(errors, [])
})
