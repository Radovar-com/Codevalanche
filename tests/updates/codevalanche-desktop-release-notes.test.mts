import assert from "node:assert/strict"
import { readFileSync } from "node:fs"
import test from "node:test"

import {
  parseCodevalancheDesktopReleaseNotes,
  formatCodevalancheDesktopReleaseNotesDate,
} from "../../lib/desktop/updates/codevalancheDesktopReleaseNotes.ts"
import {
  CODEVALANCHE_DESKTOP_CHANGELOG_PLACEHOLDER_HEADING,
  extractCodevalancheDesktopReleaseNotesSection,
  fillCodevalancheDesktopChangelogPlaceholder,
} from "../../scripts/write-codevalanche-desktop-release-notes.mjs"
import { parseCodevalancheDesktopReleaseHistory } from "../../lib/desktop/updates/codevalancheDesktopReleaseHistory.ts"
import { displayCodevalancheDesktopVersion } from "../../scripts/codevalanche-desktop-version.mjs"


// RETIRED at the 2026-08-30 Electron deletion: the update-policy marker parse
// round-trip, normalizeCodevalancheDesktopReleaseNotesText,
// buildCodevalancheDesktopUpdateEventInfo and the update state tracker lived in
// desktop/electron/software-update.cjs, which died with the shell. The Tauri
// update authority (src/commands/update.rs lane) must carry its own
// marker-parse pin against buildCodevalancheDesktopUpdatePolicyMarker — flagged
// in the cutover STATUS. The writer/extractor/parser halves below are the
// LIVING publish-time authorities and stay fully pinned.

test("parser turns a standardized notes body into the card's section model", () => {
  // The exact shape the owner asked for (mirrors the ZCode example screenshot).
  const notes = parseCodevalancheDesktopReleaseNotes({
    version: "0.1.26",
    releaseDate: "2026-07-08T12:00:00.000Z",
    notes: [
      "### New Features",
      "- Support MCP OAuth authorization in local development scenarios",
      "",
      "### Bug Fixes",
      "- ⚠ For the issue that 3.3.0 and 3.3.1 Windows versions cannot be upgraded, download manually from https://example.com.",
      "- Fixed the issue where updates cannot be installed",
    ].join("\n"),
  })

  assert.equal(notes.title, "v0.1.26 Release Notes")
  assert.match(notes.dateLabel, /^\w+ \d{1,2}, 2026$/) // long month, e.g. "July 8, 2026"
  assert.equal(notes.isEmpty, false)
  assert.equal(notes.sections.length, 2)

  assert.equal(notes.sections[0].title, "New Features")
  assert.equal(notes.sections[0].items[0].text, "Support MCP OAuth authorization in local development scenarios")
  assert.equal(notes.sections[0].items[0].tone, "normal")

  assert.equal(notes.sections[1].title, "Bug Fixes")
  // ⚠ marker promotes the item to "warning" tone and is stripped from the text.
  assert.equal(notes.sections[1].items[0].tone, "warning")
  assert.match(notes.sections[1].items[0].text, /^For the issue that 3\.3\.0/)
  assert.doesNotMatch(notes.sections[1].items[0].text, /⚠/)
  assert.equal(notes.sections[1].items[1].tone, "normal")
})

test("parser adds a v prefix and keeps a plain version label", () => {
  assert.equal(parseCodevalancheDesktopReleaseNotes({ version: "1.2.3", notes: "" }).title, "v1.2.3 Release Notes")
  assert.equal(parseCodevalancheDesktopReleaseNotes({ version: "v1.2.3", notes: "" }).title, "v1.2.3 Release Notes")
  assert.equal(parseCodevalancheDesktopReleaseNotes({ version: "", notes: "" }).title, "Update Release Notes")
})

test("parser skips a leading version / 'Release Notes' heading in the body", () => {
  const notes = parseCodevalancheDesktopReleaseNotes({
    version: "0.1.26",
    notes: [
      "## v0.1.26 — 2026-07-08",
      "### Improvements",
      "- Faster local model load",
    ].join("\n"),
  })
  assert.equal(notes.sections.length, 1)
  assert.equal(notes.sections[0].title, "Improvements")
  assert.equal(notes.sections[0].items[0].text, "Faster local model load")
})

test("parser accepts bold-only headings and blockquote callouts", () => {
  const notes = parseCodevalancheDesktopReleaseNotes({
    version: "0.1.26",
    notes: ["**New Features**", "- A thing", "> Heads up: restart required", ""].join("\n"),
  })
  assert.equal(notes.sections[0].title, "New Features")
  assert.equal(notes.sections[0].items[0].text, "A thing")
  assert.equal(notes.sections[0].items[1].tone, "warning")
  assert.equal(notes.sections[0].items[1].text, "Heads up: restart required")
})

test("parser groups leading bullets under a default section and strips inline markdown", () => {
  const notes = parseCodevalancheDesktopReleaseNotes({
    version: "0.1.26",
    notes: ["- Added **bold** and a [link](https://x.test) and `code`"].join("\n"),
  })
  assert.equal(notes.sections.length, 1)
  assert.equal(notes.sections[0].title, "What's new")
  assert.equal(notes.sections[0].items[0].text, "Added bold and a link and code")
})

test("parser reports empty for a blank body but keeps the header", () => {
  const notes = parseCodevalancheDesktopReleaseNotes({ version: "0.1.26", notes: "   \n\n---\n" })
  assert.equal(notes.isEmpty, true)
  assert.equal(notes.sections.length, 0)
  assert.equal(notes.title, "v0.1.26 Release Notes")
})

test("parser bounds a hostile giant body", () => {
  const hugeItem = "x".repeat(5000)
  const manyBullets = Array.from({ length: 200 }, (_, i) => `- item ${i} ${hugeItem}`).join("\n")
  const notes = parseCodevalancheDesktopReleaseNotes({ version: "0.1.26", notes: `### Bug Fixes\n${manyBullets}` })
  assert.ok(notes.sections[0].items.length <= 40, "items capped per section")
  assert.ok(notes.sections[0].items[0].text.length <= 400, "item length capped")
})

test("date formatter is empty for missing/unparseable input", () => {
  assert.equal(formatCodevalancheDesktopReleaseNotesDate(""), "")
  assert.equal(formatCodevalancheDesktopReleaseNotesDate("unknown"), "")
  assert.equal(formatCodevalancheDesktopReleaseNotesDate("not-a-date"), "")
  assert.match(formatCodevalancheDesktopReleaseNotesDate("2026-07-08T12:00:00.000Z"), /2026/)
})

// The renderer-side client normalizer test was removed with the dormant
// electron-updater bridge (lib/desktop/codevalancheDesktopUpdateClient.ts is
// deleted); the main-process tracker below remains the carrier of release
// notes into renderer state.

// --- CHANGELOG extractor (publish-time authoring) -----------------------------

const CHANGELOG_SAMPLE = [
  "# Changelog",
  "",
  "## v0.1.26 — 2026-07-08",
  "",
  "### New Features",
  "- Newest feature",
  "",
  "### Bug Fixes",
  "- ⚠ Manual reinstall needed for this one",
  "",
  "## v0.1.25 (2026-07-01)",
  "",
  "### Improvements",
  "- Older improvement",
].join("\n")

test("extractor returns only the requested version's section", () => {
  const section = extractCodevalancheDesktopReleaseNotesSection(CHANGELOG_SAMPLE, "0.1.26")
  assert.match(section, /### New Features/)
  assert.match(section, /Newest feature/)
  assert.match(section, /### Bug Fixes/)
  // Stops before the next version — the older section must not leak in.
  assert.doesNotMatch(section, /Older improvement/)
  assert.doesNotMatch(section, /## v0\.1\.26/) // heading line excluded
})

test("extractor tolerates v-prefix, bracketed and dated headings and missing versions", () => {
  assert.match(extractCodevalancheDesktopReleaseNotesSection(CHANGELOG_SAMPLE, "v0.1.26"), /Newest feature/)
  assert.match(extractCodevalancheDesktopReleaseNotesSection(CHANGELOG_SAMPLE, "0.1.25"), /Older improvement/)
  assert.equal(extractCodevalancheDesktopReleaseNotesSection(CHANGELOG_SAMPLE, "9.9.9"), "")
  assert.equal(extractCodevalancheDesktopReleaseNotesSection(CHANGELOG_SAMPLE, ""), "")
})

test("extractor output feeds the card parser end to end", () => {
  const section = extractCodevalancheDesktopReleaseNotesSection(CHANGELOG_SAMPLE, "0.1.26")
  const notes = parseCodevalancheDesktopReleaseNotes({ version: "0.1.26", releaseDate: "2026-07-08T12:00:00.000Z", notes: section })
  assert.equal(notes.isEmpty, false)
  assert.deepEqual(notes.sections.map((s) => s.title), ["New Features", "Bug Fixes"])
  assert.equal(notes.sections[1].items[0].tone, "warning")
})

// APP-06 (launch, 19 Oct 2026): the launch section is authored before its
// number is chosen, so it sits under the placeholder heading and the build
// fills it. Owner 20 Oct: simple numbering from 1.0.0 - the launch EXE is 1.0.0.
// Read from the real CHANGELOG.md so the shipped notes are what is pinned.
const REAL_CHANGELOG = readFileSync(new URL("../../CHANGELOG.md", import.meta.url), "utf8")
// 20 Oct, after the stable 1.0.0 build: the launch heading was written as
// `## v1.0.0 — 2026-10-20` (as CHANGELOG.md's rule asks) and 1.0.1 sits above it.
// The placeholder mechanics are still pinned on the launch-time file, rebuilt
// from the real one: newer sections dropped, the 1.0.0 heading put back.
const LAUNCH_HEADING = "## v1.0.0 — 2026-10-20"
const LAUNCH_CHANGELOG = (() => {
  const lines = REAL_CHANGELOG.split(/\r?\n/u)
  const firstVersion = lines.findIndex((line) => /^## v\d/u.test(line))
  const launch = lines.indexOf(LAUNCH_HEADING)
  assert.ok(firstVersion > 0 && launch >= firstVersion)
  return [...lines.slice(0, firstVersion), CODEVALANCHE_DESKTOP_CHANGELOG_PLACEHOLDER_HEADING, ...lines.slice(launch + 1)].join("\n")
})()

test("the shipped changelog matches the app version and preserves launch history, newest first", () => {
  assert.ok(!REAL_CHANGELOG.split(/\r?\n/u).includes(CODEVALANCHE_DESKTOP_CHANGELOG_PLACEHOLDER_HEADING))
  const entries = parseCodevalancheDesktopReleaseHistory(REAL_CHANGELOG)
  const currentVersion = JSON.parse(readFileSync("package.json", "utf8")).version
  assert.equal(entries[0]?.version, displayCodevalancheDesktopVersion(currentVersion))
  assert.deepEqual(entries.filter(entry => ["1.1.0", "1.0.1", "1.0.0"].includes(entry.version)).map(entry => entry.version), ["1.1.0", "1.0.1", "1.0.0"])
  assert.equal(entries[0]?.isEmpty, false)
  const launch = parseCodevalancheDesktopReleaseNotes({ version: "1.0.0", releaseDate: "2026-10-20", notes: extractCodevalancheDesktopReleaseNotesSection(REAL_CHANGELOG, "1.0.0") })
  assert.equal(launch.sections[0].items[0].text, "First public early-access release of Codevalanche for Windows.")
})

test("the launch section is filled with the built version and reaches both notes readers", () => {
  const { changelog, filled } = fillCodevalancheDesktopChangelogPlaceholder(LAUNCH_CHANGELOG, "v1.0.0", "2026-10-20")
  assert.equal(filled, true)
  assert.doesNotMatch(changelog, /^## v\{\{VERSION\}\}/mu)

  // The Update card: latest.yml carries this section for the built version.
  const section = extractCodevalancheDesktopReleaseNotesSection(changelog, "1.0.0")
  const notes = parseCodevalancheDesktopReleaseNotes({ version: "1.0.0", releaseDate: "2026-10-20", notes: section })
  assert.deepEqual(notes.sections.map((s) => s.title), ["New Features", "Improvements", "Bug Fixes"])
  assert.equal(notes.sections[0].items[0].text, "First public early-access release of Codevalanche for Windows.")
  assert.equal(notes.sections[2].items[0].tone, "warning")

  // Settings > About > Release history and What's New: the newest entry.
  const entries = parseCodevalancheDesktopReleaseHistory(changelog)
  assert.equal(entries[0]?.version, "1.0.0")
  assert.equal(entries[0]?.releaseDate, "2026-10-20")
  assert.equal(entries[0]?.isEmpty, false)
})

test("the placeholder stays inert until filled and never overrides a written section", () => {
  assert.ok(LAUNCH_CHANGELOG.split(/\r?\n/u).includes(CODEVALANCHE_DESKTOP_CHANGELOG_PLACEHOLDER_HEADING))
  // Unfilled, no reader takes it for a version and the history stays valid.
  const entries = parseCodevalancheDesktopReleaseHistory(LAUNCH_CHANGELOG)
  assert.ok(entries.length > 0)
  assert.ok(entries.every((entry) => !entry.sections.some((s) => s.items.some((item) => /early-access/u.test(item.text)))))
  // A version that already has its own section keeps it.
  const written = fillCodevalancheDesktopChangelogPlaceholder(LAUNCH_CHANGELOG, "0.2.7049", "2026-10-20")
  assert.equal(written.filled, false)
  assert.equal(written.changelog, LAUNCH_CHANGELOG)
  // CRLF checkouts keep their line ending on the filled heading.
  const crlf = fillCodevalancheDesktopChangelogPlaceholder(LAUNCH_CHANGELOG.replace(/\r?\n/gu, "\r\n"), "1.0.0", "2026-10-20")
  assert.match(crlf.changelog, /\r\n## v1\.0\.0 — 2026-10-20\r\n/u)
})
