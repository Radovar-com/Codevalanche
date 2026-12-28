/**
 * The renderer half of durable Studio UI state, exercised as code rather than
 * as source text.
 *
 * The defect this pins: the composer draft and the app-wide "last model used
 * anywhere" lived ONLY in `localStorage`, and the Tauri shell binds a new
 * random loopback origin on every boot, so both were gone after every restart.
 * These tests mount the real `useStudioComposerDraft` hook over a stubbed
 * `fetch` and assert that a draft write reaches the durable route, that
 * submitting clears it, and that a body too large for the durable shape is
 * skipped instead of clearing a good stored draft.
 *
 * Run against the code BEFORE the durable client existed, the first three fail
 * with "expected 1 durable write, saw 0": the hook issued no request at all.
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

type DurableRequest = {
  url: string
  method: string
  body: unknown
  keepalive: boolean
  bodyBytes: number
}

const durableRequests: DurableRequest[] = []
const storedDrafts: Array<{ conversationId: string; body: string }> = []

function installBrowserGlobals() {
  const store = new Map<string, string>()
  const windowStub = {
    localStorage: {
      getItem: (key: string) => store.get(key) ?? null,
      setItem: (key: string, value: string) => void store.set(key, value),
      removeItem: (key: string) => void store.delete(key),
    },
  }
  ;(globalThis as Record<string, unknown>).window = windowStub
  ;(globalThis as Record<string, unknown>).fetch = async (url: string, init?: RequestInit) => {
    durableRequests.push({
      url: String(url),
      method: init?.method ?? "GET",
      body: typeof init?.body === "string" ? JSON.parse(init.body) : null,
      keepalive: init?.keepalive === true,
      bodyBytes: typeof init?.body === "string" ? Buffer.byteLength(init.body, "utf8") : 0,
    })
    return {
      ok: true,
      json: async () => ({ ok: true, composerDrafts: {} }),
    } as unknown as Response
  }
}

/** A minimal loader: transpiles repo `.ts` on demand, stubs the rest. */
const moduleCache = new Map<string, Record<string, unknown>>()

function loadRepoModule(absolutePath: string): Record<string, unknown> {
  const cached = moduleCache.get(absolutePath)
  if (cached) return cached
  const source = readFileSync(absolutePath, "utf8")
  const compiled = ts.transpileModule(source, {
    compilerOptions: {
      esModuleInterop: true,
      jsx: ts.JsxEmit.ReactJSX,
      module: ts.ModuleKind.CommonJS,
      target: ts.ScriptTarget.ES2022,
    },
    fileName: absolutePath,
  }).outputText
  const moduleRecord = { exports: {} as Record<string, unknown> }
  moduleCache.set(absolutePath, moduleRecord.exports)
  const localRequire = (specifier: string) => resolveSpecifier(specifier, absolutePath)
  // The harness runs repo source it just read, the same way the other mounted
  // component tests do.
  new Function("require", "module", "exports", compiled)(localRequire, moduleRecord, moduleRecord.exports)
  moduleCache.set(absolutePath, moduleRecord.exports)
  return moduleRecord.exports
}

function resolveSpecifier(specifier: string, fromFile: string): unknown {
  if (specifier === "react" || specifier === "react/jsx-runtime" || specifier === "zod") {
    return nodeRequire(specifier)
  }
  if (specifier.endsWith("studioComposerDraftStorage.ts") || specifier.endsWith("studioComposerDraftStorage")) {
    return {
      buildStudioChatComposerDraft: (draft: Record<string, unknown>) => ({
        id: "ccd_test",
        createdAt: "2026-09-05T10:00:00.000Z",
        updatedAt: "2026-09-05T10:00:00.000Z",
        attachments: [],
        ...draft,
      }),
      normalizeWorkspaceRevisionToken: (value: unknown) => (typeof value === "string" ? value : ""),
      patchStudioChatComposerDraft: (input: { draft: Record<string, unknown>; patch: Record<string, unknown> }) => ({
        ...input.draft,
        ...input.patch,
        updatedAt: "2026-09-05T10:00:01.000Z",
      }),
      readStoredComposerDraftState: () => null,
      readStoredComposerRunDraftState: () => null,
      writeStoredComposerDraftState: (
        _subject: unknown,
        _workspaceId: string,
        conversationId: string,
        draft: { body: string },
      ) => void storedDrafts.push({ conversationId, body: draft.body }),
      writeStoredComposerRunDraftState: (
        _subject: unknown,
        _workspaceId: string,
        conversationId: string,
        draft: { body: string },
      ) => void storedDrafts.push({ conversationId, body: draft.body }),
    }
  }
  if (specifier.endsWith("studioChatAttachmentModel.ts")) {
    return { buildStudioChatAttachmentBatchId: () => "batch-test" }
  }
  if (specifier.endsWith("workspaceRevision.ts")) {
    return { buildCodevalancheWorkspaceRevisionToken: () => "rev-test" }
  }
  if (specifier.startsWith("@/")) {
    return loadRepoModule(path.join(ROOT, specifier.slice(2)))
  }
  if (specifier.startsWith(".")) {
    return loadRepoModule(path.resolve(path.dirname(fromFile), specifier))
  }
  return nodeRequire(specifier)
}

type ComposerDraftHandle = {
  patchActiveComposerDraft: (patch: Record<string, unknown>) => void
  composerDraftRef: { current: unknown }
}

function mountComposerDraftHook(conversationId: string): ComposerDraftHandle {
  const hookModule = loadRepoModule(
    path.join(ROOT, "app/studio/_components/containers/useStudioComposerDraft.ts"),
  ) as {
    useStudioComposerDraft: (input: Record<string, unknown>) => ComposerDraftHandle
  }
  let handle: ComposerDraftHandle | null = null
  function Probe() {
    handle = hookModule.useStudioComposerDraft({
      storageSubject: { tenantId: "local-dev", userId: "user-a" },
      workspaceId: "cws_a",
      conversationId,
      selectedWorkspace: { id: "cws_a", rootDir: "C:/projects/a", updatedAt: "2026-09-05T10:00:00.000Z" },
      workspaceRevisionRef: { current: "rev-test" },
      getDraftInputs: () => ({
        body: "",
        attachments: [],
        attachmentBatchId: "batch-test",
        modelId: "codex:gpt-5.6-luna",
        reasoningEffort: "medium",
        mode: "chat",
      }),
    })
    return null
  }
  renderToStaticMarkup(createElement(Probe))
  assert.ok(handle, "the composer draft hook did not mount")
  return handle as unknown as ComposerDraftHandle
}

function durablePatches() {
  return durableRequests.filter(
    (request) => request.method === "PATCH" && request.url.includes("/studio-ui-state"),
  )
}

function loadDurableClient() {
  return loadRepoModule(
    path.join(ROOT, "app/studio/_components/containers/studioDurableUiStateClient.ts"),
  ) as DurableClient
}

type DurableClient = {
  decideStudioSidebarOrganizerHydration: (input: {
    cachedEntry: string | null
    serialized: string | null
    durableWritesAllowed: boolean
  }) => { seed: string | null; mirrorAllowed: boolean; publishAllowed: boolean }
  flushPendingStudioDurableWrites: () => void
  hydrateStudioAppSidebarOrganizerState: () => Promise<{
    serialized: string | null
    durableWritesAllowed: boolean
  }>
  resetStudioDurableUiStateBootReadForTests: () => void
  saveStudioAppSidebarOrganizerState: (serialized: string | null) => void
}

function resetHarness() {
  durableRequests.length = 0
  storedDrafts.length = 0
  // The module is loaded once for the whole file, so the boot-level read it
  // remembers has to be forgotten between tests the way a restart forgets it.
  // Optional on purpose: the red-first run restores the product files from
  // HEAD, where this seam does not exist yet, and every test in this file
  // would otherwise fail for the same uninteresting reason.
  loadDurableClient().resetStudioDurableUiStateBootReadForTests?.()
}

installBrowserGlobals()

test("a composer keystroke reaches the durable per-conversation store", async () => {
  resetHarness()
  const handle = mountComposerDraftHook("cwc_1")
  const client = loadRepoModule(
    path.join(ROOT, "app/studio/_components/containers/studioDurableUiStateClient.ts"),
  ) as { flushPendingStudioDurableWrites: () => void }

  handle.patchActiveComposerDraft({ body: "half a sentence the user had not sent yet" })
  assert.deepEqual(storedDrafts.at(-1), {
    conversationId: "cwc_1",
    body: "half a sentence the user had not sent yet",
  })
  // Debounced: nothing has left the renderer yet.
  assert.equal(durablePatches().length, 0)

  client.flushPendingStudioDurableWrites()
  await Promise.resolve()
  const patches = durablePatches()
  assert.equal(patches.length, 1, `expected 1 durable write, saw ${patches.length}`)
  assert.equal(patches[0]!.url, "/api/codevalanche/workspaces/cws_a/studio-ui-state")
  assert.deepEqual((patches[0]!.body as { conversationId: string }).conversationId, "cwc_1")
  assert.equal(
    (patches[0]!.body as { composerDraft: { body: string } }).composerDraft.body,
    "half a sentence the user had not sent yet",
  )
})

test("the debounce collapses a burst of keystrokes into one durable write", (t) => {
  t.mock.timers.enable({ apis: ["setTimeout"] })
  resetHarness()
  const handle = mountComposerDraftHook("cwc_burst")
  for (const body of ["a", "ab", "abc", "abcd"]) {
    handle.patchActiveComposerDraft({ body })
  }
  t.mock.timers.tick(1_500)
  const patches = durablePatches()
  assert.equal(patches.length, 1, `expected 1 durable write, saw ${patches.length}`)
  assert.equal((patches[0]!.body as { composerDraft: { body: string } }).composerDraft.body, "abcd")
})

test("emptying the composer clears the durable draft instead of storing an empty one", async () => {
  resetHarness()
  const handle = mountComposerDraftHook("cwc_2")
  const client = loadRepoModule(
    path.join(ROOT, "app/studio/_components/containers/studioDurableUiStateClient.ts"),
  ) as { flushPendingStudioDurableWrites: () => void }

  handle.patchActiveComposerDraft({ body: "about to be submitted" })
  handle.patchActiveComposerDraft({ body: "" })
  client.flushPendingStudioDurableWrites()
  await Promise.resolve()
  const patches = durablePatches()
  assert.equal(patches.length, 1, `expected 1 durable write, saw ${patches.length}`)
  const sent = patches[0]!.body as { composerDraft: { body: string } | null }
  assert.equal(sent.composerDraft?.body, "")
})

const chip = (id: string | null, status = "ready") => ({ localId: `local-${id}`, id, batchId: "batch-1", fileName: "photo.png", mimeType: "image/png",
  sizeBytes: 12, kind: "image", previewUrl: "blob:here", previewText: null, status, error: null })

test("the uploaded files of a draft are saved with it, without words too, and leave with the last one", async () => {
  resetHarness()
  const handle = mountComposerDraftHook("cwc_files")
  const flush = async () => {
    loadDurableClient().flushPendingStudioDurableWrites()
    await Promise.resolve()
    return (durablePatches().at(-1)!.body as { composerDraft: Record<string, unknown> }).composerDraft
  }
  handle.patchActiveComposerDraft({ attachmentBatchId: "batch-1", removedAttachments: { batchId: "batch-1", ids: ["att_0"] },
    attachments: [chip("att_1"), chip(null, "uploading"), chip("att_2", "error")] })
  const saved = await flush()
  assert.deepEqual(saved.attachments, [{ localId: "local-att_1", id: "att_1", batchId: "batch-1", fileName: "photo.png", mimeType: "image/png", sizeBytes: 12, kind: "image" }])
  assert.deepEqual(saved.removedAttachments, { batchId: "batch-1", ids: ["att_0"] })

  handle.patchActiveComposerDraft({ modelId: "codex:other" })
  assert.equal(((await flush()).attachments as unknown[]).length, 1, "another model keeps the file")

  handle.patchActiveComposerDraft({ attachments: [] })
  assert.equal("attachments" in await flush(), false)
  assert.ok((handle.composerDraftRef.current as { clearedAt?: string }).clearedAt, "an older saved copy must not bring the file back")
})

test("a body too large for the durable shape is skipped, never sent as a clear", async () => {
  resetHarness()
  const handle = mountComposerDraftHook("cwc_3")
  const client = loadRepoModule(
    path.join(ROOT, "app/studio/_components/containers/studioDurableUiStateClient.ts"),
  ) as { flushPendingStudioDurableWrites: () => void }

  handle.patchActiveComposerDraft({ body: "x".repeat(200_000) })
  client.flushPendingStudioDurableWrites()
  await Promise.resolve()
  assert.equal(
    durablePatches().length,
    0,
    "an over-cap draft must not be sent, and must not be sent as a null that clears the stored one",
  )
  // The synchronous cache still holds it for this boot.
  assert.equal(storedDrafts.at(-1)?.body.length, 200_000)
})

test("the durable client reads the app-wide last model back after a fresh origin", async () => {
  resetHarness()
  const client = loadRepoModule(
    path.join(ROOT, "app/studio/_components/containers/studioDurableUiStateClient.ts"),
  ) as {
    fetchStudioAppUiState: () => Promise<{ lastModelPreference: unknown } | null>
    saveStudioAppLastModelPreference: (preference: unknown) => void
  }

  const previousFetch = (globalThis as Record<string, unknown>).fetch
  ;(globalThis as Record<string, unknown>).fetch = async (url: string) => {
    durableRequests.push({ url: String(url), method: "GET", body: null, keepalive: false, bodyBytes: 0 })
    return {
      ok: true,
      json: async () => ({
        ok: true,
        studioUiState: {
          schemaVersion: 1,
          tenantId: "local-dev",
          userId: "user-a",
          lastModelPreference: { modelId: "codex:gpt-5.6-luna", reasoningEffort: "medium" },
          collapsedProjectIds: [],
          sidebarCollapsed: null,
          updatedAt: "2026-09-05T10:00:00.000Z",
        },
      }),
    } as unknown as Response
  }
  try {
    const document = await client.fetchStudioAppUiState()
    assert.deepEqual(document?.lastModelPreference, {
      modelId: "codex:gpt-5.6-luna",
      reasoningEffort: "medium",
    })
    assert.equal(durableRequests.at(-1)?.url, "/api/codevalanche/studio-ui-state")
  } finally {
    ;(globalThis as Record<string, unknown>).fetch = previousFetch
  }
})

/**
 * MF2 (repair pass): `keepalive` buys "the request outlives the page" at the
 * price of a HARD 64 KiB body cap in the Fetch standard — above it the request
 * is rejected before a byte leaves the renderer, and every write in this
 * client swallows rejections by design. The store's own caps are far larger
 * (120 000 draft chars, 200 000 organizer chars), so a document in between
 * passed every check and was then silently never persisted.
 *
 * Against the code before this repair all three of these fail: every write
 * carried `keepalive: true`.
 */
test("an ordinary debounced draft write does not ask for keepalive", (t) => {
  t.mock.timers.enable({ apis: ["setTimeout"] })
  resetHarness()
  const handle = mountComposerDraftHook("cwc_keepalive_normal")
  handle.patchActiveComposerDraft({ body: "typed, not torn down" })
  t.mock.timers.tick(1_500)
  const patches = durablePatches()
  assert.equal(patches.length, 1, `expected 1 durable write, saw ${patches.length}`)
  assert.equal(
    patches[0]!.keepalive,
    false,
    "an ordinary write has a live page behind it and must not inherit the 64 KiB keepalive cap",
  )
})

function expectedTeardownPatch(conversationId: string, body: string) {
  return {
    conversationId,
    composerDraft: {
      body,
      modelId: "codex:gpt-5.6-luna",
      reasoningEffort: "medium",
      mode: "chat",
      references: [],
      workspaceRevision: "rev-test",
      updatedAt: "2026-09-05T10:00:01.000Z",
    },
    // A first write must check for a concurrent draft even without a known revision.
    expectedDraftRevision: null,
  }
}

test("the teardown flush asks for keepalive only while the body fits under the cap", async () => {
  resetHarness()
  const client = loadRepoModule(
    path.join(ROOT, "app/studio/_components/containers/studioDurableUiStateClient.ts"),
  ) as { flushPendingStudioDurableWrites: () => void }

  const small = mountComposerDraftHook("cwc_keepalive_small")
  small.patchActiveComposerDraft({ body: "a short unsent sentence" })
  client.flushPendingStudioDurableWrites()
  await Promise.resolve()
  assert.equal(durablePatches().length, 1)
  assert.equal(
    durablePatches()[0]!.keepalive,
    true,
    "a small teardown write must outlive the page",
  )

  resetHarness()
  const large = mountComposerDraftHook("cwc_keepalive_large")
  // Inside the store's 120 000-char draft cap, far outside the 64 KiB
  // keepalive cap.
  const body = "x".repeat(100_000)
  large.patchActiveComposerDraft({ body })
  client.flushPendingStudioDurableWrites()
  await Promise.resolve()
  const largePatches = durablePatches()
  assert.equal(largePatches.length, 1, `expected 1 durable write, saw ${largePatches.length}`)
  assert.deepEqual(largePatches[0]!.body, expectedTeardownPatch("cwc_keepalive_large", body))
  assert.equal(
    largePatches[0]!.bodyBytes,
    100_226 + Buffer.byteLength(',"expectedDraftRevision":null', "utf8"),
    "only the revision precondition may extend the original draft payload",
  )
  assert.ok(
    largePatches[0]!.bodyBytes > 64 * 1024,
    "the probe body must actually exceed the 65 536-byte keepalive cap",
  )
  assert.equal(
    largePatches[0]!.keepalive,
    false,
    "a body over 64 KiB with keepalive is a network error, i.e. a draft that is never saved",
  )
})

test("teardown applies the 60 000-byte keepalive budget to the entire UTF-8 PATCH", async () => {
  for (const [bytes, keepalive] of [[60_000, true], [60_001, false]] as const) {
    resetHarness()
    const conversationId = `cwc_keepalive_${bytes}`
    const handle = mountComposerDraftHook(conversationId)
    const prefix = "ș".repeat(10_000)
    const envelope = JSON.stringify(expectedTeardownPatch(conversationId, prefix))
    const body = prefix + "x".repeat(bytes - Buffer.byteLength(envelope, "utf8"))
    handle.patchActiveComposerDraft({ body })
    assert.equal(durablePatches().length, 0)
    loadDurableClient().flushPendingStudioDurableWrites()
    await Promise.resolve()
    const patches = durablePatches()
    assert.equal(patches.length, 1)
    assert.equal(patches[0]!.url, "/api/codevalanche/workspaces/cws_a/studio-ui-state")
    assert.deepEqual(patches[0]!.body, expectedTeardownPatch(conversationId, body))
    assert.equal(patches[0]!.bodyBytes, bytes)
    assert.equal(patches[0]!.keepalive, keepalive, `teardown PATCH of ${bytes} UTF-8 bytes`)
  }
})

test("an organizer document larger than the keepalive cap is still sent", async () => {
  resetHarness()
  const client = loadRepoModule(
    path.join(ROOT, "app/studio/_components/containers/studioDurableUiStateClient.ts"),
  ) as { saveStudioAppSidebarOrganizerState: (serialized: string | null) => void }

  // 100 000 chars: inside STUDIO_UI_STATE_MAX_SIDEBAR_STATE_CHARS (200 000),
  // outside the 64 KiB keepalive cap. This is a plausible real document — the
  // organizer holds every group and every conversation assignment.
  client.saveStudioAppSidebarOrganizerState(JSON.stringify({ groups: "y".repeat(100_000) }))
  await Promise.resolve()
  const patches = durablePatches()
  assert.equal(patches.length, 1, `expected 1 durable write, saw ${patches.length}`)
  assert.equal(patches[0]!.url, "/api/codevalanche/studio-ui-state")
  // Audit 6, point 4: the save also carries its number; the document itself is the same 100 045 bytes.
  const { writeOrder, ...saved } = patches[0]!.body as { writeOrder: unknown; sidebarOrganizerState: string }
  assert.equal(JSON.stringify(saved).length, 100_045, "over the 65 536-byte keepalive cap")
  assert.equal(patches[0]!.bodyBytes, JSON.stringify({ ...saved, writeOrder }).length)
  assert.equal(patches[0]!.keepalive, false)
})

/**
 * MF1 (repair pass): the sidebar organizer is the one surface that reads the
 * durable document and then writes the WHOLE of it back. It used to open that
 * write after ANY completed read, including a failed one — and the app GET
 * answers 500 whenever the store's read throws, which on Windows includes the
 * sharing window the atomic publisher's rename opens on the very file the
 * organizer writes. One transient failure then published the default shape
 * over the user's groups.
 */
test("a failed read never opens the organizer's durable write", async () => {
  resetHarness()
  const client = loadRepoModule(
    path.join(ROOT, "app/studio/_components/containers/studioDurableUiStateClient.ts"),
  ) as {
    hydrateStudioAppSidebarOrganizerState: () => Promise<{
      serialized: string | null
      durableWritesAllowed: boolean
    }>
  }

  const previousFetch = (globalThis as Record<string, unknown>).fetch
  try {
    ;(globalThis as Record<string, unknown>).fetch = async () => ({
      ok: false,
      status: 500,
      json: async () => ({ ok: false, error: "EBUSY" }),
    } as unknown as Response)
    assert.deepEqual(await client.hydrateStudioAppSidebarOrganizerState(), {
      serialized: null,
      durableWritesAllowed: false,
    }, "a 500 from the route must leave the durable copy alone")

    ;(globalThis as Record<string, unknown>).fetch = async () => {
      throw new Error("the sidecar is not listening yet")
    }
    assert.deepEqual(await client.hydrateStudioAppSidebarOrganizerState(), {
      serialized: null,
      durableWritesAllowed: false,
    }, "an unreachable route must leave the durable copy alone")

    ;(globalThis as Record<string, unknown>).fetch = async () => ({
      ok: true,
      json: async () => ({ ok: false, error: "denied" }),
    } as unknown as Response)
    assert.equal((await client.hydrateStudioAppSidebarOrganizerState()).durableWritesAllowed, false)
  } finally {
    ;(globalThis as Record<string, unknown>).fetch = previousFetch
  }
})

test("a successful read opens the write even when the store holds nothing yet", async () => {
  resetHarness()
  const client = loadRepoModule(
    path.join(ROOT, "app/studio/_components/containers/studioDurableUiStateClient.ts"),
  ) as {
    hydrateStudioAppSidebarOrganizerState: () => Promise<{
      serialized: string | null
      durableWritesAllowed: boolean
    }>
  }
  const document = {
    schemaVersion: 1,
    tenantId: "local-dev",
    userId: "user-a",
    lastModelPreference: null,
    collapsedProjectIds: [],
    sidebarCollapsed: null,
    updatedAt: "2026-09-05T10:00:00.000Z",
  }

  const previousFetch = (globalThis as Record<string, unknown>).fetch
  try {
    // First run: the document exists but has no organizer state. Nothing to
    // seed, and publishing is correct — this really is the first write.
    ;(globalThis as Record<string, unknown>).fetch = async () => ({
      ok: true,
      json: async () => ({ ok: true, studioUiState: document }),
    } as unknown as Response)
    assert.deepEqual(await client.hydrateStudioAppSidebarOrganizerState(), {
      serialized: null,
      durableWritesAllowed: true,
    })

    // After a restart: the groups come back verbatim, as the opaque string the
    // organizer's own parser understands. A restart is the one thing that
    // forgets the boot's remembered read.
    client.resetStudioDurableUiStateBootReadForTests()
    const recorded = JSON.stringify({ groups: [{ id: "g1", name: "Release" }] })
    ;(globalThis as Record<string, unknown>).fetch = async () => ({
      ok: true,
      json: async () => ({
        ok: true,
        studioUiState: { ...document, sidebarOrganizerState: recorded },
      }),
    } as unknown as Response)
    assert.deepEqual(await client.hydrateStudioAppSidebarOrganizerState(), {
      serialized: recorded,
      durableWritesAllowed: true,
    })
  } finally {
    ;(globalThis as Record<string, unknown>).fetch = previousFetch
  }
})

/**
 * MF1 (repair pass 2): "a read succeeded" has to be a fact about the RENDERER,
 * not about one mount.
 *
 * The sidebar is mounted several times per boot — the shell drops it 220 ms
 * after it is collapsed and mounts it again on expand, and the start rail
 * mounts a second instance — and the first repair let a mount that found a
 * `localStorage` entry skip the read and declare the durable write open. The
 * chain the verifier measured: a boot whose read fails mirrors the DEFAULT
 * organizer shape into the cache, the next mount finds that entry, and the
 * default is published over the user's groups. One collapse and one expand is
 * the whole gesture.
 *
 * Against the code before this repair the read count below is 2 where it must
 * be 1: every call issued its own GET, and nothing in the module remembered
 * anything.
 */
test("a successful read is remembered for the boot and a failed one is not", async () => {
  resetHarness()
  const client = loadDurableClient()
  const document = {
    schemaVersion: 1,
    tenantId: "local-dev",
    userId: "user-a",
    lastModelPreference: null,
    collapsedProjectIds: [],
    sidebarCollapsed: null,
    updatedAt: "2026-09-05T10:00:00.000Z",
  }

  const previousFetch = (globalThis as Record<string, unknown>).fetch
  let reads = 0
  try {
    ;(globalThis as Record<string, unknown>).fetch = async () => {
      reads += 1
      return { ok: false, status: 500, json: async () => ({ ok: false, error: "EBUSY" }) } as unknown as Response
    }
    assert.equal((await client.hydrateStudioAppSidebarOrganizerState()).durableWritesAllowed, false)
    assert.equal((await client.hydrateStudioAppSidebarOrganizerState()).durableWritesAllowed, false)
    assert.equal(
      reads,
      2,
      "a failed read is not this boot's verdict: the next mount must ask again",
    )

    const recorded = JSON.stringify({ groups: [{ id: "g1", name: "Release" }] })
    ;(globalThis as Record<string, unknown>).fetch = async () => {
      reads += 1
      return {
        ok: true,
        json: async () => ({ ok: true, studioUiState: { ...document, sidebarOrganizerState: recorded } }),
      } as unknown as Response
    }
    assert.deepEqual(await client.hydrateStudioAppSidebarOrganizerState(), {
      serialized: recorded,
      durableWritesAllowed: true,
    })
    assert.equal(reads, 3)

    // The remount: same answer, no second read racing this boot's own edits.
    assert.deepEqual(await client.hydrateStudioAppSidebarOrganizerState(), {
      serialized: recorded,
      durableWritesAllowed: true,
    })
    assert.equal(reads, 3, "every later mount in the boot shares the one answer")
  } finally {
    ;(globalThis as Record<string, unknown>).fetch = previousFetch
  }
})

/**
 * The mount decision itself, as data. Every cell of this table was a line of
 * component code before this repair, and the two that cost the user their
 * groups (rows 2 and 3) were both wrong.
 */
test("a cache entry alone never opens the publish, and a fabricated default is never mirrored", () => {
  resetHarness()
  const decide = loadDurableClient().decideStudioSidebarOrganizerHydration
  const recorded = JSON.stringify({ groups: [{ id: "g1", name: "Release" }] })
  const cached = JSON.stringify({ groups: [] })

  // 1. The first mount after a restart: the origin is new so the cache is
  //    empty, the read succeeded, and disk holds the user's groups.
  assert.deepEqual(
    decide({ cachedEntry: null, serialized: recorded, durableWritesAllowed: true }),
    { seed: recorded, mirrorAllowed: true, publishAllowed: true },
  )

  // 2. The boot this lane exists for: the read FAILED and the cache is empty,
  //    so the state in memory is a freshly-initialised default that no one
  //    confirmed. It goes nowhere — not to disk, and not to the cache where
  //    the next mount would find it and mistake it for the user's own.
  assert.deepEqual(
    decide({ cachedEntry: null, serialized: null, durableWritesAllowed: false }),
    { seed: null, mirrorAllowed: false, publishAllowed: false },
  )

  // 3. The remount inside that boot. A cache entry says what this boot is
  //    working from; it never says the durable copy may be overwritten.
  assert.deepEqual(
    decide({ cachedEntry: cached, serialized: null, durableWritesAllowed: false }),
    { seed: null, mirrorAllowed: true, publishAllowed: false },
  )

  // 4. A healthy remount: the cache is this boot's own state and is newer than
  //    anything the read can hand back, so it is not re-seeded, and it is the
  //    truth to publish.
  assert.deepEqual(
    decide({ cachedEntry: cached, serialized: recorded, durableWritesAllowed: true }),
    { seed: null, mirrorAllowed: true, publishAllowed: true },
  )

  // 5. A genuine first run: the read succeeded and the store really holds
  //    nothing. Publishing IS the first write.
  assert.deepEqual(
    decide({ cachedEntry: null, serialized: null, durableWritesAllowed: true }),
    { seed: null, mirrorAllowed: true, publishAllowed: true },
  )
})

test("durable receipt: an unreadable organizer response cannot authorize overwriting the saved groups", async () => {
  resetHarness()
  const client = loadRepoModule(path.join(ROOT, "app/studio/_components/containers/studioDurableUiStateClient.ts")) as {
    resetStudioDurableUiStateBootReadForTests(): void
    hydrateStudioAppSidebarOrganizerState(): Promise<{ serialized: string | null; durableWritesAllowed: boolean }>
  }
  const doc = { schemaVersion: 1, tenantId: "test", userId: "reader", updatedAt: "2026-01-01T00:00:00Z", sidebarOrganizerState: "{}" }
  const before = globalThis.fetch
  try {
    for (const body of [
      { ok: true }, { ok: true, studioUiState: null }, { ok: "true", studioUiState: doc },
      { ok: true, studioUiState: { ...doc, schemaVersion: 2 } }, { ok: true, studioUiState: { ...doc, sidebarOrganizerState: [] } },
      { ok: true, error: "unavailable", studioUiState: doc }, { ok: true, code: "failed", studioUiState: doc },
    ]) {
      client.resetStudioDurableUiStateBootReadForTests()
      globalThis.fetch = async () => Response.json(body)
      assert.deepEqual(await client.hydrateStudioAppSidebarOrganizerState(), { serialized: null, durableWritesAllowed: false })
      globalThis.fetch = async () => Response.json({ ok: true, studioUiState: doc })
      assert.deepEqual(await client.hydrateStudioAppSidebarOrganizerState(), { serialized: "{}", durableWritesAllowed: true })
    }
  } finally { globalThis.fetch = before }
})

test("durable receipt: a draft belongs to the requested project even with a matching conversation key", async () => {
  resetHarness()
  const client = loadRepoModule(path.join(ROOT, "app/studio/_components/containers/studioDurableUiStateClient.ts")) as {
    fetchStudioWorkspaceComposerDraft(input: { workspaceId: string; conversationId: string }, saved: () => void): Promise<{body: string} | null>
    connectStudioWorkspaceStoredDraftsReader(reader: { needs(): boolean; read(): void }): void
  }
  let reads = 0, saved = 0
  client.connectStudioWorkspaceStoredDraftsReader({ needs: () => true, read: () => { reads++ } })
  const before = globalThis.fetch
  const draft = { body: "still editing", updatedAt: "2026-01-01T00:00:00Z" }
  const good = { ok: true, workspaceId: "project", composerDrafts: { chat: draft, other: 42 } }
  const read = () => client.fetchStudioWorkspaceComposerDraft({ workspaceId: "project", conversationId: "chat" }, () => { saved++ })
  try {
    for (const change of [{ workspaceId: "other" }, { ok: 1 }, { error: "failed" }, { code: "failed" }, { composerDrafts: [] }, { composerDrafts: null }]) {
      globalThis.fetch = async () => Response.json({ ...good, ...change })
      assert.equal(await read(), null)
      assert.deepEqual([reads, saved], [0, 0])
    }
    for (const workspaceId of [undefined, "project"]) {
      globalThis.fetch = async () => Response.json({ ...good, workspaceId })
      assert.equal((await read())?.body, draft.body)
    }
    assert.deepEqual([reads, saved], [2, 2])
  } finally { globalThis.fetch = before }
})

test("durable receipt: a contradictory sidebar acknowledgement cannot claim the groups were saved", async () => {
  resetHarness()
  const client = loadRepoModule(path.join(ROOT, "app/studio/_components/containers/studioDurableUiStateClient.ts")) as {
    saveStudioAppSidebarOrganizerStateConfirmed(serialized: string): Promise<boolean>
  }
  const before = globalThis.fetch
  const studioUiState = { sidebarOrganizerState: "{}" }
  try {
    for (const error of [{ code: "failed" }, { error: "failed" }]) {
      globalThis.fetch = async () => Response.json({ ok: true, studioUiState, ...error })
      assert.equal(await client.saveStudioAppSidebarOrganizerStateConfirmed("{}"), false)
    }
    globalThis.fetch = async () => Response.json({ ok: true, studioUiState })
    assert.equal(await client.saveStudioAppSidebarOrganizerStateConfirmed("{}"), true)
  } finally { globalThis.fetch = before }
})
