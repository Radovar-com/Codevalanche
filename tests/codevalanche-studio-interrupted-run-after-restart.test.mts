/**
 * H102, the Studio half: a run lost in a hard crash is drawn in its
 * conversation after the restart.
 *
 * Measured on the installed 0.2.7793 (A7 hard window, 23 Sep 2026): the run
 * came back `interrupted` (it waits for Continue / Verify / Repeat / Stop), and
 * its conversation showed the prompt and nothing else -- no answer row, no
 * "Run interrupted" row -- at 10 s, 30 s and 90 s. The sidecar log has no
 * `d/agent/runs/<id>/events` request for that run after either restart.
 *
 * These tests run the container's OWN open-time effects, sliced out of
 * `AgentChatContainer.tsx` (every `useEffect` that reads the stored run id or
 * the run history), in a small effect harness that honours their dependency
 * arrays, against the real storage, client, projection and timeline modules.
 * Only the network is a fixture: it answers the way the desktop routes do.
 */
import assert from "node:assert/strict"
import { AGENT_CHAT_CONTAINER_OWNERS } from "./helpers/agentChatContainerSources.mts"
import fs from "node:fs/promises"
import { existsSync } from "node:fs"
import path from "node:path"
import { createRequire } from "node:module"
import { pathToFileURL } from "node:url"
import test from "node:test"
import React from "react"
import { renderToStaticMarkup } from "react-dom/server"
import ts from "typescript"
import { registerRepositoryImportResolution } from "./_helpers/sessionTestHelpers.mts"
registerRepositoryImportResolution()

import { replayCodevalancheAgentRun, type CodevalancheAgentEvent } from "../lib/agent/codevalancheAgentPlatformKernel.ts"
import {
  buildCodevalancheAgentStudioRunHistoryRow,
  type CodevalancheAgentStudioProjection,
  type CodevalancheAgentStudioRunHistoryItem,
} from "../lib/agent/codevalancheAgentStudioProjection.ts"
import { fetchCodevalancheAgentStudioRunHistory, restoreCodevalancheAgentStudioRun } from "../lib/agent/codevalancheAgentStudioClient.ts"
import { buildCodevalancheResponseTimelineParts } from "../app/studio/_components/codevalancheResponseTimelineModel.ts"
import { createAgentChatSettledRunRefresh } from "../app/studio/_components/containers/agentChatSettledRunRefresh.ts"
import { createAgentChatPendingRecoveryChoiceController } from "../app/studio/_components/containers/agentChatPendingRecoveryChoice.ts"
import { useAgentChatRunRecovery } from "../app/studio/_components/containers/useAgentChatRunRecovery.ts"
import { createAgentChatAdmissionCancelLatch, createAgentChatStopRunActions } from "../app/studio/_components/containers/agentChatStopRunActions.ts"
import { createAgentChatRunHandoffOwner } from "../app/studio/_components/containers/agentChatRunHandoff.ts"
import { shouldStopCodevalancheComposerOnEscape } from "../app/studio/_components/codevalancheDesktopComposerShortcuts.ts"
import { projectCodevalancheStudioConversationReadModel } from "../app/studio/_components/containers/codevalancheStudioConversationProjection.ts"
import {
  readStoredDesktopAgentRunId,
  writeStoredDesktopAgentRunId,
} from "../app/studio/_components/containers/codevalancheDesktopAgentRunStorage.ts"
import {
  isAgentChatRunAnswerMissingFromTranscript,
  selectAgentChatOpenRunToHydrate,
} from "../app/studio/_components/containers/agentChatInterruptedRunHydration.ts"
import * as openedRunHydration from "../app/studio/_components/containers/agentChatInterruptedRunHydration.ts"
import { buildCodevalancheAgentStudioProjection } from "../lib/agent/codevalancheAgentStudioProjection.ts"
import { resolveCodevalancheStudioConversationAssistantRun } from "../app/studio/_components/codevalancheStudioChatPanelModel.ts"
import { formatDuration } from "../app/studio/_components/codevalancheStudioChatTimelineFormat.ts"
import { translateCodevalancheStudio as studioT } from "../lib/localization/codevalancheStudioLocalization.ts"
import { readCodevalancheAgentFailureSentenceKey } from "../lib/agent/codevalancheAgentErrorPresentation.ts"
import type { CodevalancheWorkspaceConversationEntry } from "../lib/codevalanche/workspace/workspaceSchemas.ts"

const root = path.resolve(import.meta.dirname, "..")
const require = createRequire(import.meta.url)
const CONTAINER = "app/studio/_components/containers/AgentChatContainer.tsx"
const RUN_OBSERVATION = "app/studio/_components/containers/useAgentChatRunObservation.ts"
const RUN_CONTROLS = "app/studio/_components/containers/agentChatDesktopRunControlActions.ts"

const WORKSPACE_ID = "cws_h102"
const WORKSPACE_ROOT = "C:/fixture/h102"
const CONVERSATION_ID = "cwc_h102"
const CONVERSATION_KEY = `${WORKSPACE_ID}:${CONVERSATION_ID}`
const IDENTITY = JSON.stringify(["tenant-h102", "user-h102", WORKSPACE_ID])
const EPOCH = `${IDENTITY}:0`
const LOST_RUN = "run_h102_lost_in_crash"
const OLDER_RUN = "run_h102_older_finished"
const PROMPT = "Append the line OK-HARD to acceptance/t5-1.md, then reply DONE."
const INTERRUPTED_ANSWER = "The run was interrupted before it produced an answer."

// --- journal fixtures: the shapes the run owner writes -----------------------

function journalEvent(runId: string, seq: number, second: number, kind: CodevalancheAgentEvent["kind"], payload: unknown): CodevalancheAgentEvent {
  return { v: 1, runId, seq, kind, payloadV: 1, payload, ts: new Date(Date.UTC(2026, 8, 23, 2, 33, second)).toISOString() } as CodevalancheAgentEvent
}

function runStarted(runId: string, second: number) {
  return journalEvent(runId, 1, second, "run.started", {
    actor: { id: "local-user", kind: "local_user" },
    workspace: { id: WORKSPACE_ID, rootRef: `local:${WORKSPACE_ROOT}`, conversationId: CONVERSATION_ID },
    engine: { selectedModelId: "deepseek-flash", source: "manual" },
    permissionSnapshot: [],
  })
}

const external = { toolCallId: "external_h102", capabilityId: "external_agent.run", providerId: "external-agent" }

/** Started at 02:33:05, lost at 02:33:18, written `interrupted` by the next start's reconciliation. */
function lostRunEvents(): CodevalancheAgentEvent[] {
  return [
    runStarted(LOST_RUN, 5),
    journalEvent(LOST_RUN, 2, 5, "tool.requested", { ...external, cancelPolicy: "boundary_only", input: { prompt: PROMPT, workspaceRoot: WORKSPACE_ROOT } }),
    journalEvent(LOST_RUN, 3, 6, "tool.started", external),
    journalEvent(LOST_RUN, 4, 29, "tool.failed", { ...external, error: { code: "external_agent_interrupted_by_runtime_restart", message: "The worker did not survive the previous process." } }),
  ]
}

function olderFinishedRunEvents(): CodevalancheAgentEvent[] {
  return [
    journalEvent(OLDER_RUN, 1, 0, "run.started", (runStarted(OLDER_RUN, 0).payload)),
    journalEvent(OLDER_RUN, 2, 1, "run.finished", { reason: "completed" }),
  ]
}

function historyItem(events: CodevalancheAgentEvent[]): CodevalancheAgentStudioRunHistoryItem {
  const row = buildCodevalancheAgentStudioRunHistoryRow(events, replayCodevalancheAgentRun(events))
  assert.ok(row)
  return row.item
}

// --- the conversation report the page was rendered with ----------------------

function reportEntry(input: { kind: "user" | "agent"; body: string; runId: string; second: number }): CodevalancheWorkspaceConversationEntry {
  const role = input.kind === "user" ? "user" : "assistant"
  return {
    id: `message:desktop-run-${role}:${input.runId}`,
    kind: input.kind,
    title: input.kind === "user" ? "Prompt" : "deepseek-flash",
    body: input.body,
    status: "neutral",
    changedPaths: [],
    changedFiles: [],
    changedFileDiffs: [],
    coordinationFileDiffs: [],
    relatedId: input.runId,
    createdAt: new Date(Date.UTC(2026, 8, 23, 2, 33, input.second)).toISOString(),
  } as CodevalancheWorkspaceConversationEntry
}

/** What the page carried at the restart: the prompt row the run's admission wrote, nothing after it. */
const promptOnlyEntries = [reportEntry({ kind: "user", body: PROMPT, runId: LOST_RUN, second: 5 })]
/** What the server holds once the reconciliation wrote the turn. */
const persistedTurnEntries = [...promptOnlyEntries, reportEntry({ kind: "agent", body: INTERRUPTED_ANSWER, runId: LOST_RUN, second: 29 })]

// --- the desktop routes, as a fetch fixture ----------------------------------

type Deferred = { promise: Promise<void>; resolve: () => void }
function deferred(): Deferred {
  let resolve!: () => void
  const promise = new Promise<void>((done) => { resolve = done })
  return { promise, resolve }
}

function createDesktopRoutes(input: { journal: Record<string, CodevalancheAgentEvent[]>; historyOverride?: () => CodevalancheAgentStudioRunHistoryItem[]; refuseRun?: Record<string, string> }) {
  const journal = input.journal
  const requests: Array<{ method: string; url: string; body: unknown }> = []
  const holdEvents = new Map<string, Deferred>()
  const failEventsOnce = new Set<string>()
  const respond = (body: unknown) => ({ ok: true, status: 200, json: async () => JSON.parse(JSON.stringify(body)) })
  const history = () => Object.values(journal).map(historyItem)
  const fetchImpl = async (url: string, init: { method?: string; body?: string } = {}) => {
    const method = init.method || "GET"
    const body = init.body ? JSON.parse(init.body) : null
    requests.push({ method, url, body })
    // This legacy fixture ignores paging parameters, as an older native server
    // does. A query is still the same route, not a transport failure.
    const runPath = /^\/api\/codevalanche-desktop\/agent\/runs\/([^/?]+)\/([a-z-]+)$/u.exec(url.split("?")[0]!)
    if (method === "GET" && /^\/api\/codevalanche-desktop\/agent\/runs(\?|$)/u.test(url)) {
      return respond({ ok: true, runs: input.historyOverride?.() ?? history() })
    }
    if (runPath && method === "GET" && runPath[2] === "events") {
      const runId = decodeURIComponent(runPath[1]!)
      await holdEvents.get(runId)?.promise
      if (failEventsOnce.delete(runId)) return respond({ ok: false, requestId: "req_events", error: "event_log_busy" })
      const events = journal[runId]
      if (!events) return respond({ ok: false, requestId: "req_events", error: "run_not_found" })
      return respond({ ok: true, requestId: "req_events", runId, state: replayCodevalancheAgentRun(events), events })
    }
    if (runPath && method === "POST" && runPath[2] === "run" && input.refuseRun?.[decodeURIComponent(runPath[1]!)]) {
      // What `POST .../run` answers when the run executor throws (its route's catch: 500, the code, no run).
      const error = input.refuseRun[decodeURIComponent(runPath[1]!)]
      return { ok: false, status: 500, json: async () => ({ ok: false, error }) }
    }
    if (runPath && method === "POST" && runPath[2] === "recover") {
      const runId = decodeURIComponent(runPath[1]!)
      const events = journal[runId]!
      const decision = (body as { decision: string }).decision
      const seq = events.length + 1
      // What `recoverInterruptedRun` appends (lib/agent/codevalancheAgentRunOwner.ts).
      events.push(journalEvent(runId, seq, 40, "run.recovery.decision", { decision, uncertainToolCallId: external.toolCallId, verification: decision === "verify" ? "inconclusive" : "required" }))
      if (decision === "stop") {
        events.push(journalEvent(runId, seq + 1, 40, "run.cancel.requested", { reason: "user_stopped_after_recovery" }))
        events.push(journalEvent(runId, seq + 2, 40, "run.cancelled", { reason: "safe_boundary_reached" }))
      }
      return respond({ ok: true, requestId: "req_recover", runId, state: replayCodevalancheAgentRun(events) })
    }
    throw new Error(`unexpected desktop request ${method} ${url}`)
  }
  return { fetchImpl, requests, holdEvents, failEventsOnce }
}

// --- a browser window with nothing but localStorage --------------------------

function installWindow(t: { after: (fn: () => void) => void }) {
  const values = new Map<string, string>()
  const previous = Object.getOwnPropertyDescriptor(globalThis, "window")
  Object.defineProperty(globalThis, "window", {
    configurable: true,
    value: {
      location: { search: "" },
      // Lot G — G1 (UI-05): the recovery row now asks the localization runtime
      // for its words, and in a window that runtime listens for a settings change.
      addEventListener: () => undefined,
      removeEventListener: () => undefined,
      localStorage: {
        getItem: (key: string) => values.get(key) ?? null,
        setItem: (key: string, value: string) => void values.set(key, value),
        removeItem: (key: string) => void values.delete(key),
      },
    },
  })
  t.after(() => {
    if (previous) Object.defineProperty(globalThis, "window", previous)
    else delete (globalThis as { window?: unknown }).window
  })
  return values
}

// --- the container's own code, sliced ----------------------------------------

type ContainerSlices = {
  effects: Array<{ callback: string; deps: string }>
  functions: Map<string, string>
  imports: Map<string, string>
  refs: Map<string, string>
  states: Map<string, { setter: string; init: string }>
}

async function readContainerSlices(): Promise<ContainerSlices> {
  const source = await fs.readFile(path.join(root, RUN_OBSERVATION), "utf8")
  const tree = ts.createSourceFile(RUN_OBSERVATION, source, ts.ScriptTarget.Latest, true, ts.ScriptKind.TSX)
  const containerSource = (await Promise.all(AGENT_CHAT_CONTAINER_OWNERS.map(file =>
    fs.readFile(path.join(root, file), "utf8")))).join("\n")
  const containerTree = ts.createSourceFile(CONTAINER, containerSource, ts.ScriptTarget.Latest, true, ts.ScriptKind.TSX)
  const controlsSource = await fs.readFile(path.join(root, RUN_CONTROLS), "utf8")
  const controlsTree = ts.createSourceFile(RUN_CONTROLS, controlsSource, ts.ScriptTarget.Latest, true, ts.ScriptKind.TS)
  const slices: ContainerSlices = { effects: [], functions: new Map(), imports: new Map(), refs: new Map(), states: new Map() }
  for (const statement of [...tree.statements, ...containerTree.statements, ...controlsTree.statements]) {
    if (!ts.isImportDeclaration(statement) || statement.importClause?.isTypeOnly) continue
    const specifier = (statement.moduleSpecifier as ts.StringLiteral).text
    const named = statement.importClause?.namedBindings
    if (named && ts.isNamedImports(named)) {
      for (const element of named.elements) if (!element.isTypeOnly) slices.imports.set(element.name.text, specifier)
    }
  }
  const visit = (node: ts.Node) => {
    if (ts.isCallExpression(node) && node.expression.getText(tree) === "useEffect" && node.arguments.length === 2) {
      const callback = node.arguments[0]!.getText(tree)
      // Every effect that decides what an opened conversation shows of its
      // runs: the stored-run-id restore, and anything that reads the history.
      if (/\breadStoredDesktopAgentRunId\(/u.test(callback) || /\bdesktopAgentRunHistory\b/u.test(callback) || (callback.startsWith("() => () =>") && callback.includes("openingRunRef.current") && callback.includes("observationScopeKey"))) {
        slices.effects.push({ callback, deps: node.arguments[1]!.getText(tree) })
      }
    }
    if (ts.isFunctionDeclaration(node) && node.name) slices.functions.set(node.name.text, node.getText(tree))
    if (ts.isVariableDeclaration(node) && ts.isIdentifier(node.name) && node.initializer && ["resolveLedger", "beginOpeningRead"].includes(node.name.text)) {
      slices.functions.set(node.name.text, node.initializer.getText(tree))
    }
    if (ts.isVariableDeclaration(node) && node.initializer && ts.isCallExpression(node.initializer)) {
      const callee = node.initializer.expression.getText(tree)
      if (callee === "useRef" && ts.isIdentifier(node.name)) {
        slices.refs.set(node.name.text, node.initializer.arguments[0]?.getText(tree) ?? "undefined")
      }
      if (callee === "useState" && ts.isArrayBindingPattern(node.name) && node.name.elements.length === 2) {
        const [value, setter] = node.name.elements
        if (value && setter && ts.isBindingElement(value) && ts.isBindingElement(setter) && ts.isIdentifier(value.name) && ts.isIdentifier(setter.name)) {
          slices.states.set(value.name.text, { setter: setter.name.text, init: node.initializer.arguments[0]?.getText(tree) ?? "undefined" })
        }
      }
    }
    ts.forEachChild(node, visit)
  }
  visit(tree)
  const visitRecoveryHandler = (node: ts.Node) => {
    if (ts.isFunctionDeclaration(node) && node.name?.text === "handleRecoverDesktopAgentRun") {
      slices.functions.set(node.name.text, node.getText(controlsTree))
    }
    // fede51a60: the handler is fenced by the factory's own publication owner.
    if (ts.isVariableDeclaration(node) && ts.isIdentifier(node.name) && node.name.text === "captureAnswerPublicationOwner" && node.initializer) {
      slices.functions.set(node.name.text, node.initializer.getText(controlsTree))
    }
    ts.forEachChild(node, visitRecoveryHandler)
  }
  visitRecoveryHandler(controlsTree)
  return slices
}

function compileExpression(expression: string): (scope: object) => unknown {
  let code = ts.transpileModule(`(${expression})`, {
    fileName: "slice.tsx",
    compilerOptions: { target: ts.ScriptTarget.ES2022, module: ts.ModuleKind.ESNext, jsx: ts.JsxEmit.Preserve },
  }).outputText.trim()
  code = code.replace(/^"use strict";\s*/u, "").replace(/export \{\};\s*$/u, "").trim().replace(/;$/u, "")
  // Sloppy-mode Function so `with` can hand the slice the container's names.
  return new Function("scope", `with (scope) { return (${code}) }`) as (scope: object) => unknown
}

function createScope(bindings: Record<string, unknown>) {
  return new Proxy(bindings, {
    has: (target, key) => typeof key === "string" && Object.hasOwn(target, key),
    get: (target, key) => (key === Symbol.unscopables ? undefined : target[key as string]),
  })
}

function resolveContainerImport(specifier: string): string | null {
  const base = specifier.startsWith("@/")
    ? path.join(root, specifier.slice(2))
    : specifier.startsWith(".")
      ? path.join(root, path.dirname(CONTAINER), specifier)
      : null
  if (!base) return null
  for (const candidate of [base, `${base}.ts`]) if (candidate.endsWith(".ts") && existsSync(candidate)) return candidate
  return null
}

async function loadContainerImports(slices: ContainerSlices, texts: readonly string[], provided: Record<string, unknown>) {
  const loaded: Record<string, unknown> = {}
  for (const [name, specifier] of slices.imports) {
    if (Object.hasOwn(provided, name) || !texts.some((text) => new RegExp(`\\b${name}\\b`, "u").test(text))) continue
    const file = resolveContainerImport(specifier)
    assert.ok(file, `the harness cannot load ${name} from ${specifier}`)
    const module = await import(pathToFileURL(file).href) as Record<string, unknown>
    assert.ok(name in module, `${specifier} does not export ${name}`)
    loaded[name] = module[name]
  }
  return loaded
}

// --- a harness that runs effects the way React commits them ------------------

type Harness = Awaited<ReturnType<typeof openConversation>>

async function openConversation(input: {
  routes: ReturnType<typeof createDesktopRoutes>
  entries: CodevalancheWorkspaceConversationEntry[]
  observeCoordinatorWorkerRun?: boolean
  requestedNativeRunId?: string
  observedRunId?: string
  observedEpoch?: string
  observedConversationKey?: string
}) {
  const slices = await readContainerSlices()
  assert.ok(slices.effects.length >= 1, "the container's open-time run restore was not found")
  const state = {
    projection: null as CodevalancheAgentStudioProjection | null,
    history: [] as CodevalancheAgentStudioRunHistoryItem[],
    entries: input.entries,
    local: new Map<string, unknown>(),
  }
  let dirty = false
  let mounted = true
  let currentTicket = true
  let lifecycleOwnsRun = false
  const set = (apply: () => boolean) => { if (apply()) dirty = true }
  const routeRefreshes: string[] = []
  const settledRunRefresh = createAgentChatSettledRunRefresh({
    refresh: () => routeRefreshes.push("refresh"),
    schedule: (callback) => { callback(); return null },
    unschedule: () => {},
  })
  const requestedRefreshKeys: string[] = []
  const dispatched: unknown[] = []
  const errors: unknown[] = []
  const ticket = { workspaceId: WORKSPACE_ID, conversationKey: CONVERSATION_KEY, modelAuthorityIdentity: IDENTITY, modelAuthorityEpoch: EPOCH }
  const setProjection = (projection: CodevalancheAgentStudioProjection | null) =>
    set(() => !Object.is(state.projection, projection) && ((state.projection = projection), true))
  const provided: Record<string, unknown> = {
    fetch: input.routes.fetchImpl,
    requestCodevalancheRoute: input.routes.fetchImpl,
    restoreCodevalancheAgentStudioRun: (options: Parameters<typeof restoreCodevalancheAgentStudioRun>[0]) =>
      restoreCodevalancheAgentStudioRun({ ...options, fetchImpl: options.fetchImpl ?? (input.routes.fetchImpl as never) }),
    handoff: createAgentChatRunHandoffOwner().forScope(CONVERSATION_KEY),
    observationScopeKey: openedRunHydration.buildAgentChatDesktopRunOpenRestoreKey(CONVERSATION_KEY, EPOCH),
    observeLiveRun: Boolean(input.observeCoordinatorWorkerRun),
    chat: { selectedChatModelId: "deepseek-flash" },
    directRunServerRunIdsRef: { current: new Map() },
    harnessTelemetryByConversationRef: { current: new Map() },
    getConversationChatState: () => ({ localEntries: [] }),
    dispatchChatActionForConversation: () => {},
    handleCodevalancheDesktopProtocolStreamEvent: () => {},
    activeConversationKey: CONVERSATION_KEY,
    activeConversationKeyRef: { current: CONVERSATION_KEY },
    modelAuthorityIdentity: IDENTITY,
    modelAuthorityEpoch: EPOCH,
    captureModelAuthorityTicket: () => ticket,
    isModelAuthorityTicketCurrent: (candidate: unknown) => currentTicket && candidate === ticket,
    setDesktopAgentProjection: setProjection,
    setDesktopAgentProjectionForConversation: (key: string, projection: CodevalancheAgentStudioProjection | null) => {
      if (key === CONVERSATION_KEY) setProjection(projection)
    },
    refreshDesktopAgentRunHistory: async () => {
      const result = await fetchCodevalancheAgentStudioRunHistory({ workspaceRoot: WORKSPACE_ROOT, fetchImpl: input.routes.fetchImpl as never })
      if (result.ok) set(() => ((state.history = result.runs), true))
    },
    requestSettledRunRefresh: (key: string | null) => {
      requestedRefreshKeys.push(String(key))
      return settledRunRefresh.request(key)
    },
    activeStudioRunRegistry: { isActive: () => lifecycleOwnsRun, getServerRunId: () => null, getController: () => null },
    ...(input.observedRunId ? { completedWatchedRunRef: { current: {
      conversationKey: input.observedConversationKey ?? CONVERSATION_KEY, modelAuthorityEpoch: input.observedEpoch ?? EPOCH, runId: input.observedRunId,
    } } } : {}),
    dispatch: (action: unknown) => dispatched.push(action),
  }
  // The real publication owner, bound to the same ports the handler sees.
  const publicationOwner = slices.functions.get("captureAnswerPublicationOwner")
  assert.ok(publicationOwner, "captureAnswerPublicationOwner was not found in the run controls")
  provided.captureAnswerPublicationOwner = compileExpression(publicationOwner)(createScope({ ...provided }))
  const texts = [...slices.effects.flatMap((effect) => [effect.callback, effect.deps]), slices.functions.get("handleRecoverDesktopAgentRun") ?? "", slices.functions.get("resolveLedger") ?? "", slices.functions.get("beginOpeningRead") ?? ""]
  const imported = await loadContainerImports(slices, texts, provided)
  // `useRef` and `useState` locals the slices read keep their identity across
  // commits, exactly as React keeps them.
  const refs: Record<string, unknown> = {}
  for (const [name, init] of slices.refs) {
    if (Object.hasOwn(provided, name) || !texts.some((text) => new RegExp(`\\b${name}\\b`, "u").test(text))) continue
    refs[name] = { current: compileExpression(init)(createScope(provided)) }
  }
  const stateSetters: Record<string, unknown> = {}
  for (const [name, { setter, init }] of slices.states) {
    if (!texts.some((text) => new RegExp(`\\b(${name}|${setter})\\b`, "u").test(text))) continue
    state.local.set(name, compileExpression(init)(createScope({})))
    stateSetters[setter] = (next: unknown) => set(() => {
      const value = typeof next === "function" ? next(state.local.get(name)) : next
      return !Object.is(state.local.get(name), value) && (state.local.set(name, value), true)
    })
  }
  const snapshot = () => { const bindings: Record<string, unknown> = {
    ...imported,
    ...refs,
    ...stateSetters,
    ...Object.fromEntries(state.local),
    ...provided,
    input: {
      selectedWorkspace: { id: WORKSPACE_ID, rootDir: WORKSPACE_ROOT },
      observeCoordinatorWorkerRun: input.observeCoordinatorWorkerRun,
      requestedNativeRunId: input.requestedNativeRunId,
      conversationId: CONVERSATION_ID,
      conversation: { entries: state.entries },
      setError: (message: unknown) => errors.push(message),
    },
    desktopAgentProjection: state.projection,
    desktopAgentRunHistory: state.history,
  }; const scope = createScope(bindings)
    for (const name of ["resolveLedger", "beginOpeningRead"]) {
      const expression = slices.functions.get(name)
      if (expression) bindings[name] = compileExpression(expression)(scope)
    }
    return scope
  }
  const effects = slices.effects.map((effect) => ({ run: compileExpression(effect.callback), deps: compileExpression(effect.deps) }))
  const previousDeps: Array<unknown[] | null> = effects.map(() => null)
  const cleanups: Array<unknown> = effects.map(() => undefined)
  const commit = () => {
    if (!mounted) return
    const scope = snapshot()
    effects.forEach((effect, index) => {
      const deps = effect.deps(scope) as unknown[]
      const previous = previousDeps[index]
      if (previous && previous.length === deps.length && previous.every((value, at) => Object.is(value, deps[at]))) return
      if (typeof cleanups[index] === "function") (cleanups[index] as () => void)()
      previousDeps[index] = deps
      cleanups[index] = (effect.run(scope) as () => unknown)()
    })
  }
  const settle = async () => {
    for (let quiet = 0; quiet < 6;) {
      await new Promise((resolve) => setImmediate(resolve))
      if (!dirty) { quiet += 1; continue }
      quiet = 0
      dirty = false
      commit()
    }
  }
  commit()
  await settle()
  const recover = compileExpression(slices.functions.get("handleRecoverDesktopAgentRun") ?? "undefined")
  return {
    state,
    routeRefreshes,
    requestedRefreshKeys,
    dispatched,
    errors,
    settle,
    revokeModel: () => { currentTicket = false },
    attachWriter: () => { lifecycleOwnsRun = true },
    unmount: () => {
      mounted = false
      for (const cleanup of cleanups) if (typeof cleanup === "function") cleanup()
    },
    /** A late queue claim's first authoritative events read may already be terminal. */
    adoptProjection: async (projection: CodevalancheAgentStudioProjection) => {
      setProjection(projection)
      await settle()
    },
    /** Any explicit history read (a Stop, a cancel, the next open) answering again. */
    refreshHistory: async () => {
      await (provided.refreshDesktopAgentRunHistory as () => Promise<void>)()
      await settle()
    },
    /** The server answered the route refresh: the page now carries these entries. */
    rerenderWith: async (entries: CodevalancheWorkspaceConversationEntry[]) => {
      state.entries = entries
      dirty = true
      await settle()
    },
    /** The container's own recovery handler, bound to what is on screen now. */
    recover: async (decision: "continue" | "verify" | "repeat" | "stop") => {
      const handler = recover(snapshot()) as ((decision: string) => Promise<void>) | undefined
      assert.equal(typeof handler, "function", "handleRecoverDesktopAgentRun was not found in the container")
      await handler!(decision)
      await settle()
    },
  }
}

function eventRequests(routes: ReturnType<typeof createDesktopRoutes>, runId: string) {
  return routes.requests.filter((request) => request.method === "GET" && request.url.split("?")[0] === `/api/codevalanche-desktop/agent/runs/${runId}/events`)
}

/** Evaluate the real ChatMessage duration/disclosure gate with the canonical row's run metadata. */
async function transcriptStepsRunId(agentRun: ReturnType<typeof resolveCodevalancheStudioConversationAssistantRun>["agentRun"]) {
  const file = "app/studio/_components/CodevalancheStudioChatTimeline.tsx"
  const source = await fs.readFile(path.join(root, file), "utf8")
  const tree = ts.createSourceFile(file, source, ts.ScriptTarget.ES2022, true, ts.ScriptKind.TSX)
  const gates = new Map<string, string>()
  const visit = (node: ts.Node) => {
    if (ts.isVariableDeclaration(node) && ts.isIdentifier(node.name) && node.initializer
      && ["agentRunDurationMs", "completedRunDurationLabel", "stepsRunId"].includes(node.name.text)) {
      gates.set(node.name.text, node.initializer.getText(tree))
    }
    ts.forEachChild(node, visit)
  }
  visit(tree)
  const bindings: Record<string, unknown> = { input: { role: "assistant", isStreaming: false, agentRun, workspaceAgentRun: null }, isUser: false, formatDuration, studioT }
  for (const name of ["agentRunDurationMs", "completedRunDurationLabel", "stepsRunId"]) {
    assert.ok(gates.has(name), `ChatMessage's ${name} gate was not found`)
    bindings[name] = compileExpression(gates.get(name)!)(createScope(bindings))
  }
  return bindings.stepsRunId
}

// --- the recovery row, rendered by its own component -------------------------

async function loadRecoveryRows() {
  const transpile = async (file: string, dependencies: Record<string, unknown>) => {
    const output = ts.transpileModule(await fs.readFile(path.join(root, file), "utf8"), {
      fileName: file,
      compilerOptions: { module: ts.ModuleKind.CommonJS, jsx: ts.JsxEmit.ReactJSX, target: ts.ScriptTarget.ES2022, esModuleInterop: true },
    }).outputText
    const module = { exports: {} as Record<string, unknown> }
    new Function("module", "exports", "require", output)(module, module.exports, (id: string) => {
      if (Object.hasOwn(dependencies, id)) return dependencies[id]
      if (["react", "react/jsx-runtime", "lucide-react"].includes(id)) return require(id)
      throw new Error(`Unexpected dependency ${id} of ${file}`)
    })
    return module.exports
  }
  const Button = ({ variant: _variant, size: _size, ...props }: Record<string, unknown>) => React.createElement("button", props)
  const Card = ({ variant: _variant, padding: _padding, ...props }: Record<string, unknown>) => React.createElement("section", props)
  const decisionSurface = await transpile("components/ui/decision-surface.tsx", {
    "./button": { Button }, "./card": { Card }, "@/lib/utils": await import("../lib/utils.ts"),
  })
  const primitives = await transpile("app/studio/_components/CodevalancheResponseTimelinePrimitives.tsx", {
    "@/components/ui/button": { Button }, "@/components/ui/decision-surface": decisionSurface,
    // One scale (16 Nov 2026): the primitives take their icon class from the library's conversation
    // contract, a module of plain class constants, so the real module is loaded.
    "@/lib/ui/conversation-styles": await import("../lib/ui/conversation-styles.ts"),
  })
  const lucide = require("lucide-react")
  const rows = await transpile("app/studio/_components/CodevalancheResponseTimelineRecoveryRows.tsx", {
    "@/components/ui/icons": { ...lucide, Warning: lucide.TriangleAlert },
    "./workspaceRevisionNoticeModel": await import("../app/studio/_components/workspaceRevisionNoticeModel.ts"),
    "./CodevalancheResponseTimelinePrimitives": primitives,
    // Lot G — G1 (UI-05): the row's words come from the Studio bundles now (English here).
    "@/lib/localization/codevalancheStudioLocalization": await import("../lib/localization/codevalancheStudioLocalization.ts"),
    // One scale (16 Nov 2026): the rows take their text classes from the same conversation contract.
    "@/lib/ui/conversation-styles": await import("../lib/ui/conversation-styles.ts"),
  })
  return { InterruptedRecoveryRow: rows.InterruptedRecoveryRow as (props: Record<string, unknown>) => React.ReactElement }
}

function collectClickables(node: unknown, found: Array<{ label: string; onClick: () => unknown }> = []) {
  if (Array.isArray(node)) {
    for (const child of node) collectClickables(child, found)
    return found
  }
  if (!React.isValidElement(node)) return found
  const props = node.props as { children?: unknown; onClick?: () => unknown }
  if (typeof props.onClick === "function") found.push({ label: textOf(props.children).trim(), onClick: props.onClick })
  collectClickables(props.children, found)
  return found
}

function textOf(node: unknown): string {
  if (typeof node === "string" || typeof node === "number") return String(node)
  if (Array.isArray(node)) return node.map(textOf).join("")
  if (React.isValidElement(node)) return textOf((node.props as { children?: unknown }).children)
  return ""
}

function timelineParts(projection: CodevalancheAgentStudioProjection | null) {
  return buildCodevalancheResponseTimelineParts({
    projection,
    runHistory: [],
    isRunningAgent: false,
    runningMode: "write",
    runningStatusLabel: "",
    runningElapsedMs: 0,
    showLiveStatus: true,
    runningReviewCompare: null,
    workspaceRevisionNotice: null,
  })
}

// --- the tests ---------------------------------------------------------------

test("a conversation opened after a crash, with no stored run id, shows the interrupted row with its four choices and its answer row", async (t) => {
  const storage = installWindow(t)
  const routes = createDesktopRoutes({ journal: { [OLDER_RUN]: olderFinishedRunEvents(), [LOST_RUN]: lostRunEvents() } })
  const opened: Harness = await openConversation({ routes, entries: promptOnlyEntries })

  // The history the open already reads says so; the run's own events are asked for ONCE.
  assert.equal(opened.state.history.find((run) => run.runId === LOST_RUN)?.status, "interrupted")
  assert.equal(eventRequests(routes, LOST_RUN).length, 1, "the lost run's state must be read exactly once on open")
  assert.equal(eventRequests(routes, OLDER_RUN).length, 0, "an older finished run is not the decision this conversation waits on")

  const projection = opened.state.projection
  assert.equal(projection?.runId, LOST_RUN)
  assert.equal(projection?.status, "interrupted")
  assert.equal(projection?.recovery?.uncertainToolCallId, external.toolCallId)

  // The existing row, drawn from the existing model.
  const parts = timelineParts(projection)
  assert.deepEqual(parts.map((part) => part.kind), ["recovery"])
  const { InterruptedRecoveryRow } = await loadRecoveryRows()
  const decisions: string[] = []
  const element = InterruptedRecoveryRow({ part: parts[0], pendingAction: null, onAction: (decision: string) => void decisions.push(decision) })
  const markup = renderToStaticMarkup(element)
  assert.match(markup, /Run interrupted/u)
  const choices = collectClickables(element)
  assert.deepEqual(choices.map((choice) => choice.label), ["Continue", "Verify", "Repeat", "Stop"])
  for (const choice of choices) choice.onClick()
  assert.deepEqual(decisions, ["continue", "verify", "repeat", "stop"])

  // The page was rendered before the reconciliation wrote the turn, so the
  // answer row is not in it: the conversation asks the server for it once.
  assert.equal(opened.routeRefreshes.length, 1, "the transcript must be read again once, to show the persisted answer row")
  await opened.rerenderWith(persistedTurnEntries)
  assert.equal(opened.routeRefreshes.length, 1, "no second refresh once the answer row is there")
  const turns = projectCodevalancheStudioConversationReadModel({ serverEntries: opened.state.entries, localEntries: [] }).turns
  assert.deepEqual(turns.map((turn) => [turn.role, turn.runId, turn.body]), [
    ["user", LOST_RUN, PROMPT],
    ["assistant", LOST_RUN, INTERRUPTED_ANSWER],
  ])

  // The breadcrumb the crash lost is written again, so the next open takes the stored path.
  assert.equal(readStoredDesktopAgentRunId(WORKSPACE_ID, CONVERSATION_ID, WORKSPACE_ROOT, IDENTITY), LOST_RUN)
  assert.ok(storage.size > 0)
  assert.deepEqual(opened.errors, [])
})

test("the page already carrying the answer row asks for no refresh; the next open restores from the stored id", async (t) => {
  installWindow(t)
  const routes = createDesktopRoutes({ journal: { [LOST_RUN]: lostRunEvents() } })
  const first = await openConversation({ routes, entries: persistedTurnEntries })
  assert.equal(first.state.projection?.status, "interrupted")
  assert.equal(first.routeRefreshes.length, 0)

  const second = await openConversation({ routes, entries: persistedTurnEntries })
  assert.equal(second.state.projection?.runId, LOST_RUN)
  assert.equal(second.state.projection?.status, "interrupted")
  // One read per open: the stored path on the second one, never both.
  assert.equal(eventRequests(routes, LOST_RUN).length, 2)
})

test("a stored OLDER run is restored first and then replaced by the newer interrupted run, never the other way round", async (t) => {
  installWindow(t)
  writeStoredDesktopAgentRunId(WORKSPACE_ID, CONVERSATION_ID, WORKSPACE_ROOT, OLDER_RUN, IDENTITY)
  const routes = createDesktopRoutes({ journal: { [OLDER_RUN]: olderFinishedRunEvents(), [LOST_RUN]: lostRunEvents() } })
  // The stored run's read answers AFTER the history: the two must not race.
  const hold = deferred()
  routes.holdEvents.set(OLDER_RUN, hold)
  const pending = openConversation({ routes, entries: persistedTurnEntries })
  await new Promise((resolve) => setTimeout(resolve, 20))
  hold.resolve()
  const opened = await pending
  await opened.settle()
  assert.equal(opened.state.projection?.runId, LOST_RUN)
  assert.equal(opened.state.projection?.status, "interrupted")
  assert.equal(eventRequests(routes, LOST_RUN).length, 1)
})

test("a read that failed is not a verdict: the next history answer asks again, and only then", async (t) => {
  installWindow(t)
  const routes = createDesktopRoutes({ journal: { [LOST_RUN]: lostRunEvents() } })
  routes.failEventsOnce.add(LOST_RUN)
  const opened = await openConversation({ routes, entries: persistedTurnEntries })
  const shown = () => opened.state.projection
  assert.equal(shown(), null)
  assert.equal(eventRequests(routes, LOST_RUN).length, 1, "no retry loop after a failed read")
  await opened.settle()
  assert.equal(eventRequests(routes, LOST_RUN).length, 1)
  await opened.refreshHistory()
  assert.equal(eventRequests(routes, LOST_RUN).length, 2)
  assert.equal(shown()?.status, "interrupted")
  await opened.refreshHistory()
  assert.equal(eventRequests(routes, LOST_RUN).length, 2, "once shown, the run is not read again")
})

test("the selector only ever names the conversation's newest run, and never displaces a live or newer one", () => {
  const lost = historyItem(lostRunEvents())
  const older = historyItem(olderFinishedRunEvents())
  const never = () => false
  const select = (projection: CodevalancheAgentStudioProjection | null, runHistory = [older, lost], conversationId = CONVERSATION_ID) =>
    selectAgentChatOpenRunToHydrate({ conversationId, projection, runHistory, isAlreadyAttempted: never })
  const projectionOf = (events: CodevalancheAgentEvent[]) =>
    buildCodevalancheAgentStudioProjection({ state: replayCodevalancheAgentRun(events), events })

  assert.equal(select(null), LOST_RUN)
  assert.equal(select(null, [older, lost], "another-conversation"), null)
  assert.equal(select(projectionOf(lostRunEvents())), null, "already on screen")
  assert.equal(select(projectionOf(olderFinishedRunEvents())), LOST_RUN, "an older finished run gives way")
  // A newer finished run of the same conversation: the interrupted one is history, not the question.
  const newer = { ...older, runId: "run_newer", lastTs: "2026-09-23T03:00:00.000Z" }
  assert.equal(select(null, [older, lost, newer]), null)
  // A projection the history does not list yet is newer than the history read.
  const unlisted = { ...projectionOf(olderFinishedRunEvents()), runId: "run_not_in_history_yet" }
  assert.equal(select(unlisted), null)
  // A live run, or one waiting on the person, owns the screen.
  const running = projectionOf(lostRunEvents().slice(0, 3))
  assert.equal(running.status, "running_external_agent")
  assert.equal(select({ ...running, runId: OLDER_RUN }), null)
  assert.equal(selectAgentChatOpenRunToHydrate({ conversationId: CONVERSATION_ID, projection: null, runHistory: [older, lost], isAlreadyAttempted: (runId) => runId === LOST_RUN }), null)

  assert.equal(isAgentChatRunAnswerMissingFromTranscript({ runId: LOST_RUN, entries: promptOnlyEntries }), true)
  assert.equal(isAgentChatRunAnswerMissingFromTranscript({ runId: LOST_RUN, entries: persistedTurnEntries }), false)
})

// N88: the thread was open at the kill, so the lost run's id was stored; the project engine then
// started the agent again and its new run answered. Repeat on the old row sent the task again.
const RESTARTED_RUN = "run_n88_restarted"
const restartedRunEvents = (end: "finished" | "failed" | "interrupted") => [
  runStarted(RESTARTED_RUN, 31),
  journalEvent(RESTARTED_RUN, 2, 31, "tool.requested", { ...external, cancelPolicy: "boundary_only", input: { prompt: PROMPT, workspaceRoot: WORKSPACE_ROOT } }),
  journalEvent(RESTARTED_RUN, 3, 32, "tool.started", external),
  ...(end === "interrupted"
    ? [journalEvent(RESTARTED_RUN, 4, 39, "tool.failed", { ...external, error: { code: "external_agent_interrupted_by_runtime_restart", message: "The worker did not survive the previous process." } })]
    : end === "failed"
      ? [journalEvent(RESTARTED_RUN, 4, 39, "tool.failed", { ...external, error: { code: "provider_failed", message: "provider_failed" } }), journalEvent(RESTARTED_RUN, 5, 39, "run.failed", { reason: "provider_failed" })]
      : [journalEvent(RESTARTED_RUN, 4, 39, "tool.finished", { ...external, output: { assistantMessage: "DONE" } }), journalEvent(RESTARTED_RUN, 5, 39, "run.finished", { reason: "completed" })]),
]
const restartedTurnEntries = [...persistedTurnEntries,
  reportEntry({ kind: "user", body: PROMPT, runId: RESTARTED_RUN, second: 31 }),
  reportEntry({ kind: "agent", body: "DONE", runId: RESTARTED_RUN, second: 39 })]

for (const observeCoordinatorWorkerRun of [false, true]) for (const end of ["finished", "failed"] as const) {
  test(`N88: a newer run that ${end} takes the old interrupted row's place, for good (agent's thread: ${observeCoordinatorWorkerRun})`, async (t) => {
    installWindow(t)
    writeStoredDesktopAgentRunId(WORKSPACE_ID, CONVERSATION_ID, WORKSPACE_ROOT, LOST_RUN, IDENTITY)
    const routes = createDesktopRoutes({ journal: { [LOST_RUN]: lostRunEvents(), [RESTARTED_RUN]: restartedRunEvents(end) } })
    for (const visit of ["first", "next"]) {
      const opened = await openConversation({ routes, entries: restartedTurnEntries, observeCoordinatorWorkerRun })
      assert.equal(opened.state.projection?.runId, RESTARTED_RUN, `${visit} open`)
      assert.equal(opened.state.projection?.status, end)
      assert.deepEqual(timelineParts(opened.state.projection).filter((part) => part.kind === "recovery"), [])
      assert.equal(readStoredDesktopAgentRunId(WORKSPACE_ID, CONVERSATION_ID, WORKSPACE_ROOT, IDENTITY), RESTARTED_RUN)
      opened.unmount()
    }
    assert.equal(eventRequests(routes, LOST_RUN).length, 1, "the next open goes straight to the newer run")
    assert.deepEqual(routes.requests.filter((request) => request.method !== "GET"), [], "nothing is started")
  })
}

test("N88: a run that is still the last one, or whose restart was cut too, keeps its interrupted row", async (t) => {
  installWindow(t)
  for (const [journal, shown] of [
    [{ [OLDER_RUN]: olderFinishedRunEvents(), [LOST_RUN]: lostRunEvents() }, LOST_RUN],
    [{ [LOST_RUN]: lostRunEvents(), [RESTARTED_RUN]: restartedRunEvents("interrupted") }, RESTARTED_RUN],
  ] as const) {
    writeStoredDesktopAgentRunId(WORKSPACE_ID, CONVERSATION_ID, WORKSPACE_ROOT, LOST_RUN, IDENTITY)
    const opened = await openConversation({ routes: createDesktopRoutes({ journal: { ...journal } }), entries: restartedTurnEntries })
    assert.equal(opened.state.projection?.runId, shown)
    assert.deepEqual(timelineParts(opened.state.projection).map((part) => part.kind), ["recovery"])
    opened.unmount()
  }
})

for (const nativeRunStatus of ["running", "cancel_requested", "finished", "future_status", undefined] as const) {
  test(`the cold-open selector respects ${nativeRunStatus ?? "legacy"} history for an applied diff`, async () => {
    const newest = { ...historyItem(olderFinishedRunEvents()), runId: "run_h102_applied_diff",
      status: "external_diff_decided" as const, lastTs: "2026-09-23T03:00:00.000Z",
      ...(nativeRunStatus ? { nativeRunStatus } : {}) }
    const otherConversation = { ...newest, runId: "run_other_conversation", conversationId: "another-conversation",
      status: "running" as const, lastTs: "2026-09-23T03:01:00.000Z" }
    const { ok, runs } = await fetchCodevalancheAgentStudioRunHistory({
      fetchImpl: async () => Response.json({ ok: true, runs: [historyItem(lostRunEvents()), otherConversation, newest] }),
    })
    assert.equal(ok, true)
    const expected = nativeRunStatus === "future_status" ? undefined : nativeRunStatus
    assert.equal(runs.find(run => run.runId === newest.runId)?.nativeRunStatus, expected)
    const open = { conversationId: CONVERSATION_ID, projection: null,
      runHistory: runs, observeLive: true, isAlreadyAttempted: () => false }
    const terminal = { ...open, workspaceId: WORKSPACE_ID, entries: [], lifecycleOwnsRun: false }
    const stillActive = nativeRunStatus === "running" || nativeRunStatus === "cancel_requested"

    assert.equal(openedRunHydration.selectAgentChatUnobservedTerminalRunToHydrate(terminal), null, "there is no R14 prompt")
    assert.equal(selectAgentChatOpenRunToHydrate(open), stillActive ? newest.runId : null)
    assert.equal(selectAgentChatOpenRunToHydrate({ ...open, observeLive: false }), null)

    if (!stillActive) {
      const entries = [reportEntry({ kind: "user", body: PROMPT, runId: newest.runId, second: 5 })]
      assert.equal(openedRunHydration.selectAgentChatUnobservedTerminalRunToHydrate({ ...terminal, entries }), newest.runId)
    }
  })
}

test("nothing is hydrated when the conversation's newest run is not waiting for a decision", async (t) => {
  installWindow(t)
  const routes = createDesktopRoutes({ journal: { [OLDER_RUN]: olderFinishedRunEvents() } })
  const opened = await openConversation({ routes, entries: [] })
  assert.equal(opened.state.projection, null)
  assert.equal(eventRequests(routes, OLDER_RUN).length, 0)
  assert.equal(opened.routeRefreshes.length, 0)
})

for (const gate of ["approval", "question"] as const) {
  test(`opening a worker conversation restores its native ${gate} without a browser run pointer`, async t => {
    installWindow(t)
    const event = gate === "approval"
      ? journalEvent(LOST_RUN, 4, 7, "approval.requested", { approvalId: "worker-approval", scope: "terminal.exec",
        grant: "ask", boundary: "provider", nativeRequest: { harnessId: "codex", method: "item/commandExecution/requestApproval", commandPreview: "git status" } })
      : journalEvent(LOST_RUN, 4, 7, "user_question.requested", { requestId: "worker-question", toolCallId: external.toolCallId,
        providerId: external.providerId, expiresAt: "2099-01-01T00:00:00.000Z", questions: [{ id: "choice", prompt: "Which option?",
          multiSelect: false, allowOther: false, options: [{ id: "one", label: "One" }] }] })
    const routes = createDesktopRoutes({ journal: { [LOST_RUN]: [...lostRunEvents().slice(0, 3), event] } })
    const opened = await openConversation({ routes, entries: promptOnlyEntries, observeCoordinatorWorkerRun: true })
    assert.equal(eventRequests(routes, LOST_RUN).length, 1)
    assert.equal(opened.state.projection?.runId, LOST_RUN)
    const request = gate === "approval" ? opened.state.projection?.pendingApproval : opened.state.projection?.pendingUserQuestion
    assert.equal(request?.expectedRequestEventRef, `native-request:${LOST_RUN}:4`)
    assert.equal(request?.expectedRequestRevision, 4)
    assert.deepEqual(routes.requests.filter(request => request.method !== "GET"), [])
  })
}

test("an explicit native request hydrates its exact run only inside its own worker conversation", async t => {
  installWindow(t)
  const pending = journalEvent(LOST_RUN, 2, 7, "approval.requested", { approvalId: "linked-approval", scope: "terminal.exec",
    grant: "ask", nativeRequest: { harnessId: "codex", method: "item/commandExecution/requestApproval", commandPreview: "git status" } })
  const start = runStarted(LOST_RUN, 5)
  const routes = createDesktopRoutes({ journal: { [LOST_RUN]: [start, pending], [OLDER_RUN]: olderFinishedRunEvents() } })
  const opened = await openConversation({ routes, entries: [], requestedNativeRunId: LOST_RUN })
  assert.equal(opened.state.projection?.pendingApproval?.expectedRequestEventRef, `native-request:${LOST_RUN}:2`)
  assert.equal(eventRequests(routes, LOST_RUN).length, 1)
  assert.equal(eventRequests(routes, OLDER_RUN).length, 0)
  assert.deepEqual(routes.requests.filter(request => request.method !== "GET"), [])

  const foreignStart = journalEvent(LOST_RUN, 1, 5, "run.started", {
    ...start.payload as object, workspace: { id: WORKSPACE_ID, rootRef: `local:${WORKSPACE_ROOT}`, conversationId: "another-conversation" },
  })
  const foreignRoutes = createDesktopRoutes({ journal: { [LOST_RUN]: [foreignStart, pending] } })
  const foreign = await openConversation({ routes: foreignRoutes, entries: [], requestedNativeRunId: LOST_RUN })
  assert.equal(foreign.state.projection, null)
  assert.deepEqual(foreignRoutes.requests.filter(request => request.method !== "GET"), [])
})

test("B6: a native run finished before attachment is read from its represented R14 prompt and refreshes the missing answer once", async (t) => {
  installWindow(t)
  const events = [
    runStarted(LOST_RUN, 5),
    journalEvent(LOST_RUN, 2, 5, "tool.requested", { ...external, cancelPolicy: "boundary_only", input: { prompt: PROMPT, workspaceRoot: WORKSPACE_ROOT } }),
    journalEvent(LOST_RUN, 3, 6, "tool.started", external),
    journalEvent(LOST_RUN, 4, 7, "tool.resolved", { ...external, output: { assistantMessage: "Native approval fixture completed." } }),
    journalEvent(LOST_RUN, 5, 7, "run.finished", { reason: "completed" }),
  ]
  const routes = createDesktopRoutes({ journal: { [LOST_RUN]: events } })
  const opened = await openConversation({ routes, entries: promptOnlyEntries })
  assert.equal(eventRequests(routes, LOST_RUN).length, 1, "no localStorage, URL or remaining queue claim is needed for the represented native run")
  assert.equal(opened.state.projection?.runId, LOST_RUN)
  assert.equal(opened.state.projection?.status, "finished", "a finished run remains terminal")
  assert.equal(opened.routeRefreshes.length, 1, "the stale server-rendered prompt must acquire its persisted answer")
  assert.deepEqual(routes.requests.filter(request => request.method !== "GET"), [], "hydration must not execute another model turn")
  const complete = [...promptOnlyEntries, reportEntry({ kind: "agent", body: "Native approval fixture completed.", runId: LOST_RUN, second: 7 })]
  await opened.rerenderWith(complete)
  await opened.refreshHistory()
  assert.equal(eventRequests(routes, LOST_RUN).length, 1)
  assert.equal(opened.routeRefreshes.length, 1)
  assert.deepEqual(projectCodevalancheStudioConversationReadModel({ serverEntries: opened.state.entries, localEntries: [] }).turns.map(turn => turn.role), ["user", "assistant"])
})

for (const change of ["history", "entries", "projection"] as const) {
  test(`F7: a terminal read invalidated by ${change} retries once after the held read settles`, async t => {
    installWindow(t)
    const events = [runStarted(LOST_RUN, 5), journalEvent(LOST_RUN, 2, 7, "run.finished", { reason: "completed" })]
    const routes = createDesktopRoutes({ journal: { [LOST_RUN]: events } })
    const held = deferred()
    routes.holdEvents.set(LOST_RUN, held)
    const opened = await openConversation({ routes, entries: promptOnlyEntries })
    assert.equal(eventRequests(routes, LOST_RUN).length, 1)
    if (change === "history") await opened.refreshHistory()
    if (change === "entries") await opened.rerenderWith([...promptOnlyEntries])
    if (change === "projection") await opened.adoptProjection(buildCodevalancheAgentStudioProjection({ state: replayCodevalancheAgentRun(events), events }))
    assert.equal(eventRequests(routes, LOST_RUN).length, 1, "the replacement must wait for the cancelled read")
    held.resolve()
    await opened.settle()
    assert.equal(eventRequests(routes, LOST_RUN).length, 2, "one dependency cancellation schedules one bounded retry")
    assert.equal(opened.state.projection?.runId, LOST_RUN)
    assert.equal(opened.state.projection?.status, "finished")
    assert.deepEqual(opened.requestedRefreshKeys, [LOST_RUN])
    assert.equal(opened.routeRefreshes.length, 1)
    await opened.settle()
    await opened.refreshHistory()
    assert.equal(eventRequests(routes, LOST_RUN).length, 2, "successful hydration cannot cause duplicate reads")
    assert.deepEqual(routes.requests.filter(request => request.method !== "GET"), [])
  })
}

for (const guard of ["model", "writer", "unmount", "newer-run", "answer"] as const) {
  test(`F7: a held terminal read respects the ${guard} guard after cancellation`, async t => {
    installWindow(t)
    const events = [runStarted(LOST_RUN, 5), journalEvent(LOST_RUN, 2, 7, "run.finished", { reason: "completed" })]
    const routes = createDesktopRoutes({ journal: { [LOST_RUN]: events } })
    const held = deferred()
    routes.holdEvents.set(LOST_RUN, held)
    const opened = await openConversation({ routes, entries: promptOnlyEntries })
    if (guard === "model") opened.revokeModel()
    if (guard === "writer") opened.attachWriter()
    if (guard === "unmount") opened.unmount()
    if (guard === "newer-run") await opened.adoptProjection({ ...buildCodevalancheAgentStudioProjection({ state: replayCodevalancheAgentRun(events), events }), runId: "unlisted-newer-run" })
    else if (guard === "answer") await opened.rerenderWith(persistedTurnEntries)
    else if (guard !== "unmount") await opened.refreshHistory()
    held.resolve()
    await opened.settle()
    assert.equal(eventRequests(routes, LOST_RUN).length, 1, "obsolete reads must not acquire a new authority or retry")
    assert.equal(opened.routeRefreshes.length, 0)
    assert.equal(opened.state.projection?.runId ?? null, guard === "newer-run" ? "unlisted-newer-run" : null)
  })
}

test("F7: a terminal transport failure still waits for a fresh history answer instead of retrying itself", async t => {
  installWindow(t)
  const events = [runStarted(LOST_RUN, 5), journalEvent(LOST_RUN, 2, 7, "run.finished", { reason: "completed" })]
  const routes = createDesktopRoutes({ journal: { [LOST_RUN]: events } })
  routes.failEventsOnce.add(LOST_RUN)
  const opened = await openConversation({ routes, entries: promptOnlyEntries })
  assert.equal(eventRequests(routes, LOST_RUN).length, 1)
  assert.equal(opened.state.projection, null)
  await opened.settle()
  assert.equal(eventRequests(routes, LOST_RUN).length, 1)
  await opened.refreshHistory()
  assert.equal(eventRequests(routes, LOST_RUN).length, 2)
  assert.equal(opened.routeRefreshes.length, 1)
})

test("F7: cancelling the replacement read cannot schedule a third automatic read", async t => {
  installWindow(t)
  const events = [runStarted(LOST_RUN, 5), journalEvent(LOST_RUN, 2, 7, "run.finished", { reason: "completed" })]
  const routes = createDesktopRoutes({ journal: { [LOST_RUN]: events } })
  const first = deferred(), second = deferred()
  routes.holdEvents.set(LOST_RUN, first)
  const opened = await openConversation({ routes, entries: promptOnlyEntries })
  await opened.refreshHistory()
  routes.holdEvents.set(LOST_RUN, second)
  first.resolve()
  await opened.settle()
  assert.equal(eventRequests(routes, LOST_RUN).length, 2)
  await opened.rerenderWith([...promptOnlyEntries])
  second.resolve()
  await opened.settle()
  assert.equal(eventRequests(routes, LOST_RUN).length, 2, "a dependency cancellation is not a polling loop")
  assert.equal(opened.routeRefreshes.length, 0, "both cancelled results remain obsolete")
})

test("a native run consumed to its terminal event by this open's observer needs no full fallback read", async t => {
  installWindow(t)
  const events = [runStarted(LOST_RUN, 5), journalEvent(LOST_RUN, 2, 7, "run.finished", { reason: "completed" })]
  const routes = createDesktopRoutes({ journal: { [LOST_RUN]: events } })
  const opened = await openConversation({ routes, entries: promptOnlyEntries, observedRunId: LOST_RUN })
  assert.equal(eventRequests(routes, LOST_RUN).length, 0, "the observer already consumed this exact run")
  assert.equal(opened.routeRefreshes.length, 0, "the observer owns the settlement refresh")
})

for (const previousOpen of [{ observedEpoch: "previous-model-epoch" }, { observedConversationKey: "different-conversation" }]) {
  test(`an observer from ${Object.keys(previousOpen)[0]} cannot suppress this open's hydration`, async t => {
    installWindow(t)
    const events = [runStarted(LOST_RUN, 5), journalEvent(LOST_RUN, 2, 7, "run.finished", { reason: "completed" })]
    const routes = createDesktopRoutes({ journal: { [LOST_RUN]: events } })
    const opened = await openConversation({ routes, entries: promptOnlyEntries, observedRunId: LOST_RUN, ...previousOpen })
    assert.equal(eventRequests(routes, LOST_RUN).length, 1)
    assert.equal(opened.routeRefreshes.length, 1)
  })
}

test("B6: terminal hydration requires the exact native prompt, workspace, conversation and no current writer or recovery owner", () => {
  assert.equal(typeof openedRunHydration.selectAgentChatUnobservedTerminalRunToHydrate, "function")
  const finished = historyItem([runStarted(LOST_RUN, 5), journalEvent(LOST_RUN, 2, 7, "run.finished", { reason: "completed" })])
  const input = { workspaceId: WORKSPACE_ID, conversationId: CONVERSATION_ID, projection: null,
    runHistory: [finished], entries: promptOnlyEntries, lifecycleOwnsRun: false, isAlreadyAttempted: () => false }
  const select = openedRunHydration.selectAgentChatUnobservedTerminalRunToHydrate
  assert.equal(select(input), LOST_RUN)
  assert.equal(select({ ...input, observedRunId: LOST_RUN }), null, "a completely consumed watched run does not need a full read")
  assert.equal(select({ ...input, observedRunId: OLDER_RUN }), LOST_RUN, "another watched run cannot suppress the missing answer")
  for (const status of ["finished", "failed", "cancelled"] as const) assert.equal(select({ ...input, runHistory: [{ ...finished, status }] }), LOST_RUN)
  for (const change of [
    { workspaceId: "another-workspace" }, { conversationId: "another-conversation" },
    { entries: [] }, { entries: persistedTurnEntries }, { lifecycleOwnsRun: true }, { isAlreadyAttempted: () => true },
    { entries: [{ ...promptOnlyEntries[0]!, id: "client-authored-prompt" }] },
    { runHistory: [{ ...finished, status: "running_external_agent" as const }] },
    { runHistory: [{ ...finished, status: "interrupted" as const }] },
  ]) assert.equal(select({ ...input, ...change }), null)
  const running = buildCodevalancheAgentStudioProjection({ state: replayCodevalancheAgentRun(lostRunEvents().slice(0, 3)), events: lostRunEvents().slice(0, 3) })
  assert.equal(select({ ...input, projection: running }), null)
  const runningHistory = { ...input, runHistory: [{ ...finished, status: "running_external_agent" as const }] }
  for (const status of ["finished", "failed", "cancelled"] as const) {
    const terminalProjection = { ...running, status }
    assert.equal(select({ ...runningHistory, projection: terminalProjection }), LOST_RUN, "a same-run terminal first read overrides only stale running history")
    assert.equal(select({ ...runningHistory, runHistory: [{ ...finished, status: "running" }], projection: terminalProjection }), LOST_RUN)
    assert.equal(select({ ...runningHistory, projection: { ...terminalProjection, runId: OLDER_RUN } }), null, "a different run's terminal read cannot authorize hydration")
    assert.equal(select({ ...runningHistory, projection: terminalProjection, lifecycleOwnsRun: true }), null)
    assert.equal(select({ ...runningHistory, projection: terminalProjection, isAlreadyAttempted: () => true }), null)
    assert.equal(select({ ...runningHistory, projection: terminalProjection, entries: persistedTurnEntries }), null)
    assert.equal(select({ ...runningHistory, projection: terminalProjection, entries: [{ ...promptOnlyEntries[0]!, id: "client-authored-prompt" }] }), null)
  }
  assert.equal(select({ ...runningHistory, projection: null }), null, "running history alone does not attach a run")
  assert.equal(select({ ...runningHistory, projection: running }), null, "an already live observer remains the owner")
  const interrupted = buildCodevalancheAgentStudioProjection({ state: replayCodevalancheAgentRun(lostRunEvents()), events: lostRunEvents() })
  assert.equal(select({ ...input, projection: interrupted }), null, "existing recovery owner is preserved")
  assert.equal(select({ ...input, projection: { ...running, runId: "unlisted-new-run", status: "finished" } }), null)
  const newer = { ...finished, runId: "newer-run", lastTs: "2026-09-23T03:00:00.000Z" }
  assert.equal(select({ ...input, runHistory: [finished, newer] }), null, "an older represented run does not replace the newest one")
  assert.equal(select({ ...runningHistory, runHistory: [...runningHistory.runHistory, newer], projection: { ...running, status: "finished" } }), null)
})

test("opening an automation's conversation while it waits shows its approval, though no window started it", async t => {
  installWindow(t)
  const runId = "run_automation_0123456789abcdef"
  const events = [
    runStarted(runId, 5),
    journalEvent(runId, 2, 5, "tool.requested", { ...external, cancelPolicy: "boundary_only", input: { prompt: PROMPT, workspaceRoot: WORKSPACE_ROOT } }),
    journalEvent(runId, 3, 6, "tool.started", external),
    journalEvent(runId, 4, 7, "approval.requested", { approvalId: "automation-approval", scope: "terminal.exec",
      grant: "ask", boundary: "provider", nativeRequest: { harnessId: "codex", method: "item/commandExecution/requestApproval", commandPreview: "git status" } }),
  ]
  const routes = createDesktopRoutes({ journal: { [runId]: events } })
  const opened = await openConversation({ routes, entries: [reportEntry({ kind: "user", body: PROMPT, runId, second: 5 })] })
  assert.equal(opened.state.projection?.runId, runId)
  assert.equal(opened.state.projection?.pendingApproval?.expectedRequestEventRef, `native-request:${runId}:4`)
  assert.deepEqual(routes.requests.filter(request => request.method !== "GET"), [])
})

test("B6: a late claim's first terminal read refreshes its missing R14 answer and terminal history for the row's steps", async (t) => {
  installWindow(t)
  const events = [
    runStarted(LOST_RUN, 5),
    journalEvent(LOST_RUN, 2, 5, "tool.requested", { ...external, cancelPolicy: "boundary_only", input: { prompt: PROMPT, workspaceRoot: WORKSPACE_ROOT } }),
    journalEvent(LOST_RUN, 3, 6, "tool.started", external),
    journalEvent(LOST_RUN, 4, 7, "tool.resolved", { ...external, output: { assistantMessage: "Native approval fixture completed." } }),
    journalEvent(LOST_RUN, 5, 7, "run.finished", { reason: "completed" }),
  ]
  const staleHistory = historyItem(events.slice(0, 3))
  assert.equal(staleHistory.status, "running_external_agent")
  let historyReads = 0
  const routes = createDesktopRoutes({ journal: { [LOST_RUN]: events }, historyOverride: () => [historyReads++ === 0 ? staleHistory : historyItem(events)] })
  const opened = await openConversation({ routes, entries: promptOnlyEntries })
  assert.equal(opened.state.projection, null, "running history alone must not create a new observer")
  assert.equal(eventRequests(routes, LOST_RUN).length, 0)
  assert.equal(historyReads, 1)
  const firstClaimRead = await restoreCodevalancheAgentStudioRun({ runId: LOST_RUN, fetchImpl: routes.fetchImpl as never })
  assert.equal(firstClaimRead.ok, true)
  assert.equal(firstClaimRead.projection.status, "finished")
  await opened.adoptProjection(firstClaimRead.projection)
  assert.equal(opened.routeRefreshes.length, 1, "the already-terminal first read must still acquire the persisted answer")
  assert.equal(opened.state.projection?.status, "finished")
  assert.equal(historyReads, 2, "one bounded history refresh must replace the open's stale running metadata")
  assert.equal(opened.state.history[0]?.status, "finished")
  assert.equal(eventRequests(routes, LOST_RUN).length, 2, "one authoritative claim read and one guarded hydration read")
  const assistantEntry = reportEntry({ kind: "agent", body: "Native approval fixture completed.", runId: LOST_RUN, second: 7 })
  await opened.rerenderWith([...promptOnlyEntries, assistantEntry])
  const rowRun = resolveCodevalancheStudioConversationAssistantRun({ entry: assistantEntry, workspaceRuns: [], desktopRunHistory: opened.state.history })
  assert.equal(rowRun.agentRun?.status, "finished", "the canonical row must consume terminal metadata")
  assert.equal(rowRun.agentRun?.durationMs, 2000)
  assert.equal(await transcriptStepsRunId(rowRun.agentRun), LOST_RUN, "the real ChatMessage gate must expose this run's steps")
  await opened.settle()
  assert.equal(historyReads, 2, "answer adoption must not trigger another history refresh")
  assert.equal(opened.routeRefreshes.length, 1)
  assert.equal(eventRequests(routes, LOST_RUN).length, 2)
  assert.deepEqual(routes.requests.filter(request => request.method !== "GET"), [], "no model execution or queue retry is introduced")
})

test("B6: failed and cancelled runs opened before transcript refresh remain terminal and are observed once", async (t) => {
  installWindow(t)
  for (const [kind, status] of [["run.failed", "failed"], ["run.cancelled", "cancelled"]] as const) {
    const runId = `${LOST_RUN}_${status}`
    const events = [runStarted(runId, 5), journalEvent(runId, 2, 7, kind, { reason: "fixture terminal" })]
    const routes = createDesktopRoutes({ journal: { [runId]: events } })
    const opened = await openConversation({ routes, entries: [reportEntry({ kind: "user", body: PROMPT, runId, second: 5 })] })
    assert.equal(opened.state.projection?.status, status)
    assert.equal(eventRequests(routes, runId).length, 1)
    assert.equal(opened.routeRefreshes.length, 1)
    assert.deepEqual(routes.requests.filter(request => request.method !== "GET"), [])
  }
})

// N28, 13 Oct 2026: a run paused on its usage limit whose pause can no longer be
// proven (its protection data gone) used to reopen blank: the resume the restore
// asks for is refused with a 500 and a code, and the open ignored any answer
// that was not ok. It shows the refusal's sentence on the run's own history,
// keeps the breadcrumb, and asks the server once.
test("N28: a paused run whose protection data is missing reopens as its refusal, never a blank", async (t) => {
  installWindow(t)
  const PAUSED_RUN = "run_n28_pause_key_missing"
  const code = "workspace_subscription_quota_authority_key_missing"
  const model = { toolCallId: "model_n28", capabilityId: "model.invoke", providerId: "local-model" }
  const events = [
    runStarted(PAUSED_RUN, 5),
    journalEvent(PAUSED_RUN, 2, 5, "tool.requested", { ...model, cancelPolicy: "boundary_only", input: { prompt: PROMPT } }),
    journalEvent(PAUSED_RUN, 3, 6, "tool.started", model),
    journalEvent(PAUSED_RUN, 4, 7, "tool.resolved", { ...model, output: { codevalancheSubscriptionQuota: {
      format: "codevalanche-agent-subscription-quota/v1",
      details: { provider: "claude", modelId: "fixture-model", authRoute: "subscription" },
    } } }),
  ]
  assert.equal(replayCodevalancheAgentRun(events).status, "running", "the journal holds a run paused on its usage limit")
  writeStoredDesktopAgentRunId(WORKSPACE_ID, CONVERSATION_ID, WORKSPACE_ROOT, PAUSED_RUN, IDENTITY)
  const routes = createDesktopRoutes({ journal: { [PAUSED_RUN]: events }, refuseRun: { [PAUSED_RUN]: code } })
  const opened = await openConversation({ routes, entries: [reportEntry({ kind: "user", body: PROMPT, runId: PAUSED_RUN, second: 5 })] })

  const projection = opened.state.projection
  assert.equal(projection?.runId, PAUSED_RUN, "the run is on screen, not a blank")
  assert.equal(projection?.status, "failed")
  assert.equal(projection?.failedReason, code)
  assert.equal(readCodevalancheAgentFailureSentenceKey(projection?.failedReason), "studio.runStatus.failureQuotaPauseDamaged")
  assert.ok((projection?.timeline.length ?? 0) > 0, "drawn on the run's own history")
  // Nothing resent: one resume asked for, and the breadcrumb back to the run stays.
  assert.equal(routes.requests.filter((request) => request.method === "POST").length, 1)
  assert.equal(readStoredDesktopAgentRunId(WORKSPACE_ID, CONVERSATION_ID, WORKSPACE_ROOT, IDENTITY), PAUSED_RUN)
  await opened.settle()
  assert.equal(routes.requests.filter((request) => request.method === "POST").length, 1, "no retry loop")
  assert.deepEqual(opened.errors, [])
})

test("Stop on the hydrated interrupted run ends it and reads the rewritten turn once", async (t) => {
  installWindow(t)
  const journal = { [LOST_RUN]: lostRunEvents() }
  const routes = createDesktopRoutes({ journal })
  const opened = await openConversation({ routes, entries: persistedTurnEntries })
  assert.equal(opened.state.projection?.status, "interrupted")

  await opened.recover("stop")
  const recover = routes.requests.filter((request) => request.method === "POST" && request.url.endsWith(`/runs/${LOST_RUN}/recover`))
  assert.deepEqual(recover.map((request) => (request.body as { decision: string }).decision), ["stop"])
  assert.equal(opened.state.projection?.runId, LOST_RUN)
  assert.equal(opened.state.projection?.status, "cancelled")
  assert.deepEqual(timelineParts(opened.state.projection).filter((part) => part.kind === "recovery"), [])
  assert.deepEqual(opened.dispatched, [{ type: "chat/setRunning", isRunning: false }])
  // The server writes the turn again with the Stop's terminal evidence; the
  // conversation reads it once, under the run's own settled key.
  assert.equal(opened.routeRefreshes.length, 1)
  assert.ok(opened.requestedRefreshKeys.includes(LOST_RUN))
  assert.deepEqual(opened.errors, [])
})

test("rapid Continue then composer Escape sends one durable Stop for that recovery attempt", async () => {
  const requests: Array<{ runId: string; decision: "continue" | "stop" }> = []
  let releaseContinue: (() => void) | null = null
  const heldContinue = new Promise<void>((resolve) => { releaseContinue = resolve })
  let releaseStop: (() => void) | null = null
  const heldStop = new Promise<void>((resolve) => { releaseStop = resolve })
  const controller = createAgentChatPendingRecoveryChoiceController<void>(() => {})
  const scope = { conversationKey: "workspace:thread-a", runId: "interrupted-run-a" }
  const continuing = controller.beginContinue(scope, async (runId) => {
    requests.push({ runId, decision: "continue" })
    await heldContinue
  })
  assert.equal(controller.hasPending(scope.conversationKey), true)
  assert.equal(shouldStopCodevalancheComposerOnEscape({
    key: "Escape", isRunningAgent: false, recoveryContinuePending: controller.hasPending(scope.conversationKey),
  }), true, "Escape recognizes the pending start before isRunningAgent becomes true")
  const stop = controller.stopPending(scope.conversationKey, async (runId) => {
    requests.push({ runId, decision: "stop" })
    await heldStop
  })
  assert.ok(stop)
  const duplicate = controller.stopPending(scope.conversationKey, async () => { throw new Error("duplicate Stop") })
  assert.equal(duplicate, stop)
  assert.equal(controller.stopPending("workspace:thread-b", async () => { throw new Error("wrong conversation") }), null)
  assert.deepEqual(requests, [
    { runId: "interrupted-run-a", decision: "continue" },
    { runId: "interrupted-run-a", decision: "stop" },
  ])
  releaseContinue!()
  await new Promise<void>((resolve) => setImmediate(resolve))
  assert.equal(controller.hasPending(scope.conversationKey), true, "Continue stays pending until its overtaking Stop settles")
  releaseStop!()
  await Promise.all([stop, continuing])
  assert.equal(controller.hasPending(scope.conversationKey), false)
  const composerSource = await fs.readFile(path.join(root, "app/studio/_components/useCodevalancheStudioComposerSubmitActions.ts"), "utf8")
  assert.match(composerSource, /shouldStopCodevalancheComposerOnEscape\(/u)

  // Exercise the real recovery hook and Stop factory while Continue admission
  // is held. The same choice controller is passed between them by the container.
  const routed: Array<{ runId: string; decision: string }> = []
  let releaseRoutedContinue: (() => void) | null = null
  const routedContinue = new Promise<void>((resolve) => { releaseRoutedContinue = resolve })
  const activeConversationKeyRef = { current: scope.conversationKey }
  let recovery!: ReturnType<typeof useAgentChatRunRecovery>
  function RecoveryHarness() {
    recovery = useAgentChatRunRecovery({
      activeConversationKey: scope.conversationKey,
      activeConversationKeyRef,
      desktopAgentProjection: { runId: scope.runId, status: "interrupted" },
      readRecover: () => async (decision, runId) => {
        assert.ok(runId)
        routed.push({ runId, decision })
        if (decision === "continue") await routedContinue
      },
    })
    return null
  }
  renderToStaticMarkup(React.createElement(RecoveryHarness))
  const { handleRecoverDesktopAgentRun: recoverHandler, pendingRecoveryChoices: routedPending } = recovery
  const ordinaryStops: string[] = []
  const latch = createAgentChatAdmissionCancelLatch()
  const stopFor = (conversationId: string) => createAgentChatStopRunActions({
    activeConversationKey: `workspace:${conversationId}`,
    captureGoalScope: () => {
      ordinaryStops.push(conversationId)
      return { workspaceId: "workspace", conversationId, visitGeneration: 1 }
    },
    isGoalScopeCurrent: () => false,
    getActiveRunContext: () => assert.fail("the fixture has no ordinary run to stop"),
    input: { setError: () => assert.fail("Stop reported an error") },
    activeStudioRunRegistry: { getServerRunId: () => null, getController: () => null, abort: () => assert.fail("another run was aborted") },
    desktopAgentProjection: null,
    readDesktopAgentProjection: () => null,
    setDesktopAgentProjection: () => {},
    dispatchChatActionForConversation: () => {},
    router: { refresh: () => {} },
    admissionCancelLatchRef: { current: latch },
    recovery: { choices: routedPending, stop: () => recoverHandler("stop") },
  }).handleStopAgentRun
  const stopHandler = stopFor("thread-a")
  const starting = recoverHandler("continue")
  assert.equal(routedPending.hasPending(scope.conversationKey), true)
  assert.equal(shouldStopCodevalancheComposerOnEscape({ key: "Escape", isRunningAgent: false,
    recoveryContinuePending: routedPending.hasPending(scope.conversationKey) }), true)
  await Promise.all([stopHandler(), stopHandler()])
  assert.deepEqual(routed, [
    { runId: scope.runId, decision: "continue" },
    { runId: scope.runId, decision: "stop" },
  ])
  assert.deepEqual(ordinaryStops, [], "recovery owns both Stop presses in the first conversation")
  activeConversationKeyRef.current = "workspace:thread-b"
  await stopFor("thread-b")()
  assert.deepEqual(ordinaryStops, ["thread-b"])
  assert.equal(routed.length, 2, "a new conversation's Stop never addresses the older recovery run")
  releaseRoutedContinue!()
  await starting
})
