import { slugifyCodevalancheAssistantHeading } from "./chatMessageMarkdownStructure.ts"

/**
 * WHERE A LONG ANSWER CAN BE CUT INTO PIECES THAT RENDER ON THEIR OWN.
 *
 * `ReactMarkdown` parses and renders the whole text it is given. While an
 * answer streams, that is the whole answer again for every new chunk: a 30 KB
 * answer costs ~40 ms per update (scripts/perf-23n/bench-markdown.mts), so
 * the composer and scrolling stutter more the longer the answer gets.
 *
 * The answer is cut at blank lines where nothing before the cut can change
 * what comes after it, and the reverse. Each piece is rendered by its own
 * memoized renderer, so a new chunk re-renders only the last piece. A cut is
 * made only where the pieces render to EXACTLY the markup the whole text
 * renders to (with the `\n` that separates top-level blocks put back between
 * them); tests/chat/perf-23n-markdown-pieces.test.mts checks that on every
 * prefix of a corpus of answers. Whenever a text has something that reaches
 * across blocks, the answer stays one piece:
 * - footnotes and link reference definitions (`[^1]`, `[id]: url`);
 * - raw HTML (`<details>` pairs across blocks);
 * - headings whose anchors could collide (the anchor counter is per answer),
 *   and underlined (setext) headings;
 * - Windows line ends.
 * Math and run-written transcripts are kept whole by the caller.
 *
 * Pieces never move once cut: a cut depends only on the text before it and
 * the complete line after it, so as the answer grows the earlier pieces keep
 * their text and their memo.
 */

/** Below this the whole answer is one piece: the cost is already small. */
const MIN_PIECE_CHARS = 1_500

/** A fence line, behind any container markers: indentation, `>`, `- `, `1. `. */
const FENCE_LINE = /^((?:[ \t]*(?:>|[-+*](?=[ \t])|\d{1,9}[.)](?=[ \t])))*[ \t]*)(`{3,}|~{3,})(.*)$/u
const LIST_START = /^(?:[-+*]|\d{1,9}[.)])(?:[ \t]|$)/u
/** Container markers a heading or an underline can sit behind (`> `, `- `, `1. `). */
const CONTAINERS = "(?:[ \\t]*(?:>|[-+*]|\\d{1,9}[.)]))*[ \\t]*"
const ANY_HEADING = new RegExp(`^${CONTAINERS}#{1,6}(?:[ \\t]+(.*?))?(?:[ \\t]+#+)?[ \\t]*$`, "u")
const ANY_SETEXT_UNDERLINE = new RegExp(`^${CONTAINERS}(?:=+|-+)[ \\t]*$`, "u")
/** Footnotes, reference definitions and raw HTML, read on lines outside fenced code. */
const CROSS_BLOCK_SYNTAX = /\[\^|\]:|<\/?[A-Za-z][A-Za-z0-9-]*(?=[\s/>]|$)|<!|<\?/u
const HEADING_INLINE_SYNTAX = /[`*_~[\]<>&\\!]/u

export function splitCodevalancheAssistantMarkdownPieces(markdown: string, minPieceChars = MIN_PIECE_CHARS): string[] {
  if (markdown.length < minPieceChars * 2 || markdown.includes("\r")) return [markdown]
  const pieces: string[] = []
  const slugs = new Set<string>()
  let pieceStart = 0
  // `nested`: opened behind indentation or a container marker. Whether a
  // later unindented line closes it depends on list widths this scan does
  // not track, so such a line keeps the answer whole instead.
  let fence: { char: string; length: number; nested: boolean } | null = null
  let previousBlank = true
  let lineStart = 0
  while (lineStart < markdown.length) {
    const newline = markdown.indexOf("\n", lineStart)
    const complete = newline >= 0
    const line = markdown.slice(lineStart, complete ? newline : markdown.length)
    const blank = line.trim() === ""
    const fenceLine = FENCE_LINE.exec(line)
    if (fence) {
      // A top-level fence closes only on a closer indented 0-3 spaces; behind a
      // marker (`- ~~~`) that line is code.
      const closes = fenceLine && (fence.nested || /^ {0,3}$/u.test(fenceLine[1]!)) && fenceLine[2]![0] === fence.char && fenceLine[2]!.length >= fence.length && !fenceLine[3]!.trim()
      if (fence.nested && !blank && !/^[ \t]/u.test(line) && (!closes || fenceLine[1] === "")) return [markdown]
      if (closes) fence = null
    } else {
      // A cut sits before a complete, non-indented line that follows a blank
      // line and does not continue a list or a quote.
      if (complete && previousBlank && !blank && lineStart > 0 && !/^[ \t]/u.test(line)
        && !LIST_START.test(line) && !line.startsWith(">")
        && lineStart - pieceStart >= minPieceChars) {
        pieces.push(markdown.slice(pieceStart, lineStart))
        pieceStart = lineStart
      }
      if (fenceLine && !(fenceLine[2]![0] === "`" && fenceLine[3]!.includes("`"))) {
        fence = { char: fenceLine[2]![0]!, length: fenceLine[2]!.length, nested: fenceLine[1] !== "" }
      } else {
        if (CROSS_BLOCK_SYNTAX.test(line)) return [markdown]
        if (!blank && !previousBlank && ANY_SETEXT_UNDERLINE.test(line)) return [markdown]
        const heading = ANY_HEADING.exec(line)
        if (heading) {
          const text = heading[1] ?? ""
          if (HEADING_INLINE_SYNTAX.test(text)) return [markdown]
          const slug = slugifyCodevalancheAssistantHeading(text)
          if (slugs.has(slug)) return [markdown]
          slugs.add(slug)
        }
      }
    }
    previousBlank = blank
    lineStart = complete ? newline + 1 : markdown.length
  }
  pieces.push(markdown.slice(pieceStart))
  return pieces
}
