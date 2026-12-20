/**
 * Side chat: cazuri limită pentru regulile pure ale taburilor (SOL, 7 nov 2026).
 *
 * Acoperă ce nu prind testele montate: stocare coruptă sau blocată, limitele
 * (12 taburi, 8 spare, 100 de conversații), migrarea cheilor vechi, ciorna
 * `draft-new`, mutarea unui side chat între conversații și regula de
 * vizibilitate pentru copiile (fork) încă nefolosite.
 */
import assert from "node:assert/strict"
import test from "node:test"

import {
  CODEVALANCHE_STUDIO_SIDE_CHAT_CONVERSATIONS_MAX,
  CODEVALANCHE_STUDIO_SIDE_CHAT_SPARE_MAX,
  CODEVALANCHE_STUDIO_SIDE_CHAT_TABS_EMPTY as EMPTY,
  CODEVALANCHE_STUDIO_SIDE_CHAT_TABS_MAX,
  addCodevalancheStudioSideChatTab as add,
  buildCodevalancheStudioSideChatStorageKey as legacyKey,
  buildCodevalancheStudioSideChatTabsStorageKey as tabsKey,
  closeCodevalancheStudioSideChatTab as close,
  dropCodevalancheStudioSideChatSpare,
  forgetCodevalancheStudioSideChatConversation as forget,
  handOffCodevalancheStudioSideChatTabs as handOff,
  listCodevalancheStudioSideChatConversationIds as listIds,
  peekCodevalancheStudioSideChatClosed as peekClosed,
  peekCodevalancheStudioSideChatSpare as peekSpare,
  readCodevalancheStudioSideChatTabs as read,
  releaseCodevalancheStudioSideChatConversationTabs as release,
  resolveCodevalancheStudioSideChatActiveTab as activeTab,
  resolveCodevalancheStudioSideChatNeighbour as neighbour,
  selectCodevalancheStudioSideChatConversationTabs as tabsOf,
  writeCodevalancheStudioSideChatTabs as write,
} from "../../app/studio/_components/codevalancheStudioSideChatTabs.ts"
import { hideCodevalancheStudioUnusedSideChatConversation as hideUnused } from "../../app/studio/_components/codevalancheStudioSideChatVisibility.ts"

const WS = "ws-1"
const RETIRED_KEY = `codevalanche-studio:side-chat-tabs:v1:${WS}`

function memoryStorage(initial: Record<string, string> = {}) {
  const map = new Map(Object.entries(initial))
  return {
    map,
    getItem: (key: string) => map.get(key) ?? null,
    setItem: (key: string, value: string) => void map.set(key, String(value)),
    removeItem: (key: string) => void map.delete(key),
  }
}

const throwing = {
  getItem: () => { throw new Error("SecurityError") },
  setItem: () => { throw new Error("QuotaExceededError") },
  removeItem: () => { throw new Error("SecurityError") },
}

// ---------------------------------------------------------------- citire

test("citirea: stocare lipsă, goală, JSON stricat sau formă greșită dau starea goală, fără excepție", () => {
  assert.equal(read(WS, null), EMPTY)
  assert.equal(read(WS, memoryStorage()), EMPTY)
  for (const raw of ["{", "null", "42", "\"text\"", "[]", "{\"conversations\":\"x\",\"spare\":{}}", "{\"conversations\":[[1,[\"a\"]]]}"]) {
    assert.deepEqual(read(WS, memoryStorage({ [tabsKey(WS)]: raw })), EMPTY, raw)
  }
})

test("citirea: o stocare care aruncă la getItem nu rupe Studio", () => {
  assert.deepEqual(read(WS, throwing), EMPTY)
})

test("citirea: id-uri cu spații, goale, prea lungi sau ne-string sunt ignorate; duplicatele rămân o dată", () => {
  const long = "x".repeat(201)
  const storage = memoryStorage({
    [tabsKey(WS)]: JSON.stringify({
      conversations: [["parent", ["a", "a", "b c", "", long, 7, null, "x".repeat(200)]]],
      spare: ["s1", "s1", " ", "a"],
    }),
  })
  const state = read(WS, storage)
  assert.deepEqual(tabsOf(state, "parent"), ["a", "x".repeat(200)])
  // `a` este deja tab, deci nu poate fi și spare.
  assert.deepEqual(state.spare, ["s1"])
})

test("citirea: un side chat numit de două conversații rămâne la prima; o conversație repetată păstrează ultima poziție", () => {
  const storage = memoryStorage({
    [tabsKey(WS)]: JSON.stringify({ conversations: [["p1", ["a", "b"]], ["p2", ["b", "c"]], ["p1", ["d"]]] }),
  })
  const state = read(WS, storage)
  // p1 reapare la final; `b` aparține deja lui p1 din prima intrare, deci p2 îl pierde.
  assert.deepEqual(state.conversations.map(([owner]) => owner), ["p2", "p1"])
  assert.deepEqual(tabsOf(state, "p2"), ["c"])
  assert.deepEqual(tabsOf(state, "p1"), ["d"])
})

test("citirea: limitele de 12 taburi, 8 spare și 100 de conversații sunt aplicate la încărcare", () => {
  const many = (prefix: string, count: number) => Array.from({ length: count }, (_, index) => `${prefix}${index}`)
  const conversations = many("p", CODEVALANCHE_STUDIO_SIDE_CHAT_CONVERSATIONS_MAX + 5).map((owner) => [owner, [`${owner}-t`]])
  conversations[conversations.length - 1] = ["last", many("t", CODEVALANCHE_STUDIO_SIDE_CHAT_TABS_MAX + 3)]
  const state = read(WS, memoryStorage({ [tabsKey(WS)]: JSON.stringify({ conversations, spare: many("s", 20) }) }))
  assert.equal(state.conversations.length, CODEVALANCHE_STUDIO_SIDE_CHAT_CONVERSATIONS_MAX)
  // Cele mai vechi conversații se pierd, cea mai recentă rămâne.
  assert.equal(state.conversations[0]![0], "p5")
  assert.equal(tabsOf(state, "last").length, CODEVALANCHE_STUDIO_SIDE_CHAT_TABS_MAX)
  assert.equal(state.spare.length, CODEVALANCHE_STUDIO_SIDE_CHAT_SPARE_MAX)
})

test("citirea: `closed` care numește un tab deschis sau același side chat de două ori este curățat", () => {
  const storage = memoryStorage({
    [tabsKey(WS)]: JSON.stringify({
      conversations: [["p1", ["open"]]],
      closed: [["p2", "open"], ["p3", "c1"], ["p4", "c1"], ["p3", "c2"], ["bad id", "c3"], ["p5", 9]],
    }),
  })
  const state = read(WS, storage)
  assert.deepEqual(state.closed, [["p3", "c2"]])
  assert.equal(peekClosed(state, "p2"), null)
  assert.equal(peekClosed(state, "p4"), null, "c1 a fost luat deja de p3")
  assert.equal(peekClosed(state, "p3"), "c2", "ultima intrare a conversației câștigă")
})

test("migrarea: taburile v1 devin spare, iar cheia veche cu un singur side chat se adaugă în față", () => {
  const storage = memoryStorage({
    [RETIRED_KEY]: JSON.stringify({ tabs: ["t1", "t2"], spare: ["s1", "t1"] }),
    [legacyKey(WS)]: "  legacy  ",
  })
  const state = read(WS, storage)
  assert.deepEqual(state.conversations, [])
  assert.deepEqual(state.spare, ["legacy", "t1", "t2", "s1"])
})

test("migrarea: cheia veche nu dublează un side chat deja numit în v2", () => {
  const storage = memoryStorage({
    [tabsKey(WS)]: JSON.stringify({ conversations: [["p1", ["same"]]] }),
    [legacyKey(WS)]: "same",
  })
  assert.deepEqual(read(WS, storage).spare, [])
})

test("migrarea: v1 stricat nu blochează cheia veche validă; cheia veche cu spațiu în id este ignorată", () => {
  assert.deepEqual(read(WS, memoryStorage({ [RETIRED_KEY]: "{", [legacyKey(WS)]: "only" })).spare, ["only"])
  assert.equal(read(WS, memoryStorage({ [legacyKey(WS)]: "two words" })), EMPTY)
})

test("v2 are prioritate: dacă există, v1 nu mai este citit", () => {
  const storage = memoryStorage({
    [tabsKey(WS)]: JSON.stringify({ conversations: [], spare: [] }),
    [RETIRED_KEY]: JSON.stringify({ tabs: ["ghost"] }),
  })
  assert.equal(read(WS, storage), EMPTY)
})

test("proiectele sunt izolate: aceeași stocare, workspace diferit, stări diferite", () => {
  const storage = memoryStorage()
  write("A", add(EMPTY, "p", "a1"), storage)
  write("B", add(EMPTY, "p", "b1"), storage)
  assert.deepEqual(tabsOf(read("A", storage), "p"), ["a1"])
  assert.deepEqual(tabsOf(read("B", storage), "p"), ["b1"])
})

// ---------------------------------------------------------------- scriere

test("scrierea: dus-întors fără pierderi, v1 șters, cheia veche numește primul tab al ultimei conversații schimbate", () => {
  const storage = memoryStorage({ [RETIRED_KEY]: "{}" })
  let state = add(EMPTY, "p1", "a")
  state = add(state, "p2", "b")
  state = add(state, "p2", "c")
  state = close(state, "p1", "a")
  write(WS, state, storage)
  assert.equal(storage.map.has(RETIRED_KEY), false)
  assert.equal(storage.getItem(legacyKey(WS)), "b")
  assert.deepEqual(read(WS, storage), state)
})

test("scrierea: fără niciun tab, cheia veche este ștearsă", () => {
  const storage = memoryStorage({ [legacyKey(WS)]: "old" })
  write(WS, close(add(EMPTY, "p1", "a"), "p1", "a"), storage)
  assert.equal(storage.map.has(legacyKey(WS)), false)
})

test("scrierea: stocare plină sau blocată nu aruncă; null nu face nimic", () => {
  assert.doesNotThrow(() => write(WS, add(EMPTY, "p", "a"), throwing))
  assert.doesNotThrow(() => write(WS, add(EMPTY, "p", "a"), null))
})

// ---------------------------------------------------------------- operații

test("add: idempotent pentru același tab și mută un side chat dintr-o conversație în alta", () => {
  const first = add(EMPTY, "p1", "x")
  assert.equal(add(first, "p1", "x"), first, "același obiect când nu se schimbă nimic")
  const moved = add(add(first, "p1", "y"), "p2", "x")
  assert.deepEqual(tabsOf(moved, "p1"), ["y"])
  assert.deepEqual(tabsOf(moved, "p2"), ["x"])
  assert.deepEqual(listIds(moved).sort(), ["x", "y"])
})

test("add: conversația rămasă fără taburi dispare din listă când side chat-ul ei este mutat", () => {
  const state = add(add(EMPTY, "p1", "x"), "p2", "x")
  assert.deepEqual(state.conversations.map(([owner]) => owner), ["p2"])
})

test("add: al 13-lea tab împinge afară cel mai vechi, nu refuză", () => {
  let state = EMPTY
  for (let index = 0; index <= CODEVALANCHE_STUDIO_SIDE_CHAT_TABS_MAX; index += 1) state = add(state, "p", `t${index}`)
  const tabs = tabsOf(state, "p")
  assert.equal(tabs.length, CODEVALANCHE_STUDIO_SIDE_CHAT_TABS_MAX)
  assert.equal(tabs[0], "t1")
  assert.equal(tabs.at(-1), `t${CODEVALANCHE_STUDIO_SIDE_CHAT_TABS_MAX}`)
})

test("add: peste 100 de conversații, cea mai veche cedează taburile la spare (în limita de 8)", () => {
  let state = EMPTY
  for (let index = 0; index <= CODEVALANCHE_STUDIO_SIDE_CHAT_CONVERSATIONS_MAX; index += 1) state = add(state, `p${index}`, `t${index}`)
  assert.equal(state.conversations.length, CODEVALANCHE_STUDIO_SIDE_CHAT_CONVERSATIONS_MAX)
  assert.deepEqual(tabsOf(state, "p0"), [])
  assert.deepEqual(state.spare, ["t0"])
  assert.ok(listIds(state).includes("t0"), "side chat-ul nu se pierde, devine reutilizabil")
})

test("add: un side chat luat din spare iese din spare; unul închis iese din `closed`", () => {
  let state = close(add(EMPTY, "p1", "a"), "p1", "a")
  assert.equal(peekSpare(state), "a")
  assert.equal(peekClosed(state, "p1"), "a")
  state = add(state, "p2", "a")
  assert.equal(peekSpare(state), null)
  assert.equal(peekClosed(state, "p1"), null)
  assert.deepEqual(tabsOf(state, "p2"), ["a"])
})

test("close: tab inexistent sau conversație străină returnează aceeași stare", () => {
  const state = add(EMPTY, "p1", "a")
  assert.equal(close(state, "p1", "nope"), state)
  assert.equal(close(state, "p2", "a"), state)
})

test("close: ultimul tab închis lasă conversația fără taburi și reține side chat-ul pentru redeschidere", () => {
  const state = close(add(EMPTY, "p1", "a"), "p1", "a")
  assert.deepEqual(state.conversations, [])
  assert.equal(peekClosed(state, "p1"), "a")
})

test("close: pentru ciorna `draft-new` (cu spații în jur) nu se reține `closed`, side chat-ul doar devine spare", () => {
  for (const draft of ["draft-new", " draft-new "]) {
    const state = close(add(EMPTY, draft, "a"), draft, "a")
    assert.equal(peekClosed(state, draft), null)
    assert.equal(peekSpare(state), "a")
  }
})

test("close: spare rămâne plafonat la 8, cel mai nou primul", () => {
  let state = EMPTY
  for (let index = 0; index < CODEVALANCHE_STUDIO_SIDE_CHAT_SPARE_MAX + 4; index += 1) {
    state = close(add(state, "p", `t${index}`), "p", `t${index}`)
  }
  assert.equal(state.spare.length, CODEVALANCHE_STUDIO_SIDE_CHAT_SPARE_MAX)
  assert.equal(state.spare[0], `t${CODEVALANCHE_STUDIO_SIDE_CHAT_SPARE_MAX + 3}`)
  assert.equal(peekClosed(state, "p"), `t${CODEVALANCHE_STUDIO_SIDE_CHAT_SPARE_MAX + 3}`, "o singură intrare `closed` per conversație")
})

test("release: ciorna cerută din nou începe goală; taburile ei devin spare în față", () => {
  const state = release(add(add(close(add(EMPTY, "x", "old"), "x", "old"), "draft-new", "d1"), "draft-new", "d2"), "draft-new")
  assert.deepEqual(tabsOf(state, "draft-new"), [])
  assert.deepEqual(state.spare, ["d1", "d2", "old"])
  assert.equal(release(state, "draft-new"), state, "a doua oară nu schimbă nimic")
})

test("handOff: doar din ciornă, doar spre o conversație reală fără taburi proprii", () => {
  const draft = add(EMPTY, "draft-new", "d1")
  const moved = handOff(draft, "draft-new", "c1")
  assert.deepEqual(tabsOf(moved, "c1"), ["d1"])
  assert.deepEqual(tabsOf(moved, "draft-new"), [])
  assert.equal(handOff(draft, "c0", "c1"), draft, "nu dintr-o conversație obișnuită")
  assert.equal(handOff(draft, "draft-new", "draft-new"), draft, "nu spre ciornă")
  const occupied = add(draft, "c1", "own")
  assert.equal(handOff(occupied, "draft-new", "c1"), occupied, "nu peste taburile existente ale țintei")
  assert.equal(handOff(EMPTY, "draft-new", "c1"), EMPTY, "ciornă fără taburi")
})

test("forget și dropSpare: șterg peste tot, sunt no-op pentru id-uri necunoscute", () => {
  let state = add(close(add(EMPTY, "p1", "a"), "p1", "a"), "p2", "b")
  assert.equal(forget(state, "unknown"), state)
  assert.equal(dropCodevalancheStudioSideChatSpare(state, "b"), state, "b nu este spare")
  const dropped = dropCodevalancheStudioSideChatSpare(state, "a")
  assert.equal(peekSpare(dropped), null)
  assert.equal(peekClosed(dropped, "p1"), "a", "redeschiderea panoului îl aduce încă înapoi")
  state = forget(state, "a")
  assert.equal(peekSpare(state), null)
  assert.equal(peekClosed(state, "p1"), null)
  state = forget(state, "b")
  assert.deepEqual(state.conversations, [])
})

test("select/peek: conversationId null sau gol nu întoarce nimic", () => {
  const state = close(add(EMPTY, "p1", "a"), "p1", "a")
  assert.deepEqual(tabsOf(state, null), [])
  assert.deepEqual(tabsOf(state, ""), [])
  assert.equal(peekClosed(state, null), null)
  assert.equal(peekSpare(EMPTY), null)
})

test("tabul activ și vecinul: liste goale, tab reținut dispărut, primul și ultimul tab", () => {
  assert.equal(activeTab([], "a"), null)
  assert.equal(activeTab(["a", "b"], "gone"), "a")
  assert.equal(activeTab(["a", "b"], ""), "a")
  assert.equal(activeTab(["a", "b"], "b"), "b")
  assert.equal(neighbour([], "a"), null)
  assert.equal(neighbour(["a"], "a"), null, "închiderea singurului tab închide panoul")
  assert.equal(neighbour(["a", "b", "c"], "a"), "b")
  assert.equal(neighbour(["a", "b", "c"], "b"), "c", "următorul are prioritate")
  assert.equal(neighbour(["a", "b", "c"], "c"), "b")
  assert.equal(neighbour(["a", "b"], "missing"), "a")
})

test("starea goală este înghețată: operațiile nu o mută", () => {
  assert.ok(Object.isFrozen(EMPTY))
  add(EMPTY, "p", "a")
  close(EMPTY, "p", "a")
  assert.deepEqual(EMPTY.conversations, [])
  assert.deepEqual(EMPTY.spare, [])
})

// ---------------------------------------------------------------- vizibilitate

type Row = { id: string; lastRunId: string | null; lastActivityId: string | null; sideChat?: boolean; forkedFromConversationId?: string | null; forkedFromRunId?: string | null }
const row = (id: string, extra: Partial<Row> = {}): Row => ({ id, lastRunId: null, lastActivityId: null, ...extra })

test("vizibilitate: side chat nefolosit ascuns; conversațiile obișnuite goale rămân", () => {
  const rows = [row("plain"), row("marked", { sideChat: true }), row("remembered")]
  assert.deepEqual(hideUnused(rows, ["remembered"]).map((r) => r.id), ["plain"])
  assert.deepEqual(hideUnused(rows, "remembered").map((r) => r.id), ["plain"])
  assert.deepEqual(hideUnused(rows, null).map((r) => r.id), ["plain", "remembered"])
})

test("vizibilitate: side chat cu activitate sau cu o rulare proprie apare în listă", () => {
  const rows = [row("a", { sideChat: true, lastActivityId: "act" }), row("b", { sideChat: true, lastRunId: "r1" })]
  assert.deepEqual(hideUnused(rows, ["a", "b"]).map((r) => r.id), ["a", "b"])
})

test("vizibilitate: copia (fork) care are doar rularea sursei rămâne ascunsă; prima rulare proprie o arată", () => {
  const base = { sideChat: true, forkedFromConversationId: "parent", forkedFromRunId: "r-src" }
  assert.deepEqual(hideUnused([row("f", { ...base, lastRunId: "r-src", lastActivityId: "act-src" })], null), [])
  assert.deepEqual(hideUnused([row("f", { ...base, lastRunId: null })], null), [])
  assert.deepEqual(hideUnused([row("f", { ...base, lastRunId: "r-own" })], null).map((r) => r.id), ["f"])
})

test("vizibilitate: copia fără `forkedFromRunId` cu o rulare moștenită nu este tratată ca nefolosită", () => {
  // Fără rularea sursei înregistrată nu se poate dovedi că rularea e moștenită: rândul rămâne vizibil.
  const rows = [row("f", { sideChat: true, forkedFromConversationId: "parent", lastRunId: "r-any" })]
  assert.deepEqual(hideUnused(rows, null).map((r) => r.id), ["f"])
})
