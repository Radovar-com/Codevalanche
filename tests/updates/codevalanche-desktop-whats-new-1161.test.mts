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

function notes1161() {
  const notes = CODEVALANCHE_DESKTOP_WHATS_NEW_NOTES.find((entry) => entry.version === "1.1.61")
  assert.ok(notes, "the 1.1.61 update has its own notes")
  return notes
}

test("an update from 1.1.60 selects the dated 1.1.61 notes card", () => {
  const notes = notes1161()
  const entries = parseCodevalancheDesktopReleaseHistory(readFileSync(new URL("../../CHANGELOG.md", import.meta.url), "utf8"))
  const presentation = resolveCodevalancheDesktopWhatsNewPresentation({
    entries, currentVersion: "1.1.61", lastSeenVersion: "1.1.60", notes: CODEVALANCHE_DESKTOP_WHATS_NEW_NOTES,
  })
  assert.equal(presentation.kind, "card")
  if (presentation.kind !== "card") return
  assert.equal(presentation.notes, notes)
  assert.equal(presentation.nextLastSeenVersion, "1.1.61")
  assert.equal(presentation.releaseDate, "2026-11-12")
})

// Since 25 Nov 2026 a version's What's new text can come from codevalanche.com
// (`codevalancheDesktopWhatsNewOnline.ts`), and a version without bundled notes
// keeps the release-history summary. The app version must still head the
// release history, and no bundled notes may be ahead of the app or out of order.
test("the current app version heads the release history and no bundled notes are ahead of it", () => {
  const currentVersion = JSON.parse(readFileSync(new URL("../../package.json", import.meta.url), "utf8")).version
  const lockfile = JSON.parse(readFileSync(new URL("../../package-lock.json", import.meta.url), "utf8"))
  const entries = parseCodevalancheDesktopReleaseHistory(readFileSync(new URL("../../CHANGELOG.md", import.meta.url), "utf8"))
  assert.equal(lockfile.version, currentVersion)
  assert.equal(lockfile.packages[""].version, currentVersion)
  const bundled = CODEVALANCHE_DESKTOP_WHATS_NEW_NOTES.map((notes) => notes.version)
  assert.ok(compareCodevalancheDesktopReleaseVersions(bundled[0]!, currentVersion) <= 0, `notes for ${bundled[0]} are ahead of the app ${currentVersion}`)
  assert.deepEqual(bundled, [...bundled].sort((a, b) => compareCodevalancheDesktopReleaseVersions(b, a)), "bundled notes are newest first")
  assert.equal(entries[0]?.version, displayCodevalancheDesktopVersion(currentVersion))
  assert.equal(entries[0]?.isEmpty, false)
})

test("1.1.61 has three localized sections in every UI language it shipped with", () => {
  const notes = notes1161()
  // A language added after this version reads its notes in English.
  const locales = CODEVALANCHE_UI_LOCALE_TAGS.filter(locale => locale in notes.copy)
  assert.ok(locales.length >= 18)
  assert.deepEqual(Object.keys(notes.copy).sort(), [...locales].sort())
  for (const locale of locales) {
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
