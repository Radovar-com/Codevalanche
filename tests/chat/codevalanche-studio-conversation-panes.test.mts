/**
 * Owner, 14 Oct 2026 afternoon: "what I activate from the right-hand bar
 * inside a conversation must be kept ONLY on that conversation".
 *
 * Each conversation has its own panes (which are open, their splits and
 * ratios, each pane's tab) and its own side chats: another conversation shows
 * its own or none, coming back restores them, a new conversation and a New
 * task start with none, a New task that becomes a conversation keeps its own,
 * and a reload (an app restart) brings each conversation's back. Bounded on
 * this computer and in the server-side UI state document. The mounted
 * behaviour is in codevalanche-studio-conversation-side-panel-mounted.test.mts.
 */
import assert from "node:assert/strict"
import { mkdtemp, rm } from "node:fs/promises"
import os from "node:os"
import path from "node:path"
import test from "node:test"

import {
  createCodevalancheStudioConversationPaneStore,
  isCodevalancheStudioConversationDraftHandoff,
} from "../../app/studio/_components/codevalancheStudioConversationPanes.ts"
import {
  closeAllCodevalanchePanes,
  createEmptyCodevalanchePaneLayout,
  listCodevalanchePaneKinds,
  openCodevalanchePane,
  serializeCodevalanchePaneLayout,
  setCodevalanchePaneActiveTab,
  type CodevalanchePaneLayout,
} from "../../app/studio/_components/codevalancheStudioPaneLayout.ts"
import {
  buildCodevalancheStudioPaneLayoutStorageKey as key,
  CODEVALANCHE_STUDIO_PANE_LAYOUT_CONVERSATIONS_MAX as MAX,
  CODEVALANCHE_STUDIO_PANE_LAYOUT_INDEX_STORAGE_KEY as INDEX,
  readCodevalancheStudioPaneLayout,
} from "../../app/studio/_components/codevalancheStudioPaneLayoutStorage.ts"
import type { CodevalancheStudioPaneKind } from "../../app/studio/_components/codevalancheStudioPaneRegistry.ts"
import {
  addCodevalancheStudioSideChatTab,
  buildCodevalancheStudioSideChatStorageKey,
  buildCodevalancheStudioSideChatTabsStorageKey,
  CODEVALANCHE_STUDIO_SIDE_CHAT_CONVERSATIONS_MAX,
  CODEVALANCHE_STUDIO_SIDE_CHAT_TABS_EMPTY as NO_SIDE_CHATS,
  closeCodevalancheStudioSideChatTab,
  handOffCodevalancheStudioSideChatTabs,
  listCodevalancheStudioSideChatConversationIds,
  peekCodevalancheStudioSideChatSpare,
  readCodevalancheStudioSideChatTabs,
  releaseCodevalancheStudioSideChatConversationTabs,
  selectCodevalancheStudioSideChatConversationTabs as sideChatsOf,
  writeCodevalancheStudioSideChatTabs,
} from "../../app/studio/_components/codevalancheStudioSideChatTabs.ts"
import {
  isStudioDurableRendererPreferenceKey,
  isStudioPaneLayoutConversationPreferenceKey,
  normalizeStudioAppUiStateDocument,
  STUDIO_UI_STATE_MAX_PANE_LAYOUT_ENTRIES,
  STUDIO_UI_STATE_MAX_RENDERER_PREFERENCE_CHARS,
} from "../../lib/codevalanche/studio/studioUiStateDocument.ts"
import { writeStudioAppUiState, type StudioAppUiStatePatch } from "../../lib/codevalanche/studio/studioUiStateStore.ts"
import { DRAFT_WORKSPACE_CONVERSATION_ID as DRAFT } from "../../lib/codevalanche/workspace/workspaceConversationTypes.ts"
import { withEnv } from "../_helpers/sessionTestHelpers.mts"

type Layout = CodevalanchePaneLayout<CodevalancheStudioPaneKind>
const REGION = { width: 1000, height: 800 }
const a = { workspaceId: "w1", conversationId: "c1" }
const b = { workspaceId: "w1", conversationId: "c2" }
const draft = { workspaceId: "w1", conversationId: DRAFT }
const conversation = (conversationId: string, workspaceId = "w1") => ({ workspaceId, conversationId })

const opening = (...kinds: CodevalancheStudioPaneKind[]) => (layout: Layout) =>
  kinds.reduce((current, kind) => openCodevalanchePane(current, kind, REGION), layout)
const kinds = (layout: Layout) => listCodevalanchePaneKinds(layout.root).sort()

/** `localStorage` as a browser has it, `length` and `key` included. */
function fakeStorage() {
  const values = new Map<string, string>()
  return {
    values,
    get length() { return values.size },
    key: (index: number) => [...values.keys()][index] ?? null,
    getItem: (name: string) => values.get(name) ?? null,
    setItem: (name: string, value: string) => { values.set(name, String(value)) },
    removeItem: (name: string) => { values.delete(name) },
  }
}

const entries = (storage: ReturnType<typeof fakeStorage>) => [...storage.values.keys()].filter(isStudioPaneLayoutConversationPreferenceKey)

test("each conversation has its own panes: B never shows A's, coming back finds A's, and a new conversation or New task has none", () => {
  const storage = fakeStorage()
  const store = createCodevalancheStudioConversationPaneStore({ storage: () => storage, announce: () => {} })
  let changes = 0
  store.subscribe(() => { changes += 1 })
  assert.equal(store.read(a), createEmptyCodevalanchePaneLayout(), "a conversation that never opened a pane shows none")
  assert.equal(store.has(a), false)

  store.change(a, opening("browser", "terminal"))
  assert.deepEqual(kinds(store.read(a)), ["browser", "terminal"])
  assert.equal(store.read(b).root, null, "conversation A's panes showed on B")
  assert.equal(store.has(b), false, "a visit keeps nothing for the conversation visited")
  store.change(b, opening("files", "changes"))
  assert.deepEqual(kinds(store.read(a)), ["browser", "terminal"], "B's panes changed A's")
  store.change(a, closeAllCodevalanchePanes)
  assert.deepEqual(kinds(store.read(b)), ["changes", "files"], "closing A's panes wiped B's")
  assert.equal(store.has(a), true, "A closed its panes: none open is A's own")
  assert.equal(changes, 3)

  assert.equal(store.read(conversation("c7")).root, null, "a new conversation started with panes")
  assert.equal(store.read(draft).root, null, "a New task started with panes")
  assert.equal(store.read(conversation("c1", "w2")).root, null, "the same id in another project is another conversation")
  // Only the conversations whose panes changed are kept on this computer.
  assert.deepEqual(entries(storage).sort(), [key(a), key(b)].sort())
})

test("a reload brings each conversation's panes back, from this computer or from the durable copy the next boot seeds", () => {
  const storage = fakeStorage()
  const announced = new Map<string, string | null>()
  const store = createCodevalancheStudioConversationPaneStore({ storage: () => storage, announce: (name, value) => void announced.set(name, value) })
  store.change(a, opening("browser", "terminal"))
  store.change(a, (layout) => setCodevalanchePaneActiveTab(layout, "browser", "tab-2"))
  store.change(b, opening("files"))

  const reloaded = createCodevalancheStudioConversationPaneStore({ storage: () => storage, announce: () => {} })
  assert.deepEqual(reloaded.read(a).root, store.read(a).root)
  assert.deepEqual(reloaded.read(a).activeTabs, { browser: "tab-2" })
  assert.deepEqual(kinds(reloaded.read(b)), ["files"])

  // A boot starts with an empty localStorage; the seed puts every kept value back.
  for (const name of announced.keys()) assert.equal(isStudioDurableRendererPreferenceKey(name), true, `${name} is not kept across boots`)
  const seeded = fakeStorage()
  for (const [name, value] of announced) if (value !== null) seeded.setItem(name, value)
  const booted = createCodevalancheStudioConversationPaneStore({ storage: () => seeded, announce: () => {} })
  assert.deepEqual(booted.read(a).root, store.read(a).root)
  assert.deepEqual(kinds(booted.read(b)), ["files"])
  assert.deepEqual(JSON.parse(seeded.getItem(INDEX)!).order, ["w1:c1", "w1:c2"], "the index names them, the most recently changed last")

  // What this build cannot read is no panes, never an error; no storage keeps them in memory, still per conversation.
  storage.setItem(key(a), "{not json")
  assert.equal(readCodevalancheStudioPaneLayout(a, storage).root, null)
  assert.equal(createCodevalancheStudioConversationPaneStore({ storage: () => storage, announce: () => {} }).read(a).root, null)
  const memory = createCodevalancheStudioConversationPaneStore({ storage: () => null, announce: () => {} })
  memory.change(a, opening("files"))
  assert.deepEqual(kinds(memory.read(a)), ["files"])
  assert.equal(memory.read(b).root, null)
})

test(`at most ${MAX} conversations keep panes on this computer: the least recently changed goes first, and the durable copy is told`, () => {
  const storage = fakeStorage()
  const removed: string[] = []
  const store = createCodevalancheStudioConversationPaneStore({ storage: () => storage, announce: (name, value) => { if (value === null) removed.push(name) } })
  for (let index = 0; index < MAX + 5; index += 1) store.change(conversation(`c${index}`), opening("files"))
  assert.equal(entries(storage).length, MAX)
  assert.deepEqual(removed, [0, 1, 2, 3, 4].map((index) => key(conversation(`c${index}`))))
  assert.equal(JSON.parse(storage.getItem(INDEX)!).order.length, MAX)
  const reloaded = () => createCodevalancheStudioConversationPaneStore({ storage: () => storage, announce: () => {} })
  assert.equal(reloaded().read(conversation("c0")).root, null)
  assert.deepEqual(kinds(reloaded().read(conversation(`c${MAX + 4}`))), ["files"])

  // Changing an old conversation's panes makes it the most recent: the next one goes instead.
  store.change(conversation("c5"), opening("browser"))
  store.change(conversation("new"), opening("files"))
  assert.deepEqual(kinds(reloaded().read(conversation("c5"))), ["browser", "files"])
  assert.equal(reloaded().read(conversation("c6")).root, null)
  assert.equal(entries(storage).length, MAX)
})

test("entries the index lost count as the oldest, and the index itself stays one durable value", () => {
  const storage = fakeStorage()
  const value = JSON.stringify(serializeCodevalanchePaneLayout(opening("files")(createEmptyCodevalanchePaneLayout())))
  for (let index = 0; index < MAX; index += 1) storage.setItem(key(conversation(`lost${index}`)), value)
  const store = createCodevalancheStudioConversationPaneStore({ storage: () => storage, announce: () => {} })
  store.change(a, opening("terminal"))
  assert.equal(entries(storage).length, MAX)
  assert.equal(storage.getItem(key(conversation("lost0"))), null, "an entry nothing names stayed past the bound")
  assert.equal(JSON.parse(storage.getItem(INDEX)!).order.at(-1), "w1:c1")

  // Ids at their longest: fewer conversations fit one index value, and none is left unnamed.
  const long = fakeStorage()
  const longStore = createCodevalancheStudioConversationPaneStore({ storage: () => long, announce: () => {} })
  for (let index = 0; index < MAX; index += 1) longStore.change(conversation(String(index).padStart(200, "c"), "w".repeat(200)), opening("files"))
  const index = long.getItem(INDEX)!
  assert.ok(index.length <= STUDIO_UI_STATE_MAX_RENDERER_PREFERENCE_CHARS, String(index.length))
  assert.equal(entries(long).length, JSON.parse(index).order.length)
  assert.ok(entries(long).length < MAX)
})

test("a New task's panes go with the conversation its first message makes, and the next New task starts with none", () => {
  const from = { workspaceId: "w1", conversationId: DRAFT, listedConversationIds: new Set(["c1", "c2"]) }
  const handoff = (to: { workspaceId: string; conversationId: string }, toHasOwn = false, source = from) =>
    isCodevalancheStudioConversationDraftHandoff({ from: source, to, toHasOwn })
  assert.equal(handoff(conversation("c3")), true)
  assert.equal(handoff(conversation("c1")), false, "an existing conversation is not the New task")
  assert.equal(handoff(conversation("c3"), true), false, "a conversation with panes of its own keeps them")
  assert.equal(handoff(conversation("c3", "w2")), false, "another project")
  assert.equal(handoff(conversation("c3"), false, { ...from, conversationId: "c2" }), false, "only a New task hands over")
  assert.equal(handoff(conversation(DRAFT)), false)

  const storage = fakeStorage()
  const removed: string[] = []
  const store = createCodevalancheStudioConversationPaneStore({ storage: () => storage, announce: (name, value) => { if (value === null) removed.push(name) } })
  store.change(draft, opening("browser", "terminal"))
  store.handOff(draft, conversation("c3"))
  assert.deepEqual(kinds(store.read(conversation("c3"))), ["browser", "terminal"])
  assert.equal(store.read(draft).root, null, "the next New task showed the panes that went with the conversation")
  assert.equal(store.has(draft), false)
  assert.deepEqual(removed, [key(draft)], "the durable copy still had the New task's panes")
  assert.deepEqual(entries(storage), [key(conversation("c3"))])

  // A New task with no panes hands over nothing; what Toggle side panel closed goes with it.
  store.handOff(draft, conversation("c4"))
  assert.equal(store.has(conversation("c4")), false)
  store.change(draft, opening("files"))
  store.rememberClosed(draft, store.read(draft).root!)
  store.change(draft, closeAllCodevalanchePanes)
  store.handOff(draft, conversation("c5"))
  assert.deepEqual(store.closed(conversation("c5")), { type: "pane", kind: "files" })
  assert.equal(store.closed(draft), null)

  // New task asked for again: the unsent New task's panes are forgotten.
  store.change(draft, opening("changes"))
  store.forget(draft)
  assert.equal(store.read(draft).root, null)
  assert.equal(storage.getItem(key(draft)), null)
})

test("each conversation's entry is a durable preference; the morning's per-project entries are not, nor is anything unbounded", () => {
  assert.equal(key(a), "codevalanche-studio:pane-layout:v2:w1:c1")
  assert.equal(isStudioDurableRendererPreferenceKey(key(a)), true)
  assert.equal(isStudioDurableRendererPreferenceKey(INDEX), true)
  assert.equal(isStudioDurableRendererPreferenceKey("codevalanche-studio:pane-layout:v1:w1"), false, "the morning's per-project entry is kept")
  assert.equal(isStudioDurableRendererPreferenceKey("codevalanche-studio:pane-layout:v2:w1"), false, "an entry names its project and its conversation")
  assert.equal(isStudioDurableRendererPreferenceKey("codevalanche-studio:pane-layout:v2:w1:c1:x"), false)
  assert.equal(isStudioDurableRendererPreferenceKey(`codevalanche-studio:pane-layout:v2:w1:${"c".repeat(201)}`), false)
  // Ids carrying the separator or spaces are encoded: still one entry, and never another conversation's.
  const odd = key({ workspaceId: "w 1:x", conversationId: "c:1" })
  assert.equal(isStudioDurableRendererPreferenceKey(odd), true, odd)
  assert.notEqual(key({ workspaceId: "w1:c1", conversationId: "x" }), key({ workspaceId: "w1", conversationId: "c1:x" }))

  const document = normalizeStudioAppUiStateDocument({
    schemaVersion: 1, tenantId: "t", userId: "u", updatedAt: "2026-10-14T00:00:00.000Z",
    rendererPreferences: { "codevalanche-studio:pane-layout:v1:w1": "{}", [key(a)]: "{}", [INDEX]: "{}" },
  })
  assert.deepEqual(Object.keys(document?.rendererPreferences ?? {}).sort(), [INDEX, key(a)].sort(), "a document read back keeps a per-project entry")
})

test(`the server-side UI state keeps at most ${STUDIO_UI_STATE_MAX_PANE_LAYOUT_ENTRIES} conversations' panes, whatever a renderer sends`, async () => {
  const root = await mkdtemp(path.join(os.tmpdir(), "codevalanche-conversation-panes-"))
  try {
    await withEnv({ CODEVALANCHE_WORKSPACE_ROOT: root }, async () => {
      const subject = { tenantId: "local-dev", userId: "user-a" }
      const write = (rendererPreferences: Record<string, string | null>) =>
        writeStudioAppUiState({ subject, patch: { rendererPreferences: rendererPreferences as StudioAppUiStatePatch["rendererPreferences"] } })
      const paneEntries = (document: Awaited<ReturnType<typeof write>>) => Object.keys(document.rendererPreferences).filter(isStudioPaneLayoutConversationPreferenceKey)
      const value = JSON.stringify(serializeCodevalanchePaneLayout(opening("files")(createEmptyCodevalanchePaneLayout())))
      const many = Object.fromEntries(Array.from({ length: STUDIO_UI_STATE_MAX_PANE_LAYOUT_ENTRIES + 5 }, (_, index) => [key(conversation(`c${index}`)), value]))
      let document = await write({ ...many, [INDEX]: "{}", "codevalanche.analytics.consent": "true" })
      assert.equal(paneEntries(document).length, STUDIO_UI_STATE_MAX_PANE_LAYOUT_ENTRIES)
      assert.equal(document.rendererPreferences[INDEX as keyof typeof document.rendererPreferences], "{}", "the index is not one of them")
      assert.equal(document.rendererPreferences["codevalanche.analytics.consent"], "true", "other preferences are untouched")

      // A kept conversation's change lands; a new one lands only beside a removal.
      const other = JSON.stringify(serializeCodevalanchePaneLayout(opening("browser")(createEmptyCodevalanchePaneLayout())))
      document = await write({ [key(conversation("c0"))]: other })
      assert.equal(document.rendererPreferences[key(conversation("c0")) as keyof typeof document.rendererPreferences], other)
      document = await write({ [key(conversation("new"))]: value })
      assert.equal(paneEntries(document).includes(key(conversation("new"))), false)
      document = await write({ [key(conversation("new"))]: value, [key(conversation("c0"))]: null })
      assert.equal(paneEntries(document).includes(key(conversation("new"))), true)
      assert.equal(paneEntries(document).length, STUDIO_UI_STATE_MAX_PANE_LAYOUT_ENTRIES)
    })
  } finally {
    await rm(root, { recursive: true, force: true })
  }
})

test("each conversation has its own side chats; a closed one is spare for the next \"+\" anywhere in the project", () => {
  let state = addCodevalancheStudioSideChatTab(NO_SIDE_CHATS, "c1", "s1")
  state = addCodevalancheStudioSideChatTab(state, "c1", "s2")
  state = addCodevalancheStudioSideChatTab(state, "c2", "s3")
  assert.deepEqual(sideChatsOf(state, "c1"), ["s1", "s2"])
  assert.deepEqual(sideChatsOf(state, "c2"), ["s3"], "conversation A's side chats showed on B")
  assert.deepEqual(sideChatsOf(state, "c7"), [], "a new conversation started with side chats")
  assert.deepEqual(sideChatsOf(state, null), [])
  assert.deepEqual(addCodevalancheStudioSideChatTab(state, "c2", "s1").conversations, [["c1", ["s2"]], ["c2", ["s3", "s1"]]], "a side chat belongs to one conversation")

  state = closeCodevalancheStudioSideChatTab(state, "c1", "s2")
  assert.deepEqual(sideChatsOf(state, "c1"), ["s1"])
  assert.equal(peekCodevalancheStudioSideChatSpare(state), "s2")
  assert.equal(closeCodevalancheStudioSideChatTab(state, "c2", "s1"), state, "a tab closes only in its own conversation")
  state = addCodevalancheStudioSideChatTab(state, "c2", "s2")
  assert.deepEqual(sideChatsOf(state, "c2"), ["s3", "s2"])
  assert.equal(peekCodevalancheStudioSideChatSpare(state), null)
  assert.deepEqual(listCodevalancheStudioSideChatConversationIds(state).sort(), ["s1", "s2", "s3"])

  // A New task's side chats go with the conversation it becomes; the next New task has none.
  state = addCodevalancheStudioSideChatTab(state, DRAFT, "s4")
  const handed = handOffCodevalancheStudioSideChatTabs(state, DRAFT, "c3")
  assert.deepEqual(sideChatsOf(handed, "c3"), ["s4"])
  assert.deepEqual(sideChatsOf(handed, DRAFT), [])
  assert.equal(handOffCodevalancheStudioSideChatTabs(state, DRAFT, "c1"), state, "a conversation with side chats of its own keeps them")
  assert.equal(handOffCodevalancheStudioSideChatTabs(state, "c1", "c3"), state, "only a New task hands over")
  // New task asked for again: the unsent one's side chats become spare.
  const released = releaseCodevalancheStudioSideChatConversationTabs(state, DRAFT)
  assert.deepEqual(sideChatsOf(released, DRAFT), [])
  assert.equal(peekCodevalancheStudioSideChatSpare(released), "s4")
})

test("side chats are kept per conversation on this computer; the morning's project-wide tabs become spare, never a conversation's", () => {
  const storage = fakeStorage()
  let state = addCodevalancheStudioSideChatTab(NO_SIDE_CHATS, "c1", "s1")
  state = addCodevalancheStudioSideChatTab(state, "c2", "s2")
  state = closeCodevalancheStudioSideChatTab(addCodevalancheStudioSideChatTab(state, "c2", "s3"), "c2", "s3")
  writeCodevalancheStudioSideChatTabs("w1", state, storage)
  assert.deepEqual(readCodevalancheStudioSideChatTabs("w1", storage), state)
  assert.equal(readCodevalancheStudioSideChatTabs("w2", storage), NO_SIDE_CHATS)
  assert.equal(storage.getItem(buildCodevalancheStudioSideChatStorageKey("w1")), "s2", "the older single key names the conversation changed last")
  storage.setItem(buildCodevalancheStudioSideChatTabsStorageKey("w1"), "{not json")
  assert.deepEqual(readCodevalancheStudioSideChatTabs("w1", storage).conversations, [], "a broken record is no record")

  const morning = fakeStorage()
  morning.setItem("codevalanche-studio:side-chat-tabs:v1:w1", JSON.stringify({ tabs: ["m1", "m2"], spare: ["m3"] }))
  const migrated = readCodevalancheStudioSideChatTabs("w1", morning)
  assert.deepEqual(migrated.conversations, [])
  assert.deepEqual(migrated.spare, ["m1", "m2", "m3"])
  writeCodevalancheStudioSideChatTabs("w1", addCodevalancheStudioSideChatTab(migrated, "c1", "m1"), morning)
  assert.equal(morning.getItem("codevalanche-studio:side-chat-tabs:v1:w1"), null)
  assert.deepEqual(sideChatsOf(readCodevalancheStudioSideChatTabs("w1", morning), "c1"), ["m1"])

  // Bounded: past the bound, the least recently changed conversation's side chats become spare.
  let many = NO_SIDE_CHATS
  for (let index = 0; index <= CODEVALANCHE_STUDIO_SIDE_CHAT_CONVERSATIONS_MAX; index += 1) many = addCodevalancheStudioSideChatTab(many, `c${index}`, `s${index}`)
  assert.equal(many.conversations.length, CODEVALANCHE_STUDIO_SIDE_CHAT_CONVERSATIONS_MAX)
  assert.deepEqual(sideChatsOf(many, "c0"), [])
  assert.equal(many.spare.includes("s0"), true)
})
