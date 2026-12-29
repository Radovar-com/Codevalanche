// The after-update "What's new" card (20 Oct 2026): once per version, only
// after an update, never on a fresh install, in every UI language.

import assert from "node:assert/strict"
import { readdirSync, readFileSync } from "node:fs"
import path from "node:path"
import test from "node:test"

import { parseCodevalancheDesktopReleaseHistory } from "../../lib/desktop/updates/codevalancheDesktopReleaseHistory.ts"
import {
  resolveCodevalancheDesktopWhatsNewPresentation,
  selectCodevalancheDesktopWhatsNewCopy,
  shouldRenderCodevalancheDesktopWhatsNewCard,
  type CodevalancheDesktopWhatsNewNotes,
} from "../../lib/desktop/codevalancheDesktopWhatsNew.ts"
import { CODEVALANCHE_DESKTOP_WHATS_NEW_NOTES } from "../../lib/desktop/codevalancheDesktopWhatsNewNotes.ts"

const ROOT = path.resolve(import.meta.dirname, "../..")

const CHANGELOG = `# Changelog

## v1.0.1 — 2026-10-21

### Bug Fixes
- A fix.

## v1.0.0 — 2026-10-20

### New Features
- First release.
`

const NOTES: CodevalancheDesktopWhatsNewNotes = {
  version: "1.0.1",
  copy: {
    en: { headline: "Headline", summary: "Summary", sections: [{ title: "Title", body: "Body." }] },
    ro: { headline: "Titlu", summary: "Rezumat", sections: [{ title: "Titlu", body: "Corp." }] },
  },
}

test("a fresh install records the version and shows nothing, even when the version has notes", () => {
  assert.deepEqual(resolveCodevalancheDesktopWhatsNewPresentation({
    entries: parseCodevalancheDesktopReleaseHistory(CHANGELOG),
    currentVersion: "1.0.1",
    lastSeenVersion: null,
    notes: [NOTES],
  }), { kind: "silent-bootstrap", nextLastSeenVersion: "1.0.1" })
})

test("an update to a version with notes shows the card, dated from the release history", () => {
  const state = resolveCodevalancheDesktopWhatsNewPresentation({
    entries: parseCodevalancheDesktopReleaseHistory(CHANGELOG),
    currentVersion: "1.0.1",
    lastSeenVersion: "1.0.0",
    notes: [NOTES],
  })
  assert.equal(state.kind, "card")
  if (state.kind !== "card") return
  assert.equal(state.notes, NOTES)
  assert.equal(state.releaseDate, "2026-10-21")
  assert.equal(state.nextLastSeenVersion, "1.0.1")
})

test("the card shows without a release-history entry, then simply has no date", () => {
  const state = resolveCodevalancheDesktopWhatsNewPresentation({
    entries: [],
    currentVersion: "1.0.1",
    lastSeenVersion: "1.0.0",
    notes: [NOTES],
  })
  assert.equal(state.kind, "card")
  if (state.kind === "card") assert.equal(state.releaseDate, "")
})

test("once seen, the card never comes back for that version, nor after a downgrade", () => {
  for (const lastSeenVersion of ["1.0.1", "1.0.2"]) {
    assert.deepEqual(resolveCodevalancheDesktopWhatsNewPresentation({
      entries: parseCodevalancheDesktopReleaseHistory(CHANGELOG),
      currentVersion: "1.0.1",
      lastSeenVersion,
      notes: [NOTES],
    }), { kind: "noop" })
  }
})

test("an update to a version without notes keeps the release-history summary", () => {
  const state = resolveCodevalancheDesktopWhatsNewPresentation({
    entries: parseCodevalancheDesktopReleaseHistory(CHANGELOG),
    currentVersion: "1.0.1",
    lastSeenVersion: "1.0.0",
    notes: [],
  })
  assert.equal(state.kind, "show")
})

test("the notes follow the UI language and fall back to English", () => {
  assert.equal(selectCodevalancheDesktopWhatsNewCopy(NOTES, "ro").headline, "Titlu")
  assert.equal(selectCodevalancheDesktopWhatsNewCopy(NOTES, "ja").headline, "Headline")
})

/** The languages of the app when these notes were written. A language added later reads them in English. */
const NOTES_LANGUAGES = ["ar", "de", "en", "es", "fr", "hi", "id", "it", "ja", "ko", "pt-BR", "ro", "ru", "ta", "tr", "vi", "zh-Hans", "zh-Hant"]

test("every notes file is registered, once, and written in every UI language the app ships", () => {
  const folder = path.join(ROOT, "lib", "desktop", "whats-new")
  const files = readdirSync(folder).filter((name) => name.endsWith(".ts")).sort()
  const versions = CODEVALANCHE_DESKTOP_WHATS_NEW_NOTES.map((notes) => notes.version)
  assert.deepEqual(files, versions.map((version) => `v${version}.ts`).sort(), "each file in whats-new/ is in the registry")
  assert.equal(new Set(versions).size, versions.length)
  for (const notes of CODEVALANCHE_DESKTOP_WHATS_NEW_NOTES) {
    assert.deepEqual(Object.keys(notes.copy).sort(), NOTES_LANGUAGES, `v${notes.version} covers every language of its time`)
    const english = notes.copy.en
    assert.ok(english.sections.length >= 1 && english.sections.length <= 5, `v${notes.version} has one to five sections`)
    for (const [locale, copy] of Object.entries(notes.copy)) {
      assert.equal(copy.sections.length, english.sections.length, `${locale} v${notes.version} has the same sections as English`)
      for (const text of [copy.headline, copy.summary, ...copy.sections.flatMap((section) => [section.title, section.body])]) {
        assert.ok(text.trim().length > 0, `${locale} v${notes.version} has no empty line`)
      }
      copy.sections.forEach((section, index) => {
        assert.equal(Boolean(section.detail), Boolean(english.sections[index]!.detail), `${locale} section ${index + 1} matches English`)
      })
    }
  }
})

test("the notes speak to the person, not the engineer: no file names, codes or internals", () => {
  for (const notes of CODEVALANCHE_DESKTOP_WHATS_NEW_NOTES) {
    const text = JSON.stringify(notes.copy)
    assert.doesNotMatch(text, /(?<![\p{L}\p{N}])(SDK|API|JSON|YAML|PR|CLI|5xx|404)(?![\p{L}\p{N}])/u)
    assert.doesNotMatch(text, /(?<![\p{L}\p{N}])(git|commit|latest\.yml|[\w-]+\.(ts|tsx|md|json|yml))(?![\p{L}\p{N}])/iu)
  }
})

test("the gate shows the card from the notes and keeps the window's ways out acknowledging it", () => {
  const gate = readFileSync(path.join(ROOT, "app/studio/settings/_components/CodevalancheDesktopWhatsNewGate.tsx"), "utf8")
  assert.match(gate, /resolveCodevalancheDesktopWhatsNewPresentation\(/u)
  assert.match(gate, /onDismiss=\{acknowledge\}/u)
  assert.match(gate, /onAcknowledge=\{acknowledge\}/u)
  const card = readFileSync(path.join(ROOT, "app/studio/settings/_components/CodevalancheDesktopWhatsNewCard.tsx"), "utf8")
  assert.match(card, /onOpenChange=\{\(open\) => \{ if \(!open\) input\.onAcknowledge\(\) \}\}/u)
  assert.match(card, /fixed bottom-4 start-4/u, "the card sits in the bottom-left corner (bottom-right in right-to-left languages)")
})

test("the start of the Studio does not carry the notes: only an update loads them", () => {
  const read = (file: string) => readFileSync(path.join(ROOT, file), "utf8")
  assert.doesNotMatch(read("lib/desktop/codevalancheDesktopWhatsNew.ts"), /^import .*(?:whats-new\/v|WhatsNewNotes)/mu)
  const gate = read("app/studio/settings/_components/CodevalancheDesktopWhatsNewGate.tsx")
  assert.doesNotMatch(gate, /from "[^"]*WhatsNewNotes/u)
  assert.match(gate, /await import\("@\/lib\/desktop\/codevalancheDesktopWhatsNewNotes\.ts"\)/u)
})

test("with the sidebar collapsed the corner card does not render at all (bug 1, 1.1.36)", () => {
  assert.equal(shouldRenderCodevalancheDesktopWhatsNewCard({ notesOpen: false, sidebarCollapsed: false }), true)
  assert.equal(shouldRenderCodevalancheDesktopWhatsNewCard({ notesOpen: false, sidebarCollapsed: true }), false)
  assert.equal(shouldRenderCodevalancheDesktopWhatsNewCard({ notesOpen: true, sidebarCollapsed: false }), false)
  const gate = readFileSync(path.join(ROOT, "app/studio/settings/_components/CodevalancheDesktopWhatsNewGate.tsx"), "utf8")
  assert.match(gate, /shouldRenderCodevalancheDesktopWhatsNewCard\(\{ notesOpen, sidebarCollapsed: input\.sidebarCollapsed === true \}\)/u)
  const view = readFileSync(path.join(ROOT, "app/studio/_components/CodevalancheStudioShellWorkspaceView.tsx"), "utf8")
  assert.match(view, /<CodevalancheDesktopWhatsNewGate[\s\S]{0,200}sidebarCollapsed=\{isConversationSidebarCollapsed\}/u,
    "the shell passes the live collapsed state, so the card goes the moment the collapse starts")
})
