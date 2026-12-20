/**
 * Lot C — C4: the Browser panel's sends are admitted like a composer turn.
 *
 * The composer admits a turn only while the native model's permission profile
 * is current (`hasCurrentCodevalancheStudioNativePermission`: Send stays off,
 * `handleRunAgentLoop` refuses). The Browser panel's capture, screenshot and
 * "Ask the agent to fix" sends reached the run through
 * `onSubmitPreviewEvidencePrompt` without that rule; in the web test the
 * capture turn was sent while `/api/codevalanche-desktop/permissions` answered
 * 503 (lane FX, 25 Sep 2026).
 *
 * The composition tests below run the REAL container functions, extracted from
 * `AgentChatContainer.tsx` by name, over the real submission helper; only the
 * container's own collaborators are played.
 */
import assert from "node:assert/strict"
import fs from "node:fs/promises"
import { createRequire } from "node:module"
import path from "node:path"
import test, { type TestContext } from "node:test"

import { chromium } from "@playwright/test"
import ts from "typescript"

import {
  AGENT_CHAT_NATIVE_PERMISSION_ADMISSION_WAIT_MS,
  createAgentChatNativePermissionAdmissionSignal,
  readAgentChatNativePermissionAdmission,
  refuseAgentChatPreviewEvidenceForPermission,
  waitForAgentChatNativePermissionAdmission,
  type AgentChatNativePermissionAdmissionState,
} from "../../app/studio/_components/containers/agentChatNativePermissionAdmission.ts"
import { submitAgentChatPreviewEvidencePrompt } from "../../app/studio/_components/containers/agentChatPreviewEvidencePrompt.ts"
import {
  isRefusedAgentChatPreviewEvidenceSubmission,
  readAgentChatPreviewEvidenceRefusalMessage,
} from "../../app/studio/_components/containers/agentChatPreviewEvidenceSubmission.ts"
import { hasCurrentCodevalancheStudioNativePermission } from "../../app/studio/_components/codevalancheStudioComposerSubmitGate.ts"
import { isCodevalancheAgentDefaultRunChoice } from "../../lib/agent/codevalancheAgentRunSelection.ts"

const ROOT = process.cwd()
const CONTAINER_PATH = path.join(ROOT, "app/studio/_components/containers/useAgentChatSidePanel.ts")
const PREVIEW_OWNER_PATH = path.join(ROOT, "app/studio/_components/containers/agentChatPreviewAnnotationActions.ts")
const PANEL_PATH = path.join(ROOT, "app/studio/_components/CodevalancheStudioBrowserPanel.tsx")

const UNAVAILABLE = "Permissions unavailable: reading the permission modes failed, so nothing was sent. Select the permission button in the message box to try again, then send again."
const STILL_CHECKING = "Still checking permissions, so nothing was sent. Send again in a moment."

const CLAUDE_PERMISSION = { contractId: "claude-code", value: "acceptEdits", native: { permissionMode: "acceptEdits" } }
const MODEL_CHOICE = {
  connectionId: "60b96aa1-0000-4000-8000-000000000000",
  driverId: "anthropic",
  modelId: "claude-sonnet-5",
  harnessId: "claude-code",
}
const SELECTED_MODEL_ID = "anthropic:claude-sonnet-5"

const compile = (source: string) => ts.transpileModule(source, {
  compilerOptions: { target: ts.ScriptTarget.ES2022, module: ts.ModuleKind.CommonJS, esModuleInterop: true },
}).outputText

async function readContainerPieces() {
  const source = ts.createSourceFile("container.tsx", await fs.readFile(CONTAINER_PATH, "utf8"), ts.ScriptTarget.Latest, true, ts.ScriptKind.TSX)
  const owner = ts.createSourceFile("preview-owner.ts", await fs.readFile(PREVIEW_OWNER_PATH, "utf8"), ts.ScriptTarget.Latest, true, ts.ScriptKind.TS)
  const functions: Record<string, string> = {}
  let sidePanelCallback: string | null = null
  const visit = (node: ts.Node, tree: ts.SourceFile) => {
    if (ts.isFunctionDeclaration(node) && node.name) functions[node.name.text] = node.getText(tree)
    if (ts.isVariableDeclaration(node) && node.name.getText(tree) === "onSubmitPreviewEvidencePrompt"
      && node.initializer && ts.isCallExpression(node.initializer)) {
      sidePanelCallback = node.initializer.arguments[0]!.getText(tree)
    }
    ts.forEachChild(node, (child) => visit(child, tree))
  }
  visit(source, source)
  visit(owner, owner)
  return { functions, sidePanelCallback: sidePanelCallback as string | null }
}

function extract<T>(name: string, body: string, deps: Record<string, unknown>): T {
  return new Function("deps", `const {${Object.keys(deps).join(",")}}=deps;${compile(body)};return ${name}`)(deps) as T
}

type HandlerResult = Awaited<ReturnType<typeof submitAgentChatPreviewEvidencePrompt>> | false

/**
 * The container's `handleSubmitPreviewEvidencePrompt`, as the Browser panel's
 * stable callback reaches it, with the permission catalog in a given state.
 */
async function browserPanelSendHarness(input: {
  policyCurrent: boolean
  discoveryStatus: "idle" | "loading" | "ready" | "error"
  permission?: unknown
}) {
  const { functions } = await readContainerPieces()
  assert.ok(functions.handleSubmitPreviewEvidencePrompt, "the container defines handleSubmitPreviewEvidencePrompt")
  const permission = "permission" in input ? input.permission : CLAUDE_PERMISSION
  const log = {
    errors: [] as (string | null)[],
    uploads: 0,
    runs: [] as { isPermissionPolicyCurrent?: () => boolean; draft: { nativePermission?: unknown } }[],
    composerStarts: 0,
  }
  const snapshot = {
    harnessId: "claude-code",
    permission,
    discoveryStatus: input.discoveryStatus,
    isPolicyCurrent: () => input.policyCurrent,
  }
  const deps: Record<string, unknown> = {
    ports: {},
    captureCurrentModelAuthorityTicket: () => ({ conversationKey: "ws:conversation-a" }),
    selectedHarnessId: "claude-code",
    nativePermission: permission,
    permissionDiscovery: { isPolicyCurrent: () => input.policyCurrent, status: input.discoveryStatus },
    hasCurrentCodevalancheStudioNativePermission,
    // Connections: an annotation never runs on the captured Automatic choice (it needs an exact model).
    isCodevalancheAgentDefaultRunChoice,
    refuseAgentChatPreviewEvidenceForPermission,
    nativePermissionAdmission: { read: () => readAgentChatNativePermissionAdmission(snapshot) },
    input: { conversationId: "conversation-a", setError: (message: string | null) => { log.errors.push(message) } },
    resolveChatModelSelectionForSubmit: () => ({
      chat: { selectedChatModelId: SELECTED_MODEL_ID },
      selectedChatModel: { id: SELECTED_MODEL_ID, modelChoice: MODEL_CHOICE },
      selectedModelChoice: MODEL_CHOICE,
      selectedChatModelIntelligence: "medium",
    }),
    submitAgentChatPreviewEvidencePrompt,
    chat: { pendingChatAttachments: [], attachmentBatchId: "batch-composer" },
    activeStudioRunRegistry: { isActive: () => false, hasBlocking: () => false },
    activeConversationKey: "ws:conversation-a",
    agentChatRunActivity: { isRunning: false },
    getActiveComposerDraftWorkspaceRevision: () => "revision-1",
    supportsStudioChatAttachmentsModel: () => true,
    readCodevalancheDesktopModeFromGlobal: () => ({ enabled: true }),
    buildStudioChatPromptDraftId: () => "draft-capture",
    uploadTransientChatAttachmentFile: async (file: File, batchId: string) => {
      log.uploads += 1
      return { id: `attachment-${log.uploads}`, status: "ready", batchId, name: file.name, mimeType: "image/png", size: file.size, previewUrl: null }
    },
    getActiveRunContext: () => ({ conversationKey: "ws:conversation-a", workspaceId: "ws", conversationId: "conversation-a" }),
    dispatch: () => undefined,
    readQueuedPrompts: () => [],
    runWithCurrentModelAuthority: (_ticket: unknown, run: () => unknown) => ({ started: true, value: run() }),
    runMaterializedChatDraft: (draftInput: { isPermissionPolicyCurrent?: () => boolean; draft: { nativePermission?: unknown } }) => {
      log.runs.push(draftInput)
      return true
    },
  }
  const handler = extract<(
    prompt: string,
    files?: File[],
    composerTurn?: { startDraft: () => Promise<boolean> },
  ) => Promise<HandlerResult>>("handleSubmitPreviewEvidencePrompt", functions.handleSubmitPreviewEvidencePrompt!, deps)
  const composerTurn = { startDraft: async () => { log.composerStarts += 1; return true } }
  return { handler, log, composerTurn }
}

const capture = () => new File([new Uint8Array([137, 80, 78, 71])], "codevalanche-preview-viewport.png", { type: "image/png" })

// ---------------------------------------------------------------------------
// The rule itself
// ---------------------------------------------------------------------------

test("the admission reads the composer's own rule: admitted, still being read, or unavailable", () => {
  const read = (overrides: Partial<Parameters<typeof readAgentChatNativePermissionAdmission>[0]>) =>
    readAgentChatNativePermissionAdmission({
      harnessId: "claude-code",
      permission: CLAUDE_PERMISSION,
      discoveryStatus: "ready",
      isPolicyCurrent: () => true,
      ...overrides,
    })
  assert.equal(read({}), "admitted")
  // A harness that takes no native profile needs none, whatever the catalog says.
  assert.equal(read({ harnessId: "creator-local", permission: null, discoveryStatus: "error", isPolicyCurrent: () => false }), "admitted")
  assert.equal(read({ harnessId: null, permission: null, discoveryStatus: "idle", isPolicyCurrent: () => false }), "admitted")
  // Send is never held back by the permission read: still being read, failed or empty, it is admitted.
  for (const discoveryStatus of ["idle", "loading", "refreshing", "error", "cached"] as const) {
    assert.equal(read({ discoveryStatus, isPolicyCurrent: () => false }), "admitted", discoveryStatus)
  }
  assert.equal(read({ permission: null }), "unavailable")
  assert.equal(hasCurrentCodevalancheStudioNativePermission({ harnessId: "claude-code", permission: CLAUDE_PERMISSION, policyReady: false }), true)
})

test("the wait resolves when the profile arrives, refuses when its read fails, and gives up at its bound", async () => {
  // Already decided: no subscription, no timer.
  let subscriptions = 0
  const noSubscribe = () => { subscriptions += 1; return () => undefined }
  assert.equal(await waitForAgentChatNativePermissionAdmission({ read: () => "admitted", subscribe: noSubscribe }), "admitted")
  assert.equal(await waitForAgentChatNativePermissionAdmission({ read: () => "unavailable", subscribe: noSubscribe }), "unavailable")
  assert.equal(subscriptions, 0)

  const scenario = () => {
    const signal = createAgentChatNativePermissionAdmissionSignal()
    let state: AgentChatNativePermissionAdmissionState = "checking"
    const timers: { callback: () => void; ms: number; cleared: boolean }[] = []
    let listeners = 0
    const wait = waitForAgentChatNativePermissionAdmission({
      read: () => state,
      subscribe: (listener) => {
        listeners += 1
        const unsubscribe = signal.subscribe(listener)
        return () => { listeners -= 1; unsubscribe() }
      },
      setTimer: (callback, ms) => { const timer = { callback, ms, cleared: false }; timers.push(timer); return timer },
      clearTimer: (handle) => { (handle as { cleared: boolean }).cleared = true },
    })
    return { wait, signal, set: (next: AgentChatNativePermissionAdmissionState) => { state = next }, timers, listeners: () => listeners }
  }

  const arrives = scenario()
  arrives.signal.notify()
  arrives.set("admitted")
  arrives.signal.notify()
  assert.equal(await arrives.wait, "admitted")
  assert.equal(arrives.timers[0]!.ms, AGENT_CHAT_NATIVE_PERMISSION_ADMISSION_WAIT_MS)
  assert.equal(arrives.timers[0]!.cleared, true, "the bound is cleared once decided")
  assert.equal(arrives.listeners(), 0, "the waiter unsubscribes")

  const fails = scenario()
  fails.set("unavailable")
  fails.signal.notify()
  assert.equal(await fails.wait, "unavailable")

  const hangs = scenario()
  hangs.timers[0]!.callback()
  assert.equal(await hangs.wait, "still_checking")
  assert.equal(hangs.listeners(), 0)
})

test("the refusal says it in the composer's words, with no code, and carries the sentence for the panel", () => {
  for (const [state, reason, sentence] of [
    ["unavailable", "permission_unavailable", UNAVAILABLE],
    ["checking", "permission_still_checking", STILL_CHECKING],
  ] as const) {
    const errors: (string | null)[] = []
    const verdict = refuseAgentChatPreviewEvidenceForPermission({ state, setError: (message) => { errors.push(message) } })
    assert.deepEqual(verdict, { accepted: false, reason, message: sentence })
    assert.deepEqual(errors, [sentence])
    assert.equal(isRefusedAgentChatPreviewEvidenceSubmission(verdict), true, "a refusal keeps the capture")
    assert.equal(readAgentChatPreviewEvidenceRefusalMessage(verdict), sentence)
    assert.doesNotMatch(sentence, /permission_|_unavailable|503|harness/u)
  }
  assert.match(UNAVAILABLE, /^Permissions unavailable/u, "the composer's permission button says 'Permissions unavailable'")
  assert.equal(readAgentChatPreviewEvidenceRefusalMessage({ accepted: false, reason: "queue_full" }), null)
  assert.equal(readAgentChatPreviewEvidenceRefusalMessage({ accepted: true, admitted: "started" }), null)
  assert.equal(readAgentChatPreviewEvidenceRefusalMessage(false), null)
})

// ---------------------------------------------------------------------------
// The container, composed
// ---------------------------------------------------------------------------

test("a Browser panel send is never refused over an unreadable or pending permission profile", async () => {
  for (const discoveryStatus of ["error", "loading"] as const) {
    const { handler, log } = await browserPanelSendHarness({ policyCurrent: false, discoveryStatus })
    const verdict = await handler("Use this preview viewport capture as visual context.", [capture()])
    assert.ok(verdict && !isRefusedAgentChatPreviewEvidenceSubmission(verdict), JSON.stringify(verdict))
    assert.equal(log.runs.length, 1, discoveryStatus)
    assert.deepEqual(log.errors, [])
  }
})

test("with the profile current the Browser panel send starts, and the start re-checks the profile", async () => {
  const { handler, log } = await browserPanelSendHarness({ policyCurrent: true, discoveryStatus: "ready" })
  const verdict = await handler("Use this preview viewport capture as visual context.", [capture()])
  assert.ok(verdict && !isRefusedAgentChatPreviewEvidenceSubmission(verdict), JSON.stringify(verdict))
  assert.equal(log.runs.length, 1)
  assert.equal(log.uploads, 1)
  assert.deepEqual(log.runs[0]!.draft.nativePermission, CLAUDE_PERMISSION, "the turn carries the profile it was admitted with")
  assert.equal(typeof log.runs[0]!.isPermissionPolicyCurrent, "function", "the start fences the profile, like a composer start")
  assert.equal(log.runs[0]!.isPermissionPolicyCurrent!(), true)
})

test("a composer turn with annotation chips keeps the composer's own admission and is not refused twice", async () => {
  // The composer's submit already refused a stale profile (handleRunAgentLoop)
  // and its start re-checks it (submitDraftAfterPermission); this path adds nothing.
  const { handler, log, composerTurn } = await browserPanelSendHarness({ policyCurrent: false, discoveryStatus: "error" })
  await handler("Make the headline larger.", [], composerTurn)
  assert.equal(log.composerStarts, 1)
  assert.deepEqual(log.errors.filter((message) => message === UNAVAILABLE), [])
})

test("the Browser panel's callback waits for the permission profile, then hands over to the latest handler", async () => {
  const { sidePanelCallback } = await readContainerPieces()
  assert.ok(sidePanelCallback, "the container pins onSubmitPreviewEvidencePrompt with useCallback")
  let release!: (value: string) => void
  const waited = new Promise<string>((resolve) => { release = resolve })
  const calls: string[] = []
  const latestSidePanelCallbacksRef = {
    current: {
      handleSubmitPreviewEvidencePrompt: async () => { calls.push("render at the click"); return { accepted: false, reason: "not_started" } },
    },
  }
  const callback = new Function(
    "nativePermissionAdmission",
    "latestSidePanelCallbacksRef",
    `${compile(`const callback = ${sidePanelCallback};`)};return callback`,
  )({ read: () => "checking", wait: () => waited }, latestSidePanelCallbacksRef) as (prompt: string, files?: File[]) => Promise<unknown>

  const pending = callback("Use this capture", [capture()])
  await new Promise((resolve) => setTimeout(resolve, 20))
  assert.deepEqual(calls, [], "nothing is handed over while the profile is still being read")
  // The profile arrives with a new render; its handler is the one that decides.
  latestSidePanelCallbacksRef.current = {
    handleSubmitPreviewEvidencePrompt: async () => { calls.push("render after the profile"); return { accepted: true, admitted: "started" } },
  }
  release("admitted")
  assert.deepEqual(await pending, { accepted: true, admitted: "started" })
  assert.deepEqual(calls, ["render after the profile"])
})

test("the Browser panel repeats a refusal's sentence and keeps what it captured", async () => {
  const panel = await fs.readFile(PANEL_PATH, "utf8")
  const screenshot = panel.slice(panel.indexOf("async function handleTakeScreenshot"), panel.indexOf("async function handleCaptureViewport"))
  const sendCapture = panel.slice(panel.indexOf("async function handleSendCapture"), panel.indexOf("function handleCancelCapture"))
  const sendProblem = panel.slice(panel.indexOf("async function handleSendPreviewProblemAsk"), panel.indexOf("function handleToggleAnnotate"))
  for (const [name, body] of [["screenshot", screenshot], ["capture", sendCapture], ["problem", sendProblem]] as const) {
    assert.ok(body.length > 0, name)
    assert.match(body, /readAgentChatPreviewEvidenceRefusalMessage\(verdict\)/, `${name}: the refusal's sentence reaches the panel's notice`)
  }
  // The capture and the problem stay for another try: the refusal returns before either is cleared.
  const captureRefusal = sendCapture.indexOf("if (submitted === false) return")
  assert.ok(captureRefusal > 0 && captureRefusal < sendCapture.lastIndexOf("setCapture(null)"))
  const problemRefusal = sendProblem.indexOf("if (submitted === false) return")
  assert.ok(problemRefusal > 0 && problemRefusal < sendProblem.lastIndexOf("setProblemAskDraft(null)"))
})

// ---------------------------------------------------------------------------
// The hook, mounted
// ---------------------------------------------------------------------------

declare global {
  var admissionProbe: {
    set(patch: { status?: string; ready?: boolean }): void
    wait(timeoutMs?: number): Promise<string>
    read(): string
    handles(): number
  }
}

async function mountAdmissionHook(t: TestContext) {
  const require = createRequire(path.join(ROOT, "package.json"))
  const runtime = async (pkg: string, file: string) =>
    fs.readFile(path.join(path.dirname(require.resolve(`${pkg}/package.json`)), "cjs", file), "utf8")
  const read = (relative: string) => fs.readFile(path.join(ROOT, relative), "utf8")
  const nativeSource = ts.createSourceFile("native.ts", await read("lib/ai/codevalancheNativePermission.ts"), ts.ScriptTarget.Latest, true)
  // Only the codex/claude normalization runs here; it uses none of the imports.
  const native = nativeSource.statements.filter((statement) => !ts.isImportDeclaration(statement)).map((statement) => statement.getText(nativeSource)).join("\n")
  const modules: Record<string, string> = {
    react: await runtime("react", "react.development.js"),
    "react-dom": await runtime("react-dom", "react-dom.development.js"),
    "react-dom/client": await runtime("react-dom", "react-dom-client.development.js"),
    scheduler: await runtime("scheduler", "scheduler.development.js"),
    "../../../lib/ai/codevalancheNativePermission.ts": compile(native),
    "../codevalancheStudioComposerSubmitGate.ts": compile(await read("app/studio/_components/codevalancheStudioComposerSubmitGate.ts")),
    "../../../../lib/localization/codevalancheStudioLocalization.ts": "exports.translateCodevalancheStudio = (key) => key",
    "./agentChatNativePermissionAdmission.ts": compile(await read("app/studio/_components/containers/agentChatNativePermissionAdmission.ts")),
    hook: compile(await read("app/studio/_components/containers/useAgentChatNativePermissionAdmission.ts")),
    entry: compile(`
      import React, { useState } from "react"
      import { createRoot } from "react-dom/client"
      import { useAgentChatNativePermissionAdmission } from "hook"
      const permission = { contractId: "codex", value: ":workspace", native: { permissions: ":workspace" } }
      let update = null, handle = null
      const seen = new Set()
      function Owner() {
        const [state, setState] = useState({ status: "loading", ready: false })
        update = setState
        handle = useAgentChatNativePermissionAdmission({
          harnessId: "codex",
          permission: state.ready ? permission : null,
          discoveryStatus: state.status,
          isPolicyCurrent: () => state.ready,
        })
        seen.add(handle)
        return React.createElement("output", null, state.status)
      }
      createRoot(document.getElementById("root")).render(React.createElement(Owner))
      window.admissionProbe = {
        set: (patch) => update((current) => ({ ...current, ...patch })),
        wait: (timeoutMs) => handle.wait(timeoutMs),
        read: () => handle.read(),
        handles: () => seen.size,
      }
    `),
  }
  const browser = await chromium.launch({ headless: true })
  t.after(() => browser.close())
  const page = await browser.newPage()
  const pageErrors: string[] = []
  page.on("pageerror", (error) => pageErrors.push(error.message))
  t.after(() => assert.deepEqual(pageErrors, []))
  await page.setContent('<div id="root"></div>')
  await page.addScriptTag({
    content: `(()=>{const factories={${Object.entries(modules).map(([id, source]) => `${JSON.stringify(id)}:function(module,exports,require,process){${source}\n}`).join(",")}};const cache={},process={env:{NODE_ENV:"development"}};function require(id){if(cache[id])return cache[id].exports;if(!factories[id])throw Error(id);const m={exports:{}};cache[id]=m;factories[id](m,m.exports,require,process);return m.exports}require("entry")})()`,
  })
  await page.waitForSelector("output")
  return page
}

test("mounted: a wait started while the profile is read resolves when a later render brings it", async (t) => {
  const page = await mountAdmissionHook(t)
  assert.equal(await page.evaluate(() => admissionProbe.read()), "checking")
  const pending = page.evaluate(() => admissionProbe.wait(5_000))
  await page.waitForTimeout(50)
  await page.evaluate(() => admissionProbe.set({ status: "ready", ready: true }))
  assert.equal(await pending, "admitted")
  assert.equal(await page.evaluate(() => admissionProbe.handles()), 1, "the handle keeps its identity across renders")
})

test("mounted: a missing explicit permission refuses failed discovery and bounds pending discovery", async (t) => {
  const page = await mountAdmissionHook(t)
  await page.evaluate(() => admissionProbe.set({ status: "error" }))
  assert.equal(await page.evaluate(() => admissionProbe.wait(150)), "unavailable")
  await page.evaluate(() => admissionProbe.set({ status: "loading" }))
  assert.equal(await page.evaluate(() => admissionProbe.wait(150)), "still_checking")
})
