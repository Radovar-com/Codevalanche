/**
 * F08: long notes of the project's memory index go to a document of their theme, and a short line stays in the index.
 * Nothing is written here and no word is invented: the document gets the note exactly as it is, the line is its own start.
 */
type MemoryMoveNote = { /** Its first and last line in the index. */ from: number; to: number; text: string; short: string; file: string; theme: string | null }

/** A note longer than this is worth its own place; the index block an agent starts with holds 4 KiB in all. */
const LONG_NOTE_BYTES = 600
const SHORT_LINE_CHARS = 160
/** Files the app keeps itself, by their own rules. */
const KEPT_BY_THE_APP = new Set(["memory", "rules", "rules-archive", "lessons", "checks", "goal", "decisions", "agents-log", "agents-notes"])
const HEADING = /^#{1,6}\s+(.+?)\s*#*\s*$/u

const bytes = (text: string) => new TextEncoder().encode(text).byteLength
const lineEnd = (text: string) => text.includes("\r\n") ? "\r\n" : "\n"

function fileOf(theme: string | null): string {
  const stem = (theme ?? "notes").normalize("NFC").toLowerCase().replace(/[^\p{L}\p{N}]+/gu, "-").replace(/^-+|-+$/gu, "").slice(0, 60).replace(/-+$/u, "") || "notes"
  return `${KEPT_BY_THE_APP.has(stem) ? `${stem}-notes` : stem}.md`
}

function shortLine(first: string, file: string): string {
  let line = first.trimEnd()
  const chars = [...line]
  if (chars.length > SHORT_LINE_CHARS) {
    const cut = chars.slice(0, SHORT_LINE_CHARS).join(""), space = cut.lastIndexOf(" ")
    line = `${space > SHORT_LINE_CHARS / 2 ? cut.slice(0, space) : cut}…`
  }
  return `${line} → ${file}`
}

/** The long notes of an index, in its order. A note is one entry as the engine reads it: a line and its indented ones. */
export function proposeMemoryMove(index: string): MemoryMoveNote[] {
  const lines = index.split(/\r?\n/u), notes: MemoryMoveNote[] = []
  let theme: string | null = null
  for (let at = 0; at < lines.length; at++) {
    const line = lines[at]!, heading = HEADING.exec(line)
    if (heading) { theme = heading[1]!; continue }
    if (!line.trim() || /^\s/u.test(line)) continue
    let to = at
    while (to + 1 < lines.length && /^\s+\S/u.test(lines[to + 1]!)) to++
    const text = lines.slice(at, to + 1).join("\n")
    if (bytes(text) > LONG_NOTE_BYTES) {
      const file = fileOf(theme)
      notes.push({ from: at, to, text, short: shortLine(line, file), file, theme })
    }
    at = to
  }
  return notes
}

/** The index with the short lines in place of the notes moved; every other line stays as it was. */
export function indexAfterMove(index: string, moved: readonly MemoryMoveNote[]): string {
  const lines = index.split(/\r?\n/u)
  for (const note of [...moved].sort((a, b) => b.from - a.from)) lines.splice(note.from, note.to - note.from + 1, note.short)
  return lines.join(lineEnd(index))
}

/** A document with the notes added; one it already holds is not added again, so a move can be repeated. */
export function documentWithNotes(existing: string | null, notes: readonly MemoryMoveNote[]): string {
  const end = lineEnd(existing ?? "")
  let text = existing ?? (notes[0]?.theme ? `# ${notes[0].theme}\n` : "")
  for (const note of notes) {
    if (text.replaceAll("\r\n", "\n").includes(note.text.trimEnd())) continue
    text = `${text.trimEnd()}${text.trim() ? end + end : ""}${note.text.replaceAll("\n", end)}${end}`
  }
  return text
}
