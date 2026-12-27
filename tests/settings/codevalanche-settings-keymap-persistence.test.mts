import { listCodevalancheLocaleBundles } from "../../lib/localization/codevalancheLocaleBundleRegistry.ts"
import assert from "node:assert/strict"
import test from "node:test"
import "../helpers/codevalancheLocalizationTestBundles.mts"
import { shortcutPaletteSearchTerms } from "../../app/studio/_components/codevalancheStudioCommandPaletteModel.ts"
import { createCodevalancheTranslator } from "../../lib/localization/codevalancheLocaleMessages.ts"
import { CODEVALANCHE_UI_LOCALE_TAGS } from "../../lib/localization/codevalancheLocaleCatalog.ts"
import { shortcutMessages } from "../../lib/localization/codevalancheShortcutMessages.ts"
import {
  clearCodevalancheKeymapBinding, readCodevalancheKeymapSnapshot, resetCodevalancheKeymap,
  setCodevalancheKeymapBinding,
} from "../../lib/ui/codevalancheKeymapRuntime.ts"
import {
  captureCodevalancheKeyboardChord, CODEVALANCHE_KEYBOARD_KEYMAP_STORAGE_KEY,
  findCodevalancheKeyboardBindingConflicts, normalizeCodevalancheKeyboardKeymap,
  type CodevalancheKeyboardKeymap,
} from "../../lib/ui/keyboard-keymap.ts"
import { CODEVALANCHE_KEYBOARD_SHORTCUTS, filterCodevalancheKeyboardShortcuts } from "../../lib/ui/keyboard-shortcuts.ts"
import { terminalOwnsShortcut } from "../../lib/ui/keyboard-desktop-menu.ts"

// Every language is read below; the app itself downloads only the chosen one.
await listCodevalancheLocaleBundles()

const binding = { chord: { key: "F8", modifiers: ["mod"] }, condition: null } as const
const removed = { chord: null, condition: null }

test("only readable actions, keys and conditions survive storage", () => {
  for (const key of ["AudioVolumeDown", "F25", "ß", "Dead", "Tab", "\x01", "w"]) {
    assert.equal(captureCodevalancheKeyboardChord({ctrlKey:true,key}, "other").kind, "rejected", key)
  }
  for (const key of ["F24","ü","/","ArrowRight","Enter"," "]) {
    const capture = captureCodevalancheKeyboardChord({ctrlKey:true,key}, "other")
    assert.equal(capture.kind, "chord", key)
    const map = {"menu-settings":{chord:capture.chord,condition:null}}
    assert.deepEqual(normalizeCodevalancheKeyboardKeymap(map),map)
  }
  for (const bad of [
    {chord:{key:"A",modifiers:[]}}, {chord:{key:"Q",modifiers:["mod"]}},
    {chord:{key:"F8",modifiers:["invalid"]}}, {chord:{key:"MediaStop",modifiers:["alt"]}},
    {...binding,condition:{context:"terminalFocus",negated:"no"}},
    {...binding,condition:{context:"unknown",negated:false}},
  ]) {
    assert.deepEqual(normalizeCodevalancheKeyboardKeymap({
      "menu-settings":bad, "composer-send":binding, "gone":binding, "menu-find":removed,
    }), {"menu-find":removed})
  }
})

test("terminal input stays local and mutually exclusive conditions can share keys", () => {
  for (const key of ["C","Space","5","ArrowLeft","F9"]) {
    assert.equal(terminalOwnsShortcut({key,modifiers:["mod"]}, "other", true), true)
  }
  assert.equal(terminalOwnsShortcut({key:"J",modifiers:["mod","shift"]}, "other", true), false)
  const only = { ...binding, condition:{context:"terminalFocus",negated:false} } as const
  const collisions = (negated:boolean) => findCodevalancheKeyboardBindingConflicts(
    CODEVALANCHE_KEYBOARD_SHORTCUTS, {"command-palette":only}, "open-shortcuts",
    { ...only, condition:{...only.condition,negated} }, "other",
  )
  assert.deepEqual(collisions(true), [])
  assert.deepEqual(collisions(false).map(entry => entry.rowId), ["command-palette"])
})

test("the localized palette name finds the corresponding command in all locales", () => {
  for (const locale of CODEVALANCHE_UI_LOCALE_TAGS) {
    const { t } = createCodevalancheTranslator(locale)
    const aliases = shortcutPaletteSearchTerms(t)
    const rows = CODEVALANCHE_KEYBOARD_SHORTCUTS.map(row => ({...row,searchTerms:aliases.get(row.id)}))
    const result = filterCodevalancheKeyboardShortcuts(rows, t("studio.controls.palette.openFiles"), "other")
    assert.ok(result.some(row => row.id === "menu-toggle-file-tree"),locale)
  }
})

test("all supported locales report save and terminal refusals", () => {
  assert.ok(CODEVALANCHE_UI_LOCALE_TAGS.length >= 18)
  for (const locale of CODEVALANCHE_UI_LOCALE_TAGS) {
    const {saveFailed, terminalConflict} = shortcutMessages(locale)
    assert.ok(saveFailed.trim() && terminalConflict.trim())
    assert.notEqual(saveFailed, terminalConflict)
  }
})

test("serialized edits merge with desktop settings, refusals cannot publish, reset waits for acknowledgement", async t => {
  const values = new Map<string,string>()
  const localStorage = {getItem:(key:string) => values.get(key) ?? null, setItem:(key:string,value:string) => values.set(key,value)}
  const initial = Promise.withResolvers<unknown>()
  let reads = 0, writes = 0
  let host: CodevalancheKeyboardKeymap = {"open-shortcuts":removed}
  let mode = "ok"
  const menuKeymap = {
    async get() {
      if (++reads === 1) return initial.promise
      if (mode === "readFailure") return {ok:true}
      return {ok:true,keymap:host}
    },
    async set(overrides: object, keymap: CodevalancheKeyboardKeymap) {
      writes++
      await new Promise(resolve => setImmediate(resolve))
      if (mode === "error") throw Error("synthetic refusal")
      if (mode === "ok") host = keymap
      return {ok:true,persisted:mode !== "refusal", count:Object.keys(overrides).length,
        keymapCount:mode === "partial" ? 0 : Object.keys(keymap).length}
    },
  }
  const desktop = {enabled:true,capabilities:{menuKeymap:true},menuKeymap}
  Object.assign(globalThis, {window:{localStorage,addEventListener() {}},codevalancheDesktop:desktop})
  t.after(() => {
    Reflect.deleteProperty(globalThis,"window")
    Reflect.deleteProperty(globalThis,"codevalancheDesktop")
  })
  const first = setCodevalancheKeymapBinding("menu-find",binding)
  const second = setCodevalancheKeymapBinding("menu-settings",removed)
  assert.deepEqual(readCodevalancheKeymapSnapshot(), {})
  assert.deepEqual(await Promise.all([first,second]), [true,true])
  initial.resolve({ok:true,keymap:{}})
  await new Promise(resolve => setImmediate(resolve))
  assert.deepEqual(host, {"open-shortcuts":removed,"menu-find":binding,"menu-settings":removed})
  assert.deepEqual(readCodevalancheKeymapSnapshot(), host)
  for (mode of ["readFailure","refusal","partial","error"]) {
    assert.equal(await clearCodevalancheKeymapBinding("menu-find"), false)
    assert.deepEqual(readCodevalancheKeymapSnapshot(), host)
    assert.deepEqual(JSON.parse(values.get(CODEVALANCHE_KEYBOARD_KEYMAP_STORAGE_KEY)!),host)
  }
  assert.equal(writes,5)
  assert.equal(await resetCodevalancheKeymap(), false)
  assert.deepEqual(readCodevalancheKeymapSnapshot(),host)
  mode = "ok"
  assert.equal(await setCodevalancheKeymapBinding("composer-send",binding), false)
  assert.equal(await setCodevalancheKeymapBinding("constructor",binding), false)
  assert.equal(await resetCodevalancheKeymap(), true)
  assert.deepEqual(host,{})
  assert.deepEqual(readCodevalancheKeymapSnapshot(),{})
  desktop.capabilities.menuKeymap = false
  assert.equal(await setCodevalancheKeymapBinding("menu-find",binding), false)
  desktop.enabled = false
  assert.equal(await setCodevalancheKeymapBinding("menu-find",binding), true)
  assert.deepEqual(readCodevalancheKeymapSnapshot(),{"menu-find":binding})
  assert.deepEqual(host,{})
})
