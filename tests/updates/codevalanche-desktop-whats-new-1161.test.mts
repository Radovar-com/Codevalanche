import assert from "node:assert/strict"
import { readFileSync } from "node:fs"
import test from "node:test"

import {
  CODEVALANCHE_DESKTOP_WHATS_NEW_NOTES,
  resolveCodevalancheDesktopWhatsNewPresentation,
  selectCodevalancheDesktopWhatsNewCopy,
} from "../../lib/desktop/codevalancheDesktopWhatsNew.ts"
import { parseCodevalancheDesktopReleaseHistory } from "../../lib/desktop/updates/codevalancheDesktopReleaseHistory.ts"
import { CODEVALANCHE_UI_LOCALE_TAGS } from "../../lib/localization/codevalancheLocaleCatalog.ts"

function notes1161() {
  const notes = CODEVALANCHE_DESKTOP_WHATS_NEW_NOTES.find((entry) => entry.version === "1.1.61")
  assert.ok(notes, "the 1.1.61 update has its own notes")
  return notes
}

test("an update from 1.1.60 selects the dated 1.1.61 notes card", () => {
  const notes = notes1161()
  const entries = parseCodevalancheDesktopReleaseHistory(readFileSync(new URL("../../CHANGELOG.md", import.meta.url), "utf8"))
  const presentation = resolveCodevalancheDesktopWhatsNewPresentation({
    entries, currentVersion: "1.1.61", lastSeenVersion: "1.1.60",
  })
  assert.equal(presentation.kind, "card")
  if (presentation.kind !== "card") return
  assert.equal(presentation.notes, notes)
  assert.equal(presentation.nextLastSeenVersion, "1.1.61")
  assert.equal(presentation.releaseDate, "2026-11-12")
})

test("the current app version has the newest notes and changelog entry", () => {
  const currentVersion = JSON.parse(readFileSync(new URL("../../package.json", import.meta.url), "utf8")).version
  const lockfile = JSON.parse(readFileSync(new URL("../../package-lock.json", import.meta.url), "utf8"))
  const entries = parseCodevalancheDesktopReleaseHistory(readFileSync(new URL("../../CHANGELOG.md", import.meta.url), "utf8"))
  assert.equal(lockfile.version, currentVersion)
  assert.equal(lockfile.packages[""].version, currentVersion)
  assert.equal(CODEVALANCHE_DESKTOP_WHATS_NEW_NOTES[0]?.version, currentVersion)
  assert.equal(entries[0]?.version, currentVersion)
  assert.equal(entries[0]?.isEmpty, false)
})

test("1.1.61 has three localized sections in all 17 supported UI languages", () => {
  const notes = notes1161()
  assert.equal(CODEVALANCHE_UI_LOCALE_TAGS.length, 17)
  assert.deepEqual(Object.keys(notes.copy).sort(), [...CODEVALANCHE_UI_LOCALE_TAGS].sort())
  for (const locale of CODEVALANCHE_UI_LOCALE_TAGS) {
    const copy = selectCodevalancheDesktopWhatsNewCopy(notes, locale)
    assert.equal(copy, notes.copy[locale], `${locale} has its own copy, without fallback`)
    assert.equal(copy.sections.length, 3, locale)
    for (const text of [copy.headline, copy.summary, ...copy.sections.flatMap(({ title, body }) => [title, body])]) {
      assert.ok(text.trim(), `${locale} has no empty text`)
    }
    if (locale !== "en") assert.notEqual(copy.summary, notes.copy.en.summary, locale)
  }
})

test("1.1.61 explains delegated access, the cleaner Coordinator and current work notices", () => {
  const copy = notes1161().copy.en
  assert.match(copy.sections[0]!.body, /delegated agents.*approved project access.*by default/iu)
  assert.match(copy.sections[0]!.body, /explicit approval settings.*stay in place/iu)
  assert.match(copy.sections[1]!.body, /repeated task cards.*plans.*saved-turn notices/iu)
  assert.match(copy.sections[1]!.body, /tasks and approvals.*sidebar.*conversations/iu)
  assert.match(copy.sections[2]!.body, /current project.*new work starts/iu)
})
