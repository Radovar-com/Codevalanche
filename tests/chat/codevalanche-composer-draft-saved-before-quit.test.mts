// DRUM-ZI-28n (step 1, "close and come back, everything is in place"): a confirmed desktop quit
// waited only for the renderer preferences. A draft typed in the last quarter second before Quit
// was still in its debounce window and left only on pagehide, as a keepalive nobody waits for,
// while the shell was already stopping the server. The quit now waits for the draft too.
import "../_helpers/codevalancheTestSandboxIsolate.mts"
import assert from "node:assert/strict"
import test from "node:test"
import { setImmediate } from "node:timers/promises"

;(globalThis as unknown as { window: unknown }).window = { dispatchEvent: () => true, addEventListener: () => {}, removeEventListener: () => {} }
const client = await import("../../app/studio/_components/containers/studioDurableUiStateClient.ts")

test("a confirmed quit waits until the draft typed just before it has reached the app", async (t) => {
  const requestStarted = Promise.withResolvers<"draft request">()
  const acknowledgeDraft = Promise.withResolvers<void>()
  const arrived: string[] = []
  t.mock.method(globalThis, "fetch", async (_input: RequestInfo | URL, init?: RequestInit) => {
    requestStarted.resolve("draft request")
    await acknowledgeDraft.promise
    arrived.push((JSON.parse(String(init?.body)) as { composerDraft: { body: string } }).composerDraft.body)
    return new Response("{}", { status: 200 })
  })

  client.saveStudioWorkspaceComposerDraft({
    workspaceId: "cws_q",
    conversationId: "cwc_q",
    draft: client.toStudioUiComposerDraft({ body: "Ultima frază", modelId: "m", updatedAt: new Date().toISOString() }),
  })
  const quit = client.flushStudioDurableWritesBeforeQuit().then(() => "quit complete")
  try {
    assert.equal(await Promise.race([requestStarted.promise, quit]), "draft request")
    assert.equal(await Promise.race([quit, setImmediate("pending")]), "pending", "quit must wait for the draft response")
  } finally {
    acknowledgeDraft.resolve()
    await quit
  }
  assert.deepEqual(arrived, ["Ultima frază"])
})

test("the quit gate waits for the drafts as well as the preferences", async () => {
  const { readFile } = await import("node:fs/promises")
  const gate = await readFile(new URL("../../app/studio/_components/CodevalancheStudioQuitGate.tsx", import.meta.url), "utf8")
  assert.match(gate, /beforeQuit: flushStudioDurableWritesBeforeQuit/u)
  // Plan fundație A1: and quits only on the store's confirmation, telling the person otherwise.
  assert.match(gate, /confirmDraftsBeforeQuit: async \(\) => await prepareVideoQuit\(\) && await confirmStudioComposerDraftsBeforeQuit\(\)/u)
  assert.match(gate, /CODEVALANCHE_COMPOSER_DRAFT_NOT_SAVED_EVENT, onDraftNotSaved/u)
})

// Plan fundație A1 (3 Dec 2026): the quit waits for the store to CONFIRM the latest revision of
// every edited draft. A 503, a lost answer, a late answer and a 200 that carries an older
// revision all keep the window and the text; restoring the service and closing again saves it.
type Answer = (body: { conversationId: string; composerDraft: { body: string; updatedAt: string } | null }) => Response | Promise<Response>
// Like the store: an empty draft is a clear, and leaves no entry.
function stored(body: { conversationId: string; composerDraft: { body: string; updatedAt: string } | null }) {
  return new Response(JSON.stringify({ ok: true, workspaceId: "cws_a1", composerDrafts: body.composerDraft?.body ? { [body.conversationId]: body.composerDraft } : {} }), { status: 200 })
}
function serve(t: import("node:test").TestContext, answer: { current: Answer }) {
  const sent: string[] = []
  t.mock.method(globalThis, "fetch", async (_input: RequestInfo | URL, init?: RequestInit) => {
    const body = JSON.parse(String(init?.body))
    sent.push(body.composerDraft?.body ?? "<cleared>")
    return answer.current(body)
  })
  return sent
}
function type(conversationId: string, body: string, at: string) {
  client.saveStudioWorkspaceComposerDraft({
    workspaceId: "cws_a1",
    conversationId,
    draft: client.toStudioUiComposerDraft({ body, modelId: "m", updatedAt: at }),
  })
}

for (const [name, failure] of [
  ["503", () => new Response(JSON.stringify({ ok: false, error: "unavailable" }), { status: 503 })],
  ["a lost connection", () => { throw new TypeError("network") }],
  ["a 200 for a revision the store ignored as stale", () => new Response(JSON.stringify({ ok: true, composerDrafts: { cwc_a1: { body: "older", updatedAt: "2026-12-03T10:00:00.000Z" } } }), { status: 200 })],
] as const) {
  test(`A1: after ${name} the quit is refused and a retry once the service is back saves the last sentence`, async (t) => {
    client.resetStudioComposerDraftWritesForTests()
    const answer: { current: Answer } = { current: failure as Answer }
    const sent = serve(t, answer)
    type("cwc_a1", "Ultima frază", "2026-12-03T10:00:01.000Z")
    assert.equal(await client.confirmStudioComposerDraftsBeforeQuit(), false)
    answer.current = stored
    assert.equal(await client.confirmStudioComposerDraftsBeforeQuit(), true)
    assert.deepEqual(sent, ["Ultima frază", "Ultima frază"])
    assert.equal(await client.confirmStudioComposerDraftsBeforeQuit(), true, "nothing left to confirm")
  })
}

test("A1: the answer for edit A, arriving late, does not confirm edit B of the same draft", async (t) => {
  client.resetStudioComposerDraftWritesForTests()
  const releaseA = Promise.withResolvers<void>()
  const answer: { current: Answer } = {
    current: async (body) => {
      if (body.composerDraft?.body === "A") await releaseA.promise
      return stored(body)
    },
  }
  serve(t, answer)
  type("cwc_ab", "A", "2026-12-03T10:00:01.000Z")
  const quitA = client.confirmStudioComposerDraftsBeforeQuit()
  await setImmediate()
  type("cwc_ab", "B", "2026-12-03T10:00:02.000Z")
  releaseA.resolve()
  // The first close saw only A; it is settled for A but B is still waiting for its own answer.
  await quitA
  assert.equal(await client.confirmStudioComposerDraftsBeforeQuit(), true, "B confirmed on its own answer")
})

test("A1: a draft emptied on purpose is confirmed as empty and is not brought back", async (t) => {
  client.resetStudioComposerDraftWritesForTests()
  const sent = serve(t, { current: stored })
  type("cwc_e", "text", "2026-12-03T10:00:01.000Z")
  client.saveStudioWorkspaceComposerDraft({ workspaceId: "cws_a1", conversationId: "cwc_e", draft: null })
  assert.equal(await client.confirmStudioComposerDraftsBeforeQuit(), true)
  assert.deepEqual(sent, [""], "a clear is sent as an empty revision with its own time")
  assert.equal(await client.fetchStudioWorkspaceComposerDraft({ workspaceId: "cws_a1", conversationId: "cwc_e" }), null)
})

// Maintainer, 4 Dec 2026: no screen and no held quit when the same draft changed in another window.
// Like Codex and Claude, the window that writes last keeps its words.
test("A1: a newer revision written by another window does not hold the quit, this window's words win", async (t) => {
  client.resetStudioComposerDraftWritesForTests()
  const told: string[] = []
  const realm = globalThis as unknown as { window: { dispatchEvent: (e: Event) => boolean } }
  const previous = realm.window.dispatchEvent
  realm.window.dispatchEvent = (event: Event) => { told.push((event as CustomEvent<{ reason: string }>).detail.reason); return true }
  t.after(() => { realm.window.dispatchEvent = previous })
  const other = { body: "from the other window", updatedAt: "2026-12-03T11:00:00.000Z" }
  const sent = serve(t, { current: (body) => Date.parse(body.composerDraft?.updatedAt ?? "") > Date.parse(other.updatedAt)
    ? stored(body)
    : new Response(JSON.stringify({ ok: true, composerDrafts: { cwc_w: other } }), { status: 200 }) })
  type("cwc_w", "this window", "2026-12-03T10:00:01.000Z")
  assert.equal(await client.confirmStudioComposerDraftsBeforeQuit(), true, "the first close closes")
  assert.deepEqual(sent, ["this window", "this window"], "sent once more, later than the other window's revision")
  assert.deepEqual(told, [], "nothing to tell, nothing to choose")
})

test("A2: a draft the project's storage refuses keeps the quit back and says why once", async (t) => {
  client.resetStudioComposerDraftWritesForTests()
  const reasons: string[] = []
  const realm = globalThis as unknown as { window: { dispatchEvent: (e: Event) => boolean } }
  const previous = realm.window.dispatchEvent
  realm.window.dispatchEvent = (event: Event) => { reasons.push((event as CustomEvent<{ reason: string }>).detail.reason); return true }
  t.after(() => { realm.window.dispatchEvent = previous })
  const answer: { current: Answer } = { current: () => new Response(JSON.stringify({ ok: false, error: "full", code: "studio_composer_drafts_full" }), { status: 409 }) }
  serve(t, answer)
  type("cwc_full", "words that do not fit", "2026-12-03T10:00:01.000Z")
  assert.equal(await client.confirmStudioComposerDraftsBeforeQuit(), false)
  assert.equal(await client.confirmStudioComposerDraftsBeforeQuit(), false)
  assert.deepEqual(reasons, ["full"], "the person is told once, not at every attempt")
  assert.equal(
    (await client.fetchStudioWorkspaceComposerDraft({ workspaceId: "cws_a1", conversationId: "cwc_full" }))?.body,
    "words that do not fit",
    "the words stay in the composer",
  )
  answer.current = stored
  assert.equal(await client.confirmStudioComposerDraftsBeforeQuit(), true)
})

// Astra's review of 330fa59f80 (3 Dec 2026).
test("Astra 12: a clear retried after a lost answer keeps the time it was made", async (t) => {
  client.resetStudioComposerDraftWritesForTests()
  const times: (string | null)[] = []
  let first = true
  t.mock.method(globalThis, "fetch", async (_input: RequestInfo | URL, init?: RequestInit) => {
    const body = JSON.parse(String(init?.body)) as { conversationId: string; composerDraft: { body: string; updatedAt: string } | null }
    times.push(body.composerDraft?.updatedAt ?? null)
    if (first) { first = false; throw new TypeError("answer lost") }
    return stored(body)
  })
  client.saveStudioWorkspaceComposerDraft({ workspaceId: "cws_a1", conversationId: "cwc_clear", draft: null })
  assert.equal(await client.confirmStudioComposerDraftsBeforeQuit(), false)
  assert.equal(await client.confirmStudioComposerDraftsBeforeQuit(), true)
  assert.equal(times.length, 2)
  assert.ok(times[0] !== null, "never null: the store would stamp a null clear with its own clock at every attempt")
  assert.equal(times[1], times[0], "the retry carries the same revision time")
})

test("Astra 12 (C2): a draft too long to save holds every quit until it is shortened, a second close is not a choice to lose it", async (t) => {
  client.resetStudioComposerDraftWritesForTests()
  const reasons: string[] = []
  const realm = globalThis as unknown as { window: { dispatchEvent: (e: Event) => boolean } }
  const previous = realm.window.dispatchEvent
  realm.window.dispatchEvent = (event: Event) => { reasons.push((event as CustomEvent<{ reason: string }>).detail.reason); return true }
  t.after(() => { realm.window.dispatchEvent = previous })
  const sent = serve(t, { current: stored })
  assert.ok(client.toStudioUiComposerDraft({ body: "x".repeat(120_000), modelId: "m" }), "120 000 characters fit")
  assert.equal(client.toStudioUiComposerDraft({ body: "x".repeat(120_001), modelId: "m" }), null, "120 001 do not")
  client.noteStudioComposerDraftTooLongToSave({ workspaceId: "cws_a1", conversationId: "cwc_long" })
  assert.equal(await client.confirmStudioComposerDraftsBeforeQuit(), false)
  assert.equal(await client.confirmStudioComposerDraftsBeforeQuit(), false, "the second close keeps the window and the words")
  assert.deepEqual(reasons, ["tooLong", "tooLong"])
  assert.deepEqual(sent, [], "nothing was sent that would clear a stored draft")
  // Shortened: saved, and the quit goes through.
  type("cwc_long", "shortened", "2026-12-03T10:00:05.000Z")
  assert.equal(await client.confirmStudioComposerDraftsBeforeQuit(), true)
  assert.deepEqual(sent, ["shortened"])
})

test("Astra 12: the composer notes a draft over the cap instead of skipping it silently", async () => {
  const { readFile } = await import("node:fs/promises")
  const hook = await readFile(new URL("../../app/studio/_components/containers/useStudioComposerDraft.ts", import.meta.url), "utf8")
  assert.match(hook, /if \(!durable && draft\.body\.trim\(\)\.length > 0\) \{[^}]*noteStudioComposerDraftTooLongToSave\(\{ workspaceId, conversationId \}\)/u)
  const gate = await readFile(new URL("../../app/studio/_components/CodevalancheStudioQuitGate.tsx", import.meta.url), "utf8")
  assert.match(gate, /reason === "tooLong" \? "studio\.composer\.draftTooLongOnQuit"/u)
})

// Audit 4 Dec 2026 (point 6): the store answered with the same text and time but another
// model (an older build rewrote the draft without the "Automatic" choice). That is not this
// edit: the quit is held until the store keeps the options the person chose.
test("audit 4 Dec: an answer with the same text and time but another model does not confirm the quit", async (t) => {
  client.resetStudioComposerDraftWritesForTests()
  const automatic = { modelChoice: { kind: "agent_default", connectionId: "conn_a", driverId: "claude-code", harnessId: "claude-code", configurationRevision: 3 } }
  const lost = (body: { conversationId: string; composerDraft: { body: string; updatedAt: string } | null }) =>
    new Response(JSON.stringify({ ok: true, composerDrafts: { [body.conversationId]: { ...body.composerDraft, modelChoice: undefined, modelId: "" } } }), { status: 200 })
  const answer: { current: Answer } = { current: lost }
  serve(t, answer)
  client.saveStudioWorkspaceComposerDraft({
    workspaceId: "cws_a1",
    conversationId: "cwc_auto",
    draft: { body: "Text", mode: "chat", reasoningEffort: null, references: [], workspaceRevision: "", updatedAt: "2026-12-04T10:00:01.000Z", ...automatic } as never,
  })
  assert.equal(await client.confirmStudioComposerDraftsBeforeQuit(), false, "another model is not a confirmation")
  answer.current = (body) => {
    const { configurationRevision: _dropped, ...kept } = automatic.modelChoice
    return new Response(JSON.stringify({ ok: true, composerDrafts: { [body.conversationId]: { ...body.composerDraft, modelChoice: { harnessId: kept.harnessId, ...kept } } } }), { status: 200 })
  }
  assert.equal(await client.confirmStudioComposerDraftsBeforeQuit(), true, "the same agent and connection confirm, even if the store drops the revision")
})

test("a 409 for another window's newer revision is written over once on that revision, and the quit goes through", async (t) => {
  client.resetStudioComposerDraftWritesForTests()
  const scope = { workspaceId: "w", conversationId: "same" }
  const version = (body: string, seconds: number) => client.toStudioUiComposerDraft({
    body, modelId: "model-A", updatedAt: new Date(Date.UTC(2026, 11, 3, 0, 0, seconds)).toISOString(),
  })!
  let current = version("initial", 0)
  let revision = "draft:0"
  const bases: (string | null)[] = []
  t.mock.method(globalThis, "fetch", async (_input: RequestInfo | URL, init?: RequestInit) => {
    if (init?.method?.toUpperCase() === "PATCH") {
      const { expectedDraftRevision, composerDraft } = JSON.parse(String(init.body))
      bases.push(expectedDraftRevision)
      if (expectedDraftRevision !== revision) return Response.json({ code: "studio_composer_draft_conflict", draftRevision: revision, currentDraft: current }, { status: 409 })
      current = composerDraft
      revision = "draft:kept"
    }
    return Response.json({ ok:true, draftRevision:revision, composerDrafts: { same: current } })
  })
  assert.equal((await client.fetchStudioWorkspaceComposerDraft(scope))?.body, "initial")
  current = version("A saved", 1)
  revision = "draft:1"
  client.saveStudioWorkspaceComposerDraft({ ...scope, draft: version("B edited later", 2) })
  assert.equal(await client.confirmStudioComposerDraftsBeforeQuit(), true)
  assert.equal(current.body, "B edited later")
  assert.ok(Date.parse(current.updatedAt) > Date.UTC(2026, 11, 3, 0, 0, 2), "later than both revisions")
  assert.deepEqual(bases, ["draft:0", "draft:1"], "one re-send, on the other window's revision")
})
