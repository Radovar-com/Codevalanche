import assert from "node:assert/strict"
import { readFileSync } from "node:fs"
import test from "node:test"

import {
  resolveCodevalancheDesktopWhatsNewPresentation,
  selectCodevalancheDesktopWhatsNewCopy,
} from "../../lib/desktop/codevalancheDesktopWhatsNew.ts"
import { CODEVALANCHE_DESKTOP_WHATS_NEW_NOTES } from "../../lib/desktop/codevalancheDesktopWhatsNewNotes.ts"
import {
  compareCodevalancheDesktopReleaseVersions,
  parseCodevalancheDesktopReleaseHistory,
} from "../../lib/desktop/updates/codevalancheDesktopReleaseHistory.ts"
import { CODEVALANCHE_UI_LOCALE_TAGS } from "../../lib/localization/codevalancheLocaleCatalog.ts"
import { displayCodevalancheDesktopVersion } from "../../scripts/codevalanche-desktop-version.mjs"

function notes1162() {
  const notes = CODEVALANCHE_DESKTOP_WHATS_NEW_NOTES.find((entry) => entry.version === "1.1.62")
  assert.ok(notes, "the 1.1.62 update has its own notes")
  return notes
}

test("an update from 1.1.61 selects the dated 1.1.62 card once", () => {
  const notes = notes1162()
  const entries = parseCodevalancheDesktopReleaseHistory(readFileSync(new URL("../../CHANGELOG.md", import.meta.url), "utf8"))
  const presentation = resolveCodevalancheDesktopWhatsNewPresentation({
    entries, currentVersion: "1.1.62", lastSeenVersion: "1.1.61", notes: CODEVALANCHE_DESKTOP_WHATS_NEW_NOTES,
  })
  assert.equal(presentation.kind, "card")
  if (presentation.kind !== "card") return
  assert.equal(presentation.notes, notes)
  assert.equal(presentation.nextLastSeenVersion, "1.1.62")
  assert.equal(presentation.releaseDate, "2026-11-12")
  assert.deepEqual(resolveCodevalancheDesktopWhatsNewPresentation({
    entries, currentVersion: "1.1.62", lastSeenVersion: presentation.nextLastSeenVersion, notes: CODEVALANCHE_DESKTOP_WHATS_NEW_NOTES,
  }), { kind: "noop" })
})

// 1.1.62 was the last version whose notes ship in the installer; later
// versions take theirs from codevalanche.com or the release history.
test("1.1.62 stays the newest bundled notes, and the package, lockfile and release history agree", () => {
  const currentVersion = JSON.parse(readFileSync(new URL("../../package.json", import.meta.url), "utf8")).version
  const lockfile = JSON.parse(readFileSync(new URL("../../package-lock.json", import.meta.url), "utf8"))
  const entries = parseCodevalancheDesktopReleaseHistory(readFileSync(new URL("../../CHANGELOG.md", import.meta.url), "utf8"))
  assert.ok(compareCodevalancheDesktopReleaseVersions(currentVersion, "1.1.62") >= 0, currentVersion)
  assert.equal(lockfile.version, currentVersion)
  assert.equal(lockfile.packages[""].version, currentVersion)
  assert.equal(CODEVALANCHE_DESKTOP_WHATS_NEW_NOTES[0], notes1162())
  assert.equal(entries[0]?.version, displayCodevalancheDesktopVersion(currentVersion))
  assert.equal(entries[0]?.isEmpty, false)
})

test("the four 1.1.62 changes have their own copy in every supported UI language", () => {
  const notes = notes1162()
  // A language added after this version reads its notes in English.
  const locales = CODEVALANCHE_UI_LOCALE_TAGS.filter(locale => locale in notes.copy)
  assert.ok(locales.length >= 18)
  assert.deepEqual(Object.keys(notes.copy).sort(), [...locales].sort())
  for (const locale of locales) {
    const copy = selectCodevalancheDesktopWhatsNewCopy(notes, locale)
    assert.equal(copy, notes.copy[locale], `${locale} must not fall back to English`)
    assert.equal(copy.sections.length, 4, locale)
    for (const text of [copy.headline, copy.summary, ...copy.sections.flatMap(({ title, body }) => [title, body])]) {
      assert.ok(text.trim(), `${locale} has no empty copy`)
    }
    if (locale !== "en") assert.notEqual(copy.summary, notes.copy.en.summary, locale)
  }
})
