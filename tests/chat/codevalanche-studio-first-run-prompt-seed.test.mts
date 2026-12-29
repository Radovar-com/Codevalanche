/**
 * The first prompt survives the first run (bug hunt item 5).
 *
 * The start screen used to validate the prompt, TRIM it, and forward it as
 * `&initialPrompt=` on the `/studio` URL. Nothing on `/studio` read that
 * parameter, so the first sentence a new user wrote was discarded on the way
 * to the composer — and a copy of their private text was left in the location
 * bar and in history for the trip.
 *
 * These cases prove the whole path: raw bytes in, raw bytes out of the store
 * the composer actually reads, no prompt anywhere near a URL, and a refused
 * write reported instead of navigated past.
 */
import assert from "node:assert/strict"
import fs from "node:fs"
import path from "node:path"
import test from "node:test"

import { seedCodevalancheStudioFirstRunComposerDraft } from "../../app/studio/_components/codevalancheStudioFirstRunPromptSeed.ts"
import { armCodevalancheStudioComposerSendOnOpen, CODEVALANCHE_STUDIO_COMPOSER_SUBMIT_AFTER_ADOPT_KEY } from "../../app/studio/_components/codevalancheStudioComposerFirstRun.ts"
import { CodevalancheModelChoiceSchema } from "../../lib/codevalanche/workspace/codevalancheModelChoiceSchema.ts"
import {
  buildStudioChatComposerDraft,
  getComposerDraftStorageKey,
  readStoredComposerDraftState,
  writeStoredComposerDraftState,
} from "../../app/studio/_components/containers/studioComposerDraftStorage.ts"

const REPO_ROOT = process.cwd()
const SHELL_PATH = path.join(REPO_ROOT, "app/studio/_components/CodevalancheStudioShell.tsx")
const START_SCREEN_PATH = path.join(
  REPO_ROOT,
  "app/studio/_components/CodevalancheStudioMissingWorkspace.tsx",
)

const SUBJECT = { tenantId: "tenant-1", userId: "user-1" }
const WORKSPACE_ID = "ws-first-run"
const DRAFT_CONVERSATION_ID = "draft-new"

/** The narrow slice of `Storage` the draft store uses, plus a failure mode. */
function installMemoryLocalStorage(options: { failWrites?: boolean } = {}) {
  const entries = new Map<string, string>()
  const storage = {
    getItem: (key: string) => entries.get(key) ?? null,
    setItem: (key: string, value: string) => {
      if (options.failWrites) throw new Error("QuotaExceededError")
      entries.set(key, value)
    },
    removeItem: (key: string) => { entries.delete(key) },
    clear: () => entries.clear(),
    key: (index: number) => [...entries.keys()][index] ?? null,
    get length() { return entries.size },
  }
  const previous = (globalThis as Record<string, unknown>).window
  ;(globalThis as Record<string, unknown>).window = {
    localStorage: storage,
    dispatchEvent: () => true,
    CustomEvent: globalThis.CustomEvent,
  }
  return {
    entries,
    restore() {
      if (previous === undefined) delete (globalThis as Record<string, unknown>).window
      else (globalThis as Record<string, unknown>).window = previous
    },
  }
}

function read(filePath: string): string {
  return fs.readFileSync(filePath, "utf8").replace(/\r\n/g, "\n")
}

test("the seeded draft holds the raw prompt bytes, untrimmed and unaltered", (t) => {
  const store = installMemoryLocalStorage()
  t.after(() => store.restore())

  // Indentation, an interior blank line, a trailing newline, a tab, non-ASCII
  // and an emoji: every one of these is destroyed by a trim or a re-encode.
  const prompt = "  Fix this:\n\n\tThrow new Error(\"boom\")\n\nde ce nu merge? 🚀\n"
  assert.deepEqual(
    seedCodevalancheStudioFirstRunComposerDraft({
      subject: SUBJECT,
      workspaceId: WORKSPACE_ID,
      conversationId: DRAFT_CONVERSATION_ID,
      prompt,
    }),
    { ok: true },
  )

  const restored = readStoredComposerDraftState(
    SUBJECT,
    WORKSPACE_ID,
    DRAFT_CONVERSATION_ID,
    "",
  )
  assert.equal(restored?.body, prompt)
  assert.equal(restored?.attachments.length, 0)
  assert.equal(restored?.mode, "chat")
})

test("the seed lands on the key the composer reads for that draft conversation", (t) => {
  const store = installMemoryLocalStorage()
  t.after(() => store.restore())

  seedCodevalancheStudioFirstRunComposerDraft({
    subject: SUBJECT,
    workspaceId: WORKSPACE_ID,
    conversationId: DRAFT_CONVERSATION_ID,
    prompt: "hello",
  })

  const key = getComposerDraftStorageKey(SUBJECT, WORKSPACE_ID, DRAFT_CONVERSATION_ID)
  assert.ok(store.entries.has(key), "the seed must use the existing draft key layout")
  assert.equal(JSON.parse(store.entries.get(key) as string).body, "hello")
})

test("a whitespace-only prompt is refused rather than seeded", (t) => {
  const store = installMemoryLocalStorage()
  t.after(() => store.restore())

  assert.deepEqual(
    seedCodevalancheStudioFirstRunComposerDraft({
      subject: SUBJECT,
      workspaceId: WORKSPACE_ID,
      conversationId: DRAFT_CONVERSATION_ID,
      prompt: "   \n\t ",
    }),
    { ok: false, reason: "empty_prompt" },
  )
  assert.equal(store.entries.size, 0)
})

test("a storage failure is reported, never treated as a successful seed", (t) => {
  const store = installMemoryLocalStorage({ failWrites: true })
  t.after(() => store.restore())

  assert.deepEqual(
    seedCodevalancheStudioFirstRunComposerDraft({
      subject: SUBJECT,
      workspaceId: WORKSPACE_ID,
      conversationId: DRAFT_CONVERSATION_ID,
      prompt: "this must not be lost",
    }),
    { ok: false, reason: "not_persisted" },
  )
})

for (const content of ["words", "attachment", "reference", "empty"] as const) {
  test(`the setup guide only seeds an empty new task (current draft: ${content})`, (t) => {
    const store = installMemoryLocalStorage()
    t.after(() => store.restore())
    const session = new Map<string, string>()
    Object.assign(window, { sessionStorage: {
      getItem: (key: string) => session.get(key) ?? null,
      setItem: (key: string, value: string) => session.set(key, value),
      removeItem: (key: string) => session.delete(key),
    } })
    const workspaceId = `project-${content}`
    const scope = [SUBJECT, workspaceId, DRAFT_CONVERSATION_ID] as const
    const draft = buildStudioChatComposerDraft({
      body: content === "words" ? "  続きを書く\n" : "",
      attachments: content === "attachment" ? [{
        id: "file", localId: "local", batchId: "batch", fileName: "schiță nouă.txt",
        mimeType: "text/plain", sizeBytes: 12, kind: "document", status: "ready",
        previewUrl: null, previewText: null, error: null,
      }] : [],
      references: content === "reference" ? ["[Demo](codevalanche://conversation/cwc_1234)"] : [],
      attachmentBatchId: "batch", workspaceRevision: "", modelId: "", reasoningEffort: null, mode: "chat",
    })
    writeStoredComposerDraftState(...scope, draft)
    const before = readStoredComposerDraftState(...scope, "")
    assert.equal(before?.body, draft.body)
    assert.equal(before?.attachments.length, draft.attachments.length)
    assert.deepEqual(before?.references, draft.references)
    const prompt = "Explain this project."
    const result = seedCodevalancheStudioFirstRunComposerDraft({
      subject: SUBJECT, workspaceId, conversationId: DRAFT_CONVERSATION_ID, prompt, sendOnOpen: true,
      modelBinding: {
        modelId: "creator-local:dense", catalogGeneration: "current",
        modelChoice: CodevalancheModelChoiceSchema.parse({
          driverId: "creator-local", modelId: "dense", connectionId: "local-A", harnessId: "codex",
        }),
      },
    })
    const restored = readStoredComposerDraftState(...scope, "")
    if (content === "empty") {
      assert.equal(restored?.body, prompt)
      assert.equal(result.ok, true)
      assert.ok(session.has(CODEVALANCHE_STUDIO_COMPOSER_SUBMIT_AFTER_ADOPT_KEY))
    } else {
      assert.deepEqual(restored, before)
      assert.equal(result.ok, false)
      assert.equal(session.has(CODEVALANCHE_STUDIO_COMPOSER_SUBMIT_AFTER_ADOPT_KEY), false)
    }
  })
}

for (const content of ["attachment", "reference", "both with words", "empty"] as const) {
  test(`Quick Ask while another conversation is open, draft with ${content}`, t => {
    const store = installMemoryLocalStorage()
    t.after(() => store.restore())
    const session = new Map<string, string>()
    Object.assign(window, { sessionStorage: {
      getItem: (key: string) => session.get(key) ?? null,
      setItem: (key: string, value: string) => session.set(key, value),
      removeItem: (key: string) => session.delete(key),
    } })
    const workspaceId = "quick-" + content
    const scope = [SUBJECT, workspaceId, DRAFT_CONVERSATION_ID] as const
    const draft = buildStudioChatComposerDraft({
      body: content === "both with words" ? "My text  \n" : "",
      attachments: content === "attachment" || content === "both with words" ? [{
        id: "local-file", localId: "local", batchId: "batch", fileName: "note.txt",
        mimeType: "text/plain", sizeBytes: 12, kind: "document", status: "ready",
        previewUrl: null, previewText: null, error: null,
      }] : [],
      references: content === "reference" || content === "both with words" ? ["file://src/a.ts"] : [],
      attachmentBatchId: "batch", workspaceRevision: "", modelId: "", reasoningEffort: null, mode: "chat",
    })
    writeStoredComposerDraftState(...scope, draft)
    const saved = readStoredComposerDraftState(...scope, "")
    assert.ok(saved)
    assert.equal(saved.attachments.length, draft.attachments.length)
    assert.deepEqual(saved.references, draft.references)
    const request = { subject: SUBJECT, workspaceId, conversationId: DRAFT_CONVERSATION_ID,
      prompt: "New question", sendOnOpen: true, quickAsk: true }
    if (content === "attachment") {
      assert.equal(armCodevalancheStudioComposerSendOnOpen({ ...request, nowMs: Date.now(), storage: window.sessionStorage }), true)
    }
    assert.ok(seedCodevalancheStudioFirstRunComposerDraft(request).ok)
    const after = readStoredComposerDraftState(...scope, "")
    assert.ok(after)
    assert.deepEqual(after.attachments, saved.attachments)
    assert.deepEqual(after.references, saved.references)
    assert.equal(after.body, (saved.body ? saved.body + "\n\n" : "") + request.prompt)
    if (content !== "empty") assert.equal(after.attachmentBatchId, "batch")
    assert.equal(session.has(CODEVALANCHE_STUDIO_COMPOSER_SUBMIT_AFTER_ADOPT_KEY), content === "empty")
  })
}

test("no prompt text ever reaches the URL", () => {
  const shell = read(SHELL_PATH)
  assert.doesNotMatch(
    shell,
    /initialPrompt=\$\{/,
    "the prompt must not be appended to the /studio query string",
  )
  assert.match(
    shell,
    /function openDraftConversation\(workspaceId: string, workspaceName: string\)/,
    "openDraftConversation must no longer accept a prompt at all",
  )
})

test("the start screen forwards the raw prompt and the shell verifies the seed before navigating", () => {
  const startScreen = read(START_SCREEN_PATH)
  assert.match(startScreen, /await input\.onStartTask\(prompt\)/)
  assert.doesNotMatch(
    startScreen,
    /onStartTask\(trimmedPrompt\)/,
    "the trimmed copy may decide whether to send, never what is sent",
  )

  const shell = read(SHELL_PATH)
  // Lane B4 (R3-14): `handleNewProject` (a folder-less project named "New
  // project") is gone — every "New project" opens the folder picker — so the
  // standalone-task handler now ends where the folder picker's begins.
  const handler = shell.slice(
    shell.indexOf("async function handleStartStandaloneTask("),
    shell.indexOf("async function handleOpenFolderFromMenu("),
  )
  assert.ok(
    shell.indexOf("async function handleStartStandaloneTask(") < shell.indexOf("async function handleOpenFolderFromMenu("),
    "the slice must be the standalone-task handler, not the rest of the shell",
  )
  assert.ok(handler.length > 0, "the standalone-task handler must still exist")
  assert.match(handler, /seedCodevalancheStudioFirstRunComposerDraft\(/)
  assert.match(handler, /if \(!seeded\.ok\) \{/)
  assert.ok(
    handler.indexOf("seedCodevalancheStudioFirstRunComposerDraft(")
      < handler.indexOf("openDraftConversation("),
    "the seed must be written and verified BEFORE the navigation",
  )
})
