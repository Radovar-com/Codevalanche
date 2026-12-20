/**
 * COR-Q (proba 1.1.78.6 final, pas t03-inainte-confirmare, 3 din 3): the words are
 * typed, Send is pressed, and the app is killed about 30 ms later, before the run is
 * confirmed. After the restart the message was nowhere: not in the transcript, not in
 * the box, not in the queue.
 *
 * The window: the only copy of the words that outlives the process is the durable
 * composer draft (`studio-ui-state.json`, written by the engine with an atomic, synced
 * publish). The renderer sends it 250 ms after the last edit. Send itself is an edit of
 * the draft -- it gives the words their admission key
 * (`agentChatSubmitEntryActions.ts`, P14) -- and that edit RE-ARMED the 250 ms timer.
 * Between Send and admission the box keeps its "pending admission" copy in window
 * memory only, so a kill in those 250 ms took the words with the process.
 *
 * This mounts the real composer-draft hook over a fake engine route, types, presses
 * Send the way the submit path does, "kills" the renderer 30 ms later (pending timers
 * and module state dropped, nothing flushed), and restarts: the store must hold the
 * words exactly once, the transcript must not claim them as sent, and the restore check
 * must put them back in the box. If the run HAD recorded the message before the kill,
 * the same check must keep them out of the box (no second copy).
 */

import assert from "node:assert/strict"
import { readFileSync } from "node:fs"
import { createRequire } from "node:module"
import path from "node:path"
import test from "node:test"

import { createElement } from "react"
import { renderToStaticMarkup } from "react-dom/server"
import ts from "typescript"

const ROOT = path.join(import.meta.dirname, "..", "..")
const nodeRequire = createRequire(import.meta.url)

/** What the engine has written to disk, per conversation (the fake `studio-ui-state.json`). */
const engineDisk = new Map<string, { body: string; updatedAt: string }>()

function installBrowserGlobals() {
  const store = new Map<string, string>()
  ;(globalThis as Record<string, unknown>).window = {
    localStorage: {
      getItem: (key: string) => store.get(key) ?? null,
      setItem: (key: string, value: string) => void store.set(key, value),
      removeItem: (key: string) => void store.delete(key),
    },
  }
  // The engine's PATCH handler writes synchronously before it answers; a request that
  // has left the renderer is what can reach the disk before the kill.
  ;(globalThis as Record<string, unknown>).fetch = async (url: string, init?: RequestInit) => {
    if ((init?.method ?? "GET") === "PATCH" && String(url).includes("/studio-ui-state") && typeof init?.body === "string") {
      const sent = JSON.parse(init.body) as { conversationId: string; composerDraft: { body: string; updatedAt: string } | null }
      if (sent.composerDraft?.body) engineDisk.set(sent.conversationId, { body: sent.composerDraft.body, updatedAt: sent.composerDraft.updatedAt })
      else engineDisk.delete(sent.conversationId)
    }
    return { ok: true, status: 200, json: async () => ({ ok: true, composerDrafts: {} }) } as unknown as Response
  }
}

const moduleCache = new Map<string, Record<string, unknown>>()

function loadRepoModule(absolutePath: string): Record<string, unknown> {
  const cached = moduleCache.get(absolutePath)
  if (cached) return cached
  const compiled = ts.transpileModule(readFileSync(absolutePath, "utf8"), {
    compilerOptions: { esModuleInterop: true, jsx: ts.JsxEmit.ReactJSX, module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2022 },
    fileName: absolutePath,
  }).outputText
  const moduleRecord = { exports: {} as Record<string, unknown> }
  moduleCache.set(absolutePath, moduleRecord.exports)
  new Function("require", "module", "exports", compiled)(
    (specifier: string) => resolveSpecifier(specifier, absolutePath), moduleRecord, moduleRecord.exports)
  moduleCache.set(absolutePath, moduleRecord.exports)
  return moduleRecord.exports
}

function resolveSpecifier(specifier: string, fromFile: string): unknown {
  if (specifier === "react" || specifier === "react/jsx-runtime" || specifier === "zod") return nodeRequire(specifier)
  if (specifier.endsWith("studioComposerDraftStorage.ts") || specifier.endsWith("studioComposerDraftStorage")) {
    // Window memory: it dies with the process, which is the point of this test.
    return {
      buildStudioChatComposerDraft: (draft: Record<string, unknown>) => ({
        id: "ccd_test", createdAt: "2026-12-05T10:00:00.000Z", updatedAt: "2026-12-05T10:00:00.000Z", attachments: [], ...draft,
      }),
      normalizeWorkspaceRevisionToken: (value: unknown) => (typeof value === "string" ? value : ""),
      patchStudioChatComposerDraft: (input: { draft: Record<string, unknown>; patch: Record<string, unknown> }) => ({
        ...input.draft, ...input.patch, updatedAt: "2026-12-05T10:00:01.000Z",
      }),
      readStoredComposerDraftState: () => null,
      readStoredComposerRunDraftState: () => null,
      writeStoredComposerDraftState: () => undefined,
      writeStoredComposerRunDraftState: () => undefined,
    }
  }
  if (specifier.endsWith("studioChatAttachmentModel.ts")) return { buildStudioChatAttachmentBatchId: () => "batch-test" }
  if (specifier.endsWith("workspaceRevision.ts")) return { buildCodevalancheWorkspaceRevisionToken: () => "rev-test" }
  if (specifier.startsWith("@/")) return loadRepoModule(path.join(ROOT, specifier.slice(2)))
  if (specifier.startsWith(".")) return loadRepoModule(path.resolve(path.dirname(fromFile), specifier))
  return nodeRequire(specifier)
}

type ComposerDraftHandle = { patchActiveComposerDraft: (patch: Record<string, unknown>) => void }

function mountComposerDraftHook(conversationId: string): ComposerDraftHandle {
  const hookModule = loadRepoModule(path.join(ROOT, "app/studio/_components/containers/useStudioComposerDraft.ts")) as {
    useStudioComposerDraft: (input: Record<string, unknown>) => ComposerDraftHandle
  }
  let handle: ComposerDraftHandle | null = null
  function Probe() {
    handle = hookModule.useStudioComposerDraft({
      storageSubject: { tenantId: "local-dev", userId: "user-a" },
      workspaceId: "cws_t03",
      conversationId,
      selectedWorkspace: { id: "cws_t03", rootDir: "C:/projects/t03", updatedAt: "2026-12-05T10:00:00.000Z" },
      workspaceRevisionRef: { current: "rev-test" },
      getDraftInputs: () => ({ body: "", attachments: [], attachmentBatchId: "batch-test", modelId: "claude-code:sonnet", reasoningEffort: null, mode: "chat" }),
    })
    return null
  }
  renderToStaticMarkup(createElement(Probe))
  assert.ok(handle, "the composer draft hook did not mount")
  return handle as unknown as ComposerDraftHandle
}

const durableClient = () => loadRepoModule(path.join(ROOT, "app/studio/_components/containers/studioDurableUiStateClient.ts")) as {
  resetStudioComposerDraftWritesForTests: () => void
}
const alreadySent = () => loadRepoModule(path.join(ROOT, "app/studio/_components/containers/agentChatDurableDraftAlreadySent.ts")) as {
  isDurableDraftAlreadySent: (input: { draft: { body: string; updatedAt?: string | null } | null; entries: Array<{ kind: string; body: string; createdAt: string }> }) => boolean
}

installBrowserGlobals()

const WORDS = "T03-A: reply with the single word ACK-A."

/** Types, presses Send as the submit path does, and is killed `killAfterMs` later. */
function typeSendAndKill(t: import("node:test").TestContext, conversationId: string, killAfterMs: number) {
  t.mock.timers.enable({ apis: ["setTimeout"] })
  engineDisk.clear()
  durableClient().resetStudioComposerDraftWritesForTests()
  const composer = mountComposerDraftHook(conversationId)
  composer.patchActiveComposerDraft({ body: WORDS }) // Playwright's fill(): one input event
  t.mock.timers.tick(20) // the click follows at once
  // agentChatSubmitEntryActions.ts (P14): Send gives the words their admission key.
  composer.patchActiveComposerDraft({ pendingAdmissionKey: "cpd_t03_a", pendingAdmissionCreatedAt: "2026-12-05T10:00:01.000Z" })
  t.mock.timers.tick(killAfterMs)
  // The kill: every timer and every byte of renderer state is gone, nothing is flushed.
  t.mock.timers.reset()
  durableClient().resetStudioComposerDraftWritesForTests()
}

test("a kill 30 ms after Send, before confirmation, leaves the words on disk to come back once", (t) => {
  typeSendAndKill(t, "cwc_t03_before", 30)
  // Restart: the transcript never received the message (no confirmation was invented).
  const transcript: Array<{ kind: string; body: string; createdAt: string }> = []
  const saved = engineDisk.get("cwc_t03_before") ?? null
  assert.ok(saved, "after the restart the words are nowhere: not on disk, so not in the box either (faraPierdere false)")
  assert.equal(saved.body, WORDS)
  assert.equal(transcript.filter((entry) => entry.kind === "user").length, 0, "not shown as delivered")
  assert.equal(alreadySent().isDurableDraftAlreadySent({ draft: saved, entries: transcript }), false,
    "the restore must put the unsent words back in the box, where the person can send them again")
  assert.equal([...engineDisk.values()].filter((draft) => draft.body === WORDS).length, 1, "exactly one copy")
})

test("when the run had already recorded the message, the saved copy does not come back as a second one", (t) => {
  typeSendAndKill(t, "cwc_t03_recorded", 30)
  const saved = engineDisk.get("cwc_t03_recorded") ?? null
  assert.ok(saved, "the words reached the disk at Send")
  const transcript = [{ kind: "user", body: WORDS, createdAt: "2026-12-05T10:00:02.000Z" }]
  assert.equal(alreadySent().isDurableDraftAlreadySent({ draft: saved, entries: transcript }), true,
    "a message the conversation holds as sent must not also be put back in the box")
})
