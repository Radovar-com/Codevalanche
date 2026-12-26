import assert from "node:assert/strict"
import { readFileSync } from "node:fs"
import test from "node:test"
import vm from "node:vm"
import { dictionaryScope } from "../../app/studio/_components/dictationWords.ts"
import { CODEVALANCHE_SAFE_RESET_LEFT_STORAGE_KEY } from "../../app/studio/_components/codevalancheSafeResetLeft.ts"

/** A key as the app's own source names it: only this test needs these from outside. */
function keyOf(file: string, name: string): string {
  return new RegExp(`const ${name} = "([^"]+)"`, "u").exec(readFileSync(new URL(`../../app/studio/_components/${file}`, import.meta.url), "utf8"))![1]!
}
const RECIPE_STORAGE_KEY = "codevalanche-recipes"
const DRAFT_PREFIX = keyOf("containers/studioComposerDraftStorage.ts", "STUDIO_CHAT_CONVERSATION_DRAFT_STORAGE_PREFIX")
const QUEUED_PREFIX = keyOf("containers/studioComposerDraftStorage.ts", "STUDIO_CHAT_QUEUED_PROMPTS_STORAGE_PREFIX")
const OWN_VOICE_KEY = keyOf("codevalancheVoiceModeOwnVoice.ts", "CODEVALANCHE_OWN_VOICE_PROFILE_STORAGE_KEY")
const TABS_KEY = keyOf("codevalancheStudioProjectTabsStore.ts", "CODEVALANCHE_STUDIO_PROJECT_TABS_STORAGE_KEY")

const source = readFileSync(new URL("../../desktop/src-tauri/src/commands/authorities/safe_reset/clear_window.js", import.meta.url), "utf8")
const dictation = dictionaryScope({ tenantId: "t", userId: "u" } as never)!.all

/** `Object.keys` lists a real Storage's entries; so does a plain object with hidden methods. */
function storage(entries: Record<string, string>) {
  const box: Record<string, string> = { ...entries }
  const hide = (name: string, value: unknown) => Object.defineProperty(box, name, { value, enumerable: false })
  hide("getItem", (key: string) => box[key] ?? null)
  hide("setItem", (key: string, value: string) => { box[key] = String(value) })
  hide("removeItem", (key: string) => { delete box[key] })
  hide("clear", () => { for (const key of Object.keys(box)) delete box[key] })
  return box
}
function page(localStorage: Record<string, string>) {
  const sessionStorage = storage({ "codevalanche-studio:home-boards:v1": "a project" })
  const databases: string[] = []
  const load = (id: string, left: string[] = []) => vm.runInNewContext(source.replace("__RESET__", id).replace("__KEPT__", JSON.stringify(left)), {
    localStorage, sessionStorage, indexedDB: { deleteDatabase: (name: string) => databases.push(name) },
  })
  return { load, sessionStorage, databases }
}
const draft = DRAFT_PREFIX + "one"

test("after a reset the window keeps only what the plan says it keeps", () => {
  const local = storage({
    [draft]: "a message that was not sent",
    [QUEUED_PREFIX + "one"]: "another",
    "creator-studio:composer-draft:v2:one": "an older one",
    [TABS_KEY]: "[\"a project\"]",
    [OWN_VOICE_KEY]: "a voiceprint",
    theme: "dark",
    [RECIPE_STORAGE_KEY]: "recipes",
    [dictation]: "words",
  })
  const { load, sessionStorage, databases } = page(local)
  load("1")
  assert.deepEqual(Object.keys(local).sort(), [RECIPE_STORAGE_KEY, dictation, "codevalanche-studio:safe-reset"].sort())
  assert.deepEqual(Object.keys(sessionStorage), [])
  assert.equal(databases.length, 2)
})

test("what the person writes afterwards stays until the next reset", () => {
  const local = storage({})
  const { load, databases } = page(local)
  load("1")
  local[draft] = "new"
  load("1")
  assert.equal(local[draft], "new")
  assert.equal(databases.length, 2)
  load("2")
  assert.equal(local[draft], undefined)
})

test("a window that refuses its databases does not clear a later draft again", () => {
  const local = storage({ [draft]: "old" })
  const load = () => vm.runInNewContext(source.replace("__RESET__", "1").replace("__KEPT__", "[]"), { localStorage: local, sessionStorage: storage({}) })
  load()
  assert.equal(local[draft], undefined)
  local[draft] = "new"
  load()
  assert.equal(local[draft], "new")
})

test("what the reset could not delete is left for the Studio to say, once per reset", () => {
  const local = storage({})
  const { load } = page(local)
  load("1", ["settings.json"])
  assert.equal(local[CODEVALANCHE_SAFE_RESET_LEFT_STORAGE_KEY], '["settings.json"]')
  delete local[CODEVALANCHE_SAFE_RESET_LEFT_STORAGE_KEY]
  load("1", ["settings.json"])
  assert.equal(local[CODEVALANCHE_SAFE_RESET_LEFT_STORAGE_KEY], undefined)
  load("2", ["settings.json"])
  load("3")
  assert.equal(local[CODEVALANCHE_SAFE_RESET_LEFT_STORAGE_KEY], undefined)
})

test("a page without storage loads as before", () => {
  assert.doesNotThrow(() => vm.runInNewContext(source.replace("__KEPT__", "[]"), {}))
})

test("every database of the Studio window is named", () => {
  for (const file of ["app/studio/_components/codevalancheVisualProofStore.ts", "lib/agent/codevalancheSteerClientIndexedDb.ts"]) {
    const name = /"(codevalanche-(?:visual-proof|steer-client-outbox-v1))"/.exec(readFileSync(new URL(`../../${file}`, import.meta.url), "utf8"))![1]!
    assert.ok(source.includes(`"${name}"`), name)
  }
})
