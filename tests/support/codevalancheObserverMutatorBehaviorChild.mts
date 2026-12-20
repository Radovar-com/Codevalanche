/**
 * The child process of tests/codevalanche-observer-mutator-behavior.test.mts.
 *
 * It loads NOTHING from the product before its first import of a target: its
 * own imports are Node built-ins, and product types are `import type` (erased).
 * So when it runs `mocked`, every mutator of the P4 list is already replaced
 * (`mock.module`) when the first observer -- and every module of that
 * observer's closure -- is linked. The same child run `real` gives the answers
 * with the real modules in place.
 *
 * A replaced mutator's exports are getters, and Node's generated mock module
 * reads each of them while it evaluates: so LOADING a mutator is recorded, and
 * what the getter hands out is poison -- a function proxy that records and
 * throws on any call, construction or access (property read, `in`, keys,
 * prototype...).
 *
 * One run exercises EITHER the product observers OR the oracle's probes (and,
 * mocked, the canary), never both: every record of an observers run is the
 * observers' doing. The output is written when the event loop drains
 * (`beforeExit`), so an import or a call an observer left running is recorded
 * too, not lost after the answer was taken.
 *
 * Run as: node --experimental-strip-types --experimental-test-module-mocks
 *   tests/support/codevalancheObserverMutatorBehaviorChild.mts <spec.json>
 */
import { readFileSync, writeFileSync } from "node:fs"
import assert from "node:assert/strict"
import { registerHooks } from "node:module"
import path from "node:path"
import { mock } from "node:test"
import { fileURLToPath, pathToFileURL } from "node:url"

import type { CodevalancheAgentEvent, CodevalancheAgentRunState } from "../../lib/agent/codevalancheAgentPlatformKernel.ts"

export type ObserverBehaviorSpec = {
  mode: "real" | "mocked"
  repoRoot: string
  journalPath: string
  outputPath: string
  /** What this run exercises: the P4 observers (repository paths, the ratchets' order) or the oracle's probes (absolute paths). */
  targets: { kind: "observer"; files: string[] } | { kind: "probe"; files: string[]; canary: boolean }
  /** Repository paths of the P4 mutators and their runtime export names. */
  mutators: { file: string; exports: string[] }[]
  /** The frozen clock of the exercise (ISO), the same in every run. */
  generatedAt: string
}

export type ObserverBehaviorTouch = { mutator: string; name: string; operation: string; during: string }

export type ObserverBehaviorOutput = {
  mode: ObserverBehaviorSpec["mode"]
  /** Per target: its exercised answer, as JSON, and its non-function exports. */
  answers: Record<string, { constants: Record<string, unknown>; answer: unknown }>
  /** Per target (or `context`): the error its import or exercise threw. */
  errors: Record<string, string>
  /** Per target: its function exports, and those the exercise called. */
  coverage: Record<string, { functions: string[]; exercised: string[] }>
  /** Every load of, and operation on, a replaced mutator, with the phase it happened in. */
  touched: ObserverBehaviorTouch[]
  /** Every repository file loaded, with the phase that loaded it first. */
  loaded: { file: string; during: string }[]
  /** Mocked probe run: per mutator, whether importing it gave the poisoned stand-in. */
  canary: Record<string, boolean>
}

type Api = Record<string, any>
type Run = { runId: string; events: CodevalancheAgentEvent[] }
type Context = {
  journal: CodevalancheAgentEvent[]
  runs: Run[]
  states: Map<string, CodevalancheAgentRunState>
  generatedAt: string
}

const REPLAY = "lib/agent/codevalancheAgentRunReplay.ts"
const POISON_MARK = "p4_observer_reached_mutator"
/** A secret-shaped literal the redaction must take out, beside the journal's own output. */
const PLANTED_SECRET_TEXT = "export OPENAI_API_KEY=sk-p4abcdefghijklmnopqrstuvwxyz0123456789"

const stateOf = (context: Context, run: Run) => context.states.get(run.runId)!

/** Text a run wrote: tool output chunks and evidence contents, in journal order. */
function outputTexts(run: Run): string[] {
  return run.events.flatMap((event) => {
    const payload = event.payload as { chunk?: unknown; content?: unknown } | null
    const text = event.kind === "tool.stdout" || event.kind === "tool.stderr" ? payload?.chunk : event.kind === "evidence.added" ? payload?.content : null
    return typeof text === "string" ? [text] : []
  })
}

/** The unified diff a run's external agent returned, or "". */
function unifiedDiffOf(state: CodevalancheAgentRunState): string {
  for (const toolCall of state.toolCalls) {
    const content = (toolCall.output as { diffArtifact?: { content?: unknown } } | null)?.diffArtifact?.content
    if (typeof content === "string") return content
  }
  return ""
}

/**
 * One exercise per P4 observer: every function it exports is called on every
 * run of the journal (or on the whole journal), and the answer is returned.
 * An observer with no entry here is reported as an error, not skipped.
 */
const EXERCISES: Readonly<Record<string, (api: Api, context: Context) => unknown>> = {
  "lib/ai/codevalancheHarnessRuntimeAdapters.ts": async (api) => {
    const keys = ["__codevalancheHarnessFollowUpLedgerV1", "__codevalancheClaudeCliLiveInputsV1", "__codevalancheCodexCliLiveInputsV1"] as const
    const root = globalThis as Record<string, any>
    const before = keys.map((key) => Object.getOwnPropertyDescriptor(root, key))
    assert.deepEqual(before, [undefined, undefined, undefined], "projection reads did not create native state")
    const capabilities = [null, undefined, "", "claude-code", "codex", "deepseek-harness", "gemini-cli", "zcode", "grok", "toString"].map((harnessId) => ({
      harnessId: harnessId ?? null,
      followUp: api.hasCodevalancheHarnessNativeFollowUpInputAdapter(harnessId),
      resume: api.hasCodevalancheHarnessNativeQuestionResumeAdapter(harnessId),
      parameter: api.hasCodevalancheHarnessNativeParameterWriter(harnessId),
      extras: api.readCodevalancheHarnessLiveInputExtras(harnessId),
    }))
    const absent = await api.readCodevalancheHarnessFollowUpDeliveryEvidence({ runId: "b3", messageId: "message" })
    const blank = await api.readCodevalancheHarnessFollowUpDeliveryEvidence({ runId: "b3", messageId: " " })
    const notLive = await api.probeCodevalancheHarnessLiveFollowUpRun("b3")
    assert.deepEqual(keys.map((key) => Object.getOwnPropertyDescriptor(root, key)), before, "all fresh read APIs leave global maps absent")
    const refuse = () => { throw new Error("b3 observation mutated native state") }
    const readOnly = (entries: [string, unknown][]) => Object.freeze(Object.assign(new Map(entries), { set: refuse, delete: refuse, clear: refuse }))
    const dispatches = [
      { ok: true, harnessId: "codex" },
      { ok: false, error: "stdin_closed" },
      { ok: false, error: "delivery_indeterminate" },
      { ok: false, error: "delivery_failed" },
    ]
    const entries = dispatches.map((dispatch, index) => [`b3\u0000m${index}`, Object.freeze({ message: "unchanged", settled: true, promise: Promise.resolve(dispatch) })] as [string, unknown])
    entries.push(["b3\u0000pending", Object.freeze({ message: "unchanged", settled: false, promise: new Promise(() => {}) })])
    const rejected = Promise.reject(new Error("provider disappeared"))
    void rejected.catch(() => {})
    entries.push(["b3\u0000rejected", Object.freeze({ message: "unchanged", settled: true, promise: rejected })])
    const ledger = readOnly(entries)
    const nativeEntry = Object.freeze({ token: Object.freeze({}), live: Object.freeze({ deliver: refuse }) })
    try {
      root[keys[0]] = ledger
      root[keys[1]] = readOnly([["claude-live", nativeEntry]])
      root[keys[2]] = readOnly([["codex-live", nativeEntry]])
      const evidence = await Promise.all([" m0 ", "m1", "m2", "m3", "pending", "rejected", "missing"].map((messageId) =>
        api.readCodevalancheHarnessFollowUpDeliveryEvidence({ runId: "b3", messageId })))
      const live = await Promise.all(["claude-live", "codex-live", "ended"].map((runId) => api.probeCodevalancheHarnessLiveFollowUpRun(runId)))
      assert.equal(root[keys[0]], ledger)
      assert.deepEqual([...ledger], entries, "ledger entries stay identical, including in-flight promises")
      root[keys[1]] = Object.freeze({ has: () => { throw new Error("unavailable probe") } })
      const failed = await api.probeCodevalancheHarnessLiveFollowUpRun("ended")
      const liveAfterFailedProbe = await api.probeCodevalancheHarnessLiveFollowUpRun("codex-live")
      return { capabilities, absent, blank, notLive, evidence, live, failed, liveAfterFailedProbe }
    } finally {
      for (const key of keys) delete root[key]
    }
  },
  "lib/agent/codevalancheAgentRunControlProjection.ts": (api, context) => context.runs.map((run) => {
    const state = stateOf(context, run)
    const revision = api.readCodevalancheAgentRunControlRevision(run.events)
    const control = api.buildCodevalancheAgentRunControlProjection(state, revision)
    return {
      revision,
      control,
      current: api.isCodevalancheAgentRunControlOf(control, state, revision),
      behind: api.isCodevalancheAgentRunControlOf(control, state, { ...revision, lastSeq: revision.lastSeq + 1 }),
    }
  }),
  "lib/agent/codevalancheAgentRunStatusTable.ts": (api, context) => {
    const statuses = [...api.CODEVALANCHE_AGENT_RUN_TABLE_STATUSES as string[], ...[...context.states.values()].map((state) => state.status), "", "from_a_newer_build"]
    const capabilities = Object.keys(api.readCodevalancheAgentRunStatusCapabilities("finished")).filter((key) => key !== "outcome")
    // The screen-facing readers take a projection: the status alone, the engine's reading alone, and both disagreeing.
    const projections = (status: string) => [
      { runId: "run-1", status, nativeRunStatus: null },
      { runId: "run-1", status, nativeRunStatus: status },
      { runId: "run-1", status: "running", nativeRunStatus: status },
      { runId: "run-1", status, nativeRunStatus: "running" },
    ]
    const screens = (status: string) => [null, ...projections(status)].map((projection) => ({
      lifecycle: api.readCodevalancheAgentStudioLifecycleStatus(projection),
      display: api.readCodevalancheAgentStudioDisplayStatus(projection),
      liveRunId: api.resolveCodevalancheLiveStepsRunId(projection, "admitted-run"),
      liveRunIdNoAdmission: api.resolveCodevalancheLiveStepsRunId(projection),
    }))
    return statuses.map((status) => ({
      status,
      row: api.readCodevalancheAgentRunStatusCapabilities(status),
      outcome: api.readCodevalancheAgentRunStatusOutcome(status),
      has: Object.fromEntries(capabilities.map((capability) => [capability, api.hasCodevalancheAgentRunStatusCapability(status, capability)])),
      screens: screens(status),
    }))
  },
  "lib/agent/codevalancheAgentStudioProjection.ts": (api, context) => {
    const perRun = context.runs.map((run) => {
      const state = stateOf(context, run)
      const row = api.buildCodevalancheAgentStudioRunHistoryRow(run.events, state)
      return {
        projection: api.buildCodevalancheAgentStudioProjection({ state, events: run.events }),
        core: api.buildCodevalancheAgentStudioCoreProjection({ state, events: run.events }),
        timeline: api.buildCodevalancheAgentStudioTimeline(run.events),
        proofCard: api.buildCodevalancheAgentStudioProofCard({ state }),
        row,
        rowMatches: [
          api.matchesCodevalancheAgentStudioRunHistoryFilters(row, {}),
          api.matchesCodevalancheAgentStudioRunHistoryFilters(row, { workspaceRoot: "C:\\repo\\", capabilityId: "external_agent.run" }),
        ],
        stoppedWhenAppClosed: api.wasCodevalancheAgentRunStoppedWhenAppClosed(state),
        workspaceRoot: api.normalizeCodevalancheAgentStudioWorkspaceRoot(
          api.resolveCodevalancheAgentStudioWorkspaceRootFromRef(state.workspace?.rootRef ?? null)),
        changedPaths: api.extractChangedPathsFromUnifiedDiff(unifiedDiffOf(state)),
        redacted: [...outputTexts(run), PLANTED_SECRET_TEXT].map((text) => api.redactCodevalancheAgentStudioProjectionText(text)),
      }
    })
    const readStateAtHead = (runId: string) => context.states.get(runId)
    const history = api.buildCodevalancheAgentStudioRunHistory(context.journal, { readStateAtHead })
    return {
      perRun,
      history,
      terminalOnly: api.buildCodevalancheAgentStudioRunHistory(context.journal, { capabilityId: "terminal.exec", readStateAtHead }),
      reversedOrder: [...history].reverse().sort((left, right) => api.compareCodevalancheAgentStudioRunHistoryItems(left, right)).map((item: { runId: string }) => item.runId),
      // F5: a live harness reading in the Studio's shape, with and without a reported threshold.
      liveContext: [null, 150_000, undefined].map((threshold) => api.projectCodevalancheAgentStudioContextOccupancy(threshold === null ? null : {
        driverId: "codex", selectedModelId: "codex:gpt-5", connectionId: "account-a", activeContextTokens: 42_750, effectiveWindowTokens: 200_000,
        ...(threshold ? { autoCompactThresholdTokens: threshold } : {}), source: "provider_reported", precision: "exact",
      })),
    }
  },
  "lib/agent/codevalancheAgentStudioProjectionExternalPreview.ts": (api, context) => context.runs.map((run) => {
    const state = stateOf(context, run)
    return {
      latestExternal: api.findLatestExternalAgentToolCall(state.toolCalls)?.toolCallId ?? null,
      toolCalls: state.toolCalls.map((toolCall) => ({
        diff: api.buildExternalDiffPreview(toolCall, state.evidence),
        codex: api.buildCodexRunPreview(toolCall, state),
        fileSafety: api.buildRunFileSafetyPreview(toolCall),
        audit: api.buildWorkspaceMutationAuditPreview(toolCall, state),
        auditWithOverlap: api.buildWorkspaceMutationAuditPreviewWithOverlap(toolCall, state),
        assistantMessage: api.buildExternalAgentAssistantMessagePreview(toolCall),
      })),
      changedPaths: api.extractChangedPathsFromUnifiedDiff(unifiedDiffOf(state)),
      comparableRoot: api.normalizeComparablePath(` "C:\\Repo\\${run.runId}\\" `),
    }
  }),
  "lib/agent/codevalancheAgentStudioProjectionRedaction.ts": (api, context) =>
    [...context.runs.flatMap(outputTexts), PLANTED_SECRET_TEXT].map((text) => api.redactCodevalancheAgentStudioProjectionText(text)),
  [REPLAY]: (api, context) => context.runs.map((run) => api.replayCodevalancheAgentRun(run.events)),
  "lib/agent/codevalancheAgentRunOsProjection.ts": (api, context) => context.runs.map((run) =>
    api.buildCodevalancheAgentRunOsProjectionBundle({ state: stateOf(context, run), events: run.events, generatedAt: context.generatedAt })),
}

/** A synthetic probe exports `project(journal)`. */
const PROBE_EXERCISE = (api: Api, context: Context) => api.project(context.journal)

async function main(spec: ObserverBehaviorSpec, output: ObserverBehaviorOutput): Promise<void> {
  const repoRoot = path.resolve(spec.repoRoot)
  const repoUrl = (file: string) => pathToFileURL(path.join(repoRoot, file)).href
  let during = "setup"

  // Every repository file this process loads, by the phase that loaded it first.
  const seen = new Set<string>()
  registerHooks({
    load(url, context, nextLoad) {
      if (url.startsWith("file:")) {
        const file = path.relative(repoRoot, fileURLToPath(url.replace(/[?#].*$/u, ""))).replaceAll("\\", "/")
        if (!file.startsWith("..") && !path.isAbsolute(file) && !seen.has(file)) {
          seen.add(file)
          output.loaded.push({ file, during })
        }
      }
      return nextLoad(url, context)
    },
  })

  const touch = (mutator: string, name: string, operation: string) => {
    output.touched.push({ mutator, name, operation, during })
  }
  const poison = (mutator: string, name: string) => {
    const refuse = (operation: string): never => {
      touch(mutator, name, operation)
      throw new Error(`${POISON_MARK} ${mutator}#${name} (${operation}) during ${during}`)
    }
    return new Proxy(function poisoned() {}, {
      apply: () => refuse("call"),
      construct: () => refuse("construct"),
      get: (_target, key) => refuse(`get ${String(key)}`),
      set: (_target, key) => refuse(`set ${String(key)}`),
      has: (_target, key) => refuse(`has ${String(key)}`),
      ownKeys: () => refuse("ownKeys"),
      getOwnPropertyDescriptor: (_target, key) => refuse(`getOwnPropertyDescriptor ${String(key)}`),
      defineProperty: (_target, key) => refuse(`defineProperty ${String(key)}`),
      deleteProperty: (_target, key) => refuse(`deleteProperty ${String(key)}`),
      getPrototypeOf: () => refuse("getPrototypeOf"),
      setPrototypeOf: () => refuse("setPrototypeOf"),
      isExtensible: () => refuse("isExtensible"),
      preventExtensions: () => refuse("preventExtensions"),
    })
  }
  type ModuleMockOptions = NonNullable<Parameters<typeof mock.module>[1]> & { exports?: Record<string, unknown> }
  if (spec.mode === "mocked") {
    for (const mutator of spec.mutators) {
      const exports: Record<string, unknown> = {}
      for (const name of mutator.exports) {
        Object.defineProperty(exports, name, {
          enumerable: true,
          get: () => {
            touch(mutator.file, name, "load")
            return poison(mutator.file, name)
          },
        })
      }
      const options: ModuleMockOptions = { exports }
      mock.module(repoUrl(mutator.file), options)
    }
  }
  // The same frozen clock in every run: a value derived from "now" cannot differ between them.
  mock.timers.enable({ apis: ["Date"], now: Date.parse(spec.generatedAt) })

  const journal = JSON.parse(readFileSync(spec.journalPath, "utf8")) as CodevalancheAgentEvent[]
  const byRun = new Map<string, CodevalancheAgentEvent[]>()
  for (const event of journal) byRun.set(event.runId, [...(byRun.get(event.runId) ?? []), event])
  const context: Context = { journal, runs: [...byRun].map(([runId, events]) => ({ runId, events })), states: new Map(), generatedAt: spec.generatedAt }

  const exercise = async (key: string, url: string, run: ((api: Api, context: Context) => unknown) | undefined) => {
    during = key
    try {
      if (!run) throw new Error(`no exercise for observer ${key}`)
      const namespace = await import(url) as Api
      const exercised = new Set<string>()
      const api = new Proxy(namespace, {
        get(target, name, receiver) {
          const value = Reflect.get(target, name, receiver)
          if (typeof name === "string" && typeof value === "function") exercised.add(name)
          return value
        },
      })
      const answer = await run(api, context)
      const constants = Object.fromEntries(Object.entries(namespace).filter(([, value]) => typeof value !== "function"))
      output.answers[key] = JSON.parse(JSON.stringify({ constants, answer }))
      output.coverage[key] = {
        functions: Object.keys(namespace).filter((name) => typeof namespace[name] === "function").sort(),
        exercised: [...exercised].sort(),
      }
    } catch (error) {
      output.errors[key] = error instanceof Error ? error.message : String(error)
    }
  }

  if (spec.targets.kind === "observer") {
    // The states every projection is built from, replayed here by the replay observer itself.
    during = "context"
    try {
      const replay = await import(repoUrl(REPLAY)) as Api
      for (const run of context.runs) context.states.set(run.runId, replay.replayCodevalancheAgentRun(run.events))
    } catch (error) {
      output.errors.context = error instanceof Error ? error.message : String(error)
      return
    }
    for (const observer of spec.targets.files) await exercise(observer, repoUrl(observer), EXERCISES[observer])
    return
  }

  for (const probe of spec.targets.files) await exercise(probe, pathToFileURL(probe).href, PROBE_EXERCISE)
  if (spec.mode === "mocked" && spec.targets.canary) {
    during = "canary"
    for (const mutator of spec.mutators) {
      const namespace = await import(repoUrl(mutator.file)) as Api
      let intercepted = false
      try {
        void (namespace[mutator.exports[0]!] as { probe?: unknown }).probe
      } catch (error) {
        intercepted = error instanceof Error && error.message.startsWith(POISON_MARK)
      }
      output.canary[mutator.file] = intercepted
    }
  }
}

const specification = JSON.parse(readFileSync(process.argv[2]!, "utf8")) as ObserverBehaviorSpec
const result: ObserverBehaviorOutput = { mode: specification.mode, answers: {}, errors: {}, coverage: {}, touched: [], loaded: [], canary: {} }
main(specification, result).then(
  () => process.once("beforeExit", () => writeFileSync(specification.outputPath, JSON.stringify(result))),
  (error: unknown) => {
    console.error(error)
    process.exitCode = 1
  },
)
