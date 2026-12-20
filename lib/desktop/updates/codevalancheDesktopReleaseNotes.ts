// Standardized, tolerant parser for desktop release notes. The updater carries a
// short markdown notes string (authored in CHANGELOG.md, embedded into latest.yml
// by electron-builder at publish time). This turns it into the exact structure the
// title-bar update hover card renders: an ordered list of sections, each with bullet
// items, and a per-item "warning" tone for the ⚠ callouts (e.g. "this version can't
// auto-update, download manually"). Kept pure + DOM-free so the whole contract is
// unit-tested in this repo's node harness (no jsdom).

import { getCodevalancheTimePresentation } from "../../localization/codevalancheLocalePresentationRef.ts"
import { formatCodevalancheDate } from "../../localization/codevalancheTimeFormat.ts"

export type CodevalancheDesktopReleaseNoteTone = "normal" | "warning"

export type CodevalancheDesktopReleaseNoteItem = {
  text: string
  tone: CodevalancheDesktopReleaseNoteTone
}

export type CodevalancheDesktopReleaseNoteSection = {
  title: string
  items: CodevalancheDesktopReleaseNoteItem[]
}

export type CodevalancheDesktopReleaseNotes = {
  // "v0.1.26 Release Notes" — always present so the card has a header even when the
  // notes body is empty.
  title: string
  // "July 8, 2026" — empty string when the date is missing/unparseable.
  dateLabel: string
  sections: CodevalancheDesktopReleaseNoteSection[]
  // True when no section carried any item (older release, or a provider that did not
  // ship notes) so the card can render a graceful fallback instead of an empty shell.
  isEmpty: boolean
}

// Bounds so a hostile / accidental giant notes string can never bloat the hover card.
const MAX_SECTIONS = 12
const MAX_ITEMS_PER_SECTION = 40
const MAX_ITEM_LENGTH = 400
const DEFAULT_SECTION_TITLE = "What's new"

// A leading warning marker on a bullet/paragraph promotes it to the ⚠ callout tone.
// Matches "⚠", "⚠️", ":warning:", "Warning:", "Important:", "Attention:" and a bare
// "! " lead-in. The marker itself is stripped — the card renders its own ⚠ affordance.
const WARNING_MARKER = /^(?:⚠️?|:warning:|!\s+|warning\s*[:-]|important\s*[:-]|attention\s*[:-])\s*/i

function normalizeVersionLabel(version: string): string {
  const trimmed = (version || "").trim()
  if (!trimmed) return "Update"
  return /^v/i.test(trimmed) ? trimmed : `v${trimmed}`
}

// ISO / "YYYY-MM-DD" -> a long-month date in the CURRENT interface language,
// matching the release-notes card header. Empty string when missing/unknown/
// unparseable so the caller hides the line.
//
// It used to be pinned to "en-US", which meant a Romanian interface still read
// "July 8, 2026" here. The presentation is read from the published localization
// snapshot rather than passed in, because this function is called from render
// paths that have no locale in scope; before the runtime answers it holds the
// shipped English default, so the previous output is unchanged.
export function formatCodevalancheDesktopReleaseNotesDate(value: string): string {
  const trimmed = (value || "").trim()
  if (!trimmed || trimmed.toLowerCase() === "unknown") return ""
  const timestamp = new Date(trimmed).getTime()
  if (!Number.isFinite(timestamp)) return ""
  return formatCodevalancheDate(new Date(timestamp), getCodevalancheTimePresentation(), {
    month: "long",
  })
}

// Flatten the common inline markdown a short notes line may carry down to plain text.
// The card is a compact hover surface — bold/italic/code/link syntax is noise there,
// but the human-readable text (including bare URLs) is preserved.
function stripInlineMarkdown(value: string): string {
  return value
    .replace(/\[([^\]]+)\]\((?:[^)]+)\)/g, "$1") // [text](url) -> text
    .replace(/\*\*([^*]+)\*\*/g, "$1") // **bold**
    .replace(/__([^_]+)__/g, "$1") // __bold__
    .replace(/\*([^*]+)\*/g, "$1") // *italic*
    .replace(/`([^`]+)`/g, "$1") // `code`
    .trim()
}

function isBoldOnlyHeading(line: string): string | null {
  const match = line.match(/^\*\*(.+?)\*\*:?$/) || line.match(/^__(.+?)__:?$/)
  return match ? match[1].trim() : null
}

/**
 * Parse a short markdown release-notes body into the card's render model.
 *
 * Recognized structure (all optional, order preserved):
 *  - `## …` / `### …`   → a new section (a leading `v1.2.3 …` / "Release notes"
 *                          heading is skipped — the version/date come from state).
 *  - `**New Features**` → a bold-only line also opens a section.
 *  - `- ` / `* ` / `1.` → a bullet item under the current section.
 *  - `> …`              → a warning callout item.
 *  - `⚠ …` lead-in      → promotes any bullet/paragraph to the warning tone.
 * Bullets that appear before any heading fall under a default "What's new" section.
 */
export function parseCodevalancheDesktopReleaseNotes(input: {
  notes: string
  version: string
  releaseDate?: string
}): CodevalancheDesktopReleaseNotes {
  const title = `${normalizeVersionLabel(input.version)} Release Notes`
  const dateLabel = formatCodevalancheDesktopReleaseNotesDate(input.releaseDate || "")
  const sections: CodevalancheDesktopReleaseNoteSection[] = []
  let current: CodevalancheDesktopReleaseNoteSection | null = null

  const openSection = (rawTitle: string) => {
    if (sections.length >= MAX_SECTIONS) {
      current = null
      return
    }
    const next: CodevalancheDesktopReleaseNoteSection = {
      title: stripInlineMarkdown(rawTitle) || DEFAULT_SECTION_TITLE,
      items: [],
    }
    sections.push(next)
    current = next
  }

  const addItem = (rawText: string, tone: CodevalancheDesktopReleaseNoteTone) => {
    const clean = stripInlineMarkdown(rawText).slice(0, MAX_ITEM_LENGTH).trim()
    if (!clean) return
    if (!current) openSection(DEFAULT_SECTION_TITLE)
    if (current && current.items.length < MAX_ITEMS_PER_SECTION) {
      current.items.push({ text: clean, tone })
    }
  }

  // A line's tone + text-without-marker, so "⚠ Foo" renders as "Foo" with warning tone.
  const readTone = (raw: string): { text: string; tone: CodevalancheDesktopReleaseNoteTone } => {
    if (WARNING_MARKER.test(raw)) {
      return { text: raw.replace(WARNING_MARKER, "").trim() || raw.trim(), tone: "warning" }
    }
    return { text: raw.trim(), tone: "normal" }
  }

  const lines = String(input.notes || "").replace(/\r\n?/g, "\n").split("\n")
  for (const line of lines) {
    const trimmed = line.trim()
    if (!trimmed) continue
    if (/^[-*_]{3,}$/.test(trimmed)) continue // horizontal rule

    const heading = trimmed.match(/^#{1,6}\s+(.*)$/)
    if (heading) {
      const headingText = stripInlineMarkdown(heading[1])
      // Skip the per-version title line — the card builds "vX Release Notes" itself.
      if (/^v?\d+\.\d/.test(headingText) || /^release\s+notes$/i.test(headingText)) continue
      openSection(headingText)
      continue
    }

    const boldHeading = isBoldOnlyHeading(trimmed)
    if (boldHeading) {
      openSection(boldHeading)
      continue
    }

    const blockquote = trimmed.match(/^>\s?(.*)$/)
    if (blockquote) {
      addItem(blockquote[1], "warning")
      continue
    }

    const bullet = trimmed.match(/^(?:[-*+•‣·]|\d+[.)])\s+(.*)$/)
    if (bullet) {
      const { text, tone } = readTone(bullet[1])
      addItem(text, tone)
      continue
    }

    // A bare paragraph line (no bullet): keep it, honoring a warning lead-in.
    const { text, tone } = readTone(trimmed)
    addItem(text, tone)
  }

  const populated = sections.filter((section) => section.items.length > 0)
  return { title, dateLabel, sections: populated, isEmpty: populated.length === 0 }
}
