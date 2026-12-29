import assert from "node:assert/strict"
import test from "node:test"

import {
  resolveCodevalancheDesktopWhatsNewPresentation,
  selectCodevalancheDesktopWhatsNewCopy,
} from "../../lib/desktop/codevalancheDesktopWhatsNew.ts"
import { CODEVALANCHE_DESKTOP_WHATS_NEW_NOTES } from "../../lib/desktop/codevalancheDesktopWhatsNewNotes.ts"
import { CODEVALANCHE_UI_LOCALE_TAGS } from "../../lib/localization/codevalancheLocaleCatalog.ts"

function notes1160() {
  const notes = CODEVALANCHE_DESKTOP_WHATS_NEW_NOTES.find((entry) => entry.version === "1.1.60")
  assert.ok(notes, "the installed 1.1.60 update has its own notes")
  return notes
}

test("an update from 1.1.59 to 1.1.60 still selects that version's notes card", () => {
  const notes = notes1160()
  const presentation = resolveCodevalancheDesktopWhatsNewPresentation({
    entries: [], currentVersion: "1.1.60", lastSeenVersion: "1.1.59", notes: CODEVALANCHE_DESKTOP_WHATS_NEW_NOTES,
  })
  assert.equal(presentation.kind, "card")
  if (presentation.kind !== "card") return
  assert.equal(presentation.notes, notes)
  assert.equal(presentation.nextLastSeenVersion, "1.1.60")
})

test("1.1.60 has two localized sections in every UI language it shipped with", () => {
  const notes = notes1160()
  // A language added after this version reads its notes in English.
  const locales = CODEVALANCHE_UI_LOCALE_TAGS.filter(locale => locale in notes.copy)
  assert.ok(locales.length >= 18)
  assert.deepEqual(Object.keys(notes.copy).sort(), [...locales].sort())
  for (const locale of locales) {
    const copy = selectCodevalancheDesktopWhatsNewCopy(notes, locale)
    assert.equal(copy, notes.copy[locale], `${locale} has its own copy, without fallback`)
    assert.equal(copy.sections.length, 2, locale)
    for (const text of [copy.headline, copy.summary, ...copy.sections.flatMap(({ title, body }) => [title, body])]) {
      assert.ok(text.trim(), `${locale} has no empty text`)
    }
    if (locale !== "en") assert.notEqual(copy.summary, notes.copy.en.summary, locale)
  }
})

test("1.1.60 explains delegated task visibility and approved project access", () => {
  const copy = notes1160().copy.en
  assert.match(copy.sections[0]!.body, /delegated agents.*Tasks/iu)
  assert.match(copy.sections[0]!.body, /refresh.*reopen.*sidebar/iu)
  assert.match(copy.sections[1]!.body, /Coordinator.*approved project access.*without extra command approvals/u)
  assert.match(copy.sections[1]!.body, /approved extra folders.*wakes/u)
  assert.match(copy.sections[1]!.body, /approvals.*delegated.*stay with that task/iu)
})
