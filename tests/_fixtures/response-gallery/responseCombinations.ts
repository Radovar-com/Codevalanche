/**
 * THE RESPONSE COMBINATIONS: the gallery's building blocks, combined.
 *
 * The gallery (`responseGalleryCatalog.ts`) holds one hand-written answer per
 * kind of response. Real answers mix them: a table inside a list item, a
 * formula in a footnote, a fence the stream has not closed yet. This module
 * takes every building block and combines it, deterministically:
 *
 *   single     every block alone
 *   pair       every ordered pair of family representatives (a table and a
 *              list behave alike whichever table or list it is), plus the
 *              families whose repetition changes the parse (two lists merge,
 *              two footnotes need two labels)
 *   nest       every block in a list item, a blockquote and a footnote
 *              definition; every inline block in a table cell and a heading;
 *              every family representative in a list item in a blockquote
 *   triple     a fixed-seed sample of three distinct blocks
 *   long       a 400-line fence, a 60-row table, a 10-column table, a
 *              5,000-character paragraph, a 400-character token, a path in a
 *              heading, formulas too wide for a phone
 *   crlf       every block with Windows line endings
 *   tight      a sentence followed on the very next line by a block that may
 *              interrupt a paragraph (how models often write)
 *   streaming  a block cut where the stream may stop: an open fence, an open
 *              `$$`, half a table row, half a link ... rendered as streaming
 *   real       48 answers the Claude Code and Codex CLIs actually wrote to the
 *              same 24 questions (`real-answers/`)
 *
 * Each case carries what a correct rendering looks like (`expect`): which
 * syntax may legitimately stay visible (only a streaming cut's own markers),
 * which heading levels the source declares, which elements must exist where
 * a leftover would not be visible as text (a list that did not nest), and
 * which lines the source itself puts in code (an answer drawn whole as a code
 * block hides its markers from the prose scan).
 * The text is Romanian with its diacritics, like the gallery's.
 *
 * The runner is `tests/components/codevalanche-assistant-response-combinations-mounted.test.mts`.
 */
import fs from "node:fs"
import path from "node:path"

import { readMarkdownCodeLines, type ResponseRenderingExpectation, type ResponseSyntaxResidueKind } from "../../_helpers/responseRenderingResidue.ts"
import { RESPONSE_GALLERY_ARABIC, RESPONSE_GALLERY_CHINESE, RESPONSE_GALLERY_EMOJI } from "./responseGalleryCatalog.ts"
import { RESPONSE_GALLERY_DATA_URI } from "./responseGalleryImages.ts"

export type ResponseCombinationFamily =
  | "heading" | "text" | "list" | "task" | "quote" | "alert" | "table" | "code" | "terminal"
  | "math-inline" | "math-display" | "link" | "media" | "footnote" | "rule" | "html" | "visual"

export type ResponseCombinationContext = "list-item" | "quote" | "footnote" | "table-cell" | "heading"

export type ResponseCombinator = "single" | "pair" | "nest" | "triple" | "long" | "crlf" | "tight" | "streaming" | "real"

export type ResponseCombinationBlock = {
  id: string
  /** Blocks of one family combine alike; the family's first block represents it in pairs. */
  family: ResponseCombinationFamily
  /** The gallery category (`RESPONSE_GALLERY_CATEGORIES[].id`) this block's syntax belongs to. */
  category: string
  /** One line of inline content: it fits in a heading and in a table cell. */
  inline: boolean
  /** The markdown. `n` keeps labels unique when a case holds the block twice. */
  markdown: (n: number) => string
  /** What this block's own syntax leaves behind when it is not rendered. */
  owns: readonly ResponseSyntaxResidueKind[]
  /** Inline markers inside it (a code span in a table cell): visible only when a stream cuts them. */
  contains?: readonly ResponseSyntaxResidueKind[]
  headingLevels?: readonly number[]
  /** Elements a correct rendering has where a failure would not show as text. */
  structure?: readonly string[]
}

export type ResponseCombinationCase = {
  id: string
  combinator: ResponseCombinator
  /** The blocks, in the order they appear. */
  blocks: readonly string[]
  /** The containers the (last) block sits in, outermost first. */
  contexts: readonly ResponseCombinationContext[]
  /** The gallery category a render failure (overflow, exception) of this case is filed under. */
  category: string
  markdown: string
  streaming: boolean
  expect: ResponseRenderingExpectation
}

/** The generator must stay in this range; the runner asserts it. */
export const RESPONSE_COMBINATION_CASE_BOUNDS = { min: 300, max: 700 } as const

const ESC = String.fromCharCode(27)

export const RESPONSE_COMBINATION_BLOCKS: readonly ResponseCombinationBlock[] = [
  {
    id: "headings",
    family: "heading",
    category: "headings",
    inline: false,
    markdown: () => ["# Raport săptămânal", "", "## Ce s-a schimbat", "", "### Detalii tehnice", "", "#### Riscuri rămase"].join("\n"),
    owns: ["raw-heading-marker"],
    headingLevels: [1, 2, 3, 4],
  },
  {
    id: "inline-styles",
    family: "text",
    category: "inline-formatting",
    inline: true,
    markdown: () => "Textul poate fi **îngroșat**, *cursiv*, _tot cursiv_, ***ambele***, ~~tăiat~~ sau `cod inline`.",
    owns: ["raw-strong", "raw-emphasis", "raw-strike", "raw-backtick"],
  },
  {
    id: "inline-html",
    family: "text",
    category: "inline-html",
    inline: true,
    markdown: () => "Apasă <kbd>Ctrl</kbd> + <kbd>C</kbd>; apa este H<sub>2</sub>O, pătratul x<sup>2</sup>, primul rând<br>al doilea rând.",
    owns: ["raw-html-tag"],
  },
  {
    id: "emoji",
    family: "text",
    category: "scripts-emoji",
    inline: true,
    markdown: () => `Emoji: ${RESPONSE_GALLERY_EMOJI}`,
    owns: ["replacement-character"],
  },
  {
    id: "cjk",
    family: "text",
    category: "scripts-emoji",
    inline: true,
    markdown: () => `中文：${RESPONSE_GALLERY_CHINESE} 日本語：素早い茶色の狐が怠惰な犬を飛び越える。한국어: 빠른 갈색 여우가 게으른 개를 뛰어넘는다.`,
    owns: ["replacement-character"],
  },
  {
    id: "rtl",
    family: "text",
    category: "scripts-emoji",
    inline: true,
    markdown: () => `${RESPONSE_GALLERY_ARABIC} שלום עולם, זהו טקסט לדוגמה שנכתב מימין לשמאל.`,
    owns: ["replacement-character"],
  },
  {
    id: "nested-list",
    family: "list",
    category: "lists",
    inline: false,
    markdown: () => ["- Nivelul unu: aplicația", "  - Nivelul doi: modulul de plăți", "    1. Nivelul trei: validarea cardului", "    2. Nivelul trei: confirmarea plății", "- Nivelul unu: documentația"].join("\n"),
    owns: [],
    structure: ["ul > li > ul, ul > li > ol"],
  },
  {
    id: "ordered-list",
    family: "list",
    category: "lists",
    inline: false,
    markdown: () => ["1. Clonează depozitul.", "2. Rulează `npm install`.", "3. Pornește serverul."].join("\n"),
    owns: [],
    contains: ["raw-backtick"],
    // The footnotes section is an `ol` of its own.
    structure: [":not([data-footnotes]) > ol"],
  },
  {
    id: "unordered-list",
    family: "list",
    category: "lists",
    inline: false,
    markdown: () => ["- Interfața", "- Serverul", "- Baza de date"].join("\n"),
    owns: [],
    structure: ["ul"],
  },
  {
    id: "task-list",
    family: "task",
    category: "lists",
    inline: false,
    markdown: () => ["- [x] Teste unitare trecute", "- [x] Revizuire de cod făcută", "- [ ] Documentație actualizată"].join("\n"),
    owns: ["raw-task"],
  },
  {
    id: "blockquote",
    family: "quote",
    category: "quotes-rules-footnotes",
    inline: false,
    markdown: () => ["> Un citat simplu: „Calitatea nu este un act, ci un obicei.”", ">", "> > Un citat imbricat: „De acord, dar măsurăm întâi.”"].join("\n"),
    owns: ["raw-quote-marker"],
  },
  {
    id: "alert-note",
    family: "alert",
    category: "github-alerts",
    inline: false,
    markdown: () => ["> [!NOTE]", "> Informație utilă pe care merită s-o știi."].join("\n"),
    owns: ["raw-alert", "raw-quote-marker"],
  },
  {
    id: "alert-warning",
    family: "alert",
    category: "github-alerts",
    inline: false,
    markdown: () => ["> [!WARNING]", "> Ștergerea tabelei este ireversibilă."].join("\n"),
    owns: ["raw-alert", "raw-quote-marker"],
  },
  {
    id: "table",
    family: "table",
    category: "tables",
    inline: false,
    markdown: () => [
      "| Funcție | Apel | Durată |",
      "| :--- | :---: | ---: |",
      "| Autentificare | `auth.login(user)` | 120 ms |",
      "| Căutare | **rapidă** | 45 ms |",
    ].join("\n"),
    owns: ["raw-table"],
    contains: ["raw-backtick", "raw-strong"],
  },
  {
    id: "code-ts",
    family: "code",
    category: "code-languages",
    inline: false,
    markdown: () => [
      "```ts",
      "// Calculează totalul coșului",
      "export function total(produse: { pret: number }[]): number {",
      "  return produse.reduce((suma, p) => suma + p.pret, 0)",
      "}",
      "```",
    ].join("\n"),
    owns: ["raw-fence"],
  },
  {
    id: "code-plain",
    family: "code",
    category: "code-languages",
    inline: false,
    markdown: () => ["```", "Eroare: conexiunea a expirat după 30 s", "    la Socket.connect (net.js:1141:16)", "```"].join("\n"),
    owns: ["raw-fence"],
  },
  {
    id: "code-diff",
    family: "code",
    category: "code-diff",
    inline: false,
    markdown: () => [
      "```diff",
      "--- a/src/config.ts",
      "+++ b/src/config.ts",
      "@@ -1,3 +1,3 @@",
      " export const config = {",
      "-  port: 3000,",
      "+  port: Number(process.env.PORT ?? 3000),",
      " }",
      "```",
    ].join("\n"),
    owns: ["raw-fence"],
  },
  {
    id: "mermaid",
    family: "code",
    category: "visual-mermaid",
    inline: false,
    markdown: () => ["```mermaid", "flowchart LR", "  A[Cerere] --> B{Validă?}", "  B -- Da --> C[Procesează]", "  B -- Nu --> D[Respinge]", "```"].join("\n"),
    owns: ["raw-fence"],
  },
  {
    id: "code-ansi",
    family: "terminal",
    category: "terminal-ansi",
    inline: false,
    markdown: () => [
      "```console",
      "$ npm test",
      `${ESC}[32m✓${ESC}[0m configurare › citește portul implicit (3 ms)`,
      `${ESC}[31m✗${ESC}[0m configurare › respinge porturi invalide (5 ms)`,
      `${ESC}[1mTeste:${ESC}[0m 1 eșuat, 11 trecute, 12 total`,
      "```",
    ].join("\n"),
    owns: ["raw-fence", "raw-ansi"],
  },
  {
    id: "math-inline",
    family: "math-inline",
    category: "latex",
    inline: true,
    markdown: () => "Formula lui Einstein este $E = mc^2$, aria cercului $A = \\pi r^2$, iar teorema spune \\(a^2 + b^2 = c^2\\).",
    owns: ["raw-math-delimiter", "raw-tex-command"],
  },
  {
    id: "math-display-dollars",
    family: "math-display",
    category: "latex",
    inline: false,
    markdown: () => ["$$", "\\int_0^1 x^2 \\, dx = \\frac{1}{3}", "$$"].join("\n"),
    owns: ["raw-math-delimiter", "raw-tex-command"],
  },
  {
    id: "math-display-brackets",
    family: "math-display",
    category: "latex",
    inline: false,
    markdown: () => ["\\[", "\\sum_{k=1}^{n} k = \\frac{n(n+1)}{2}", "\\]"].join("\n"),
    owns: ["raw-math-delimiter", "raw-tex-command"],
  },
  {
    id: "link-autolink",
    family: "link",
    category: "links-file-refs",
    inline: true,
    markdown: () => "Autolink-ul <https://example.org/ghid> și adresa simplă https://www.exemplu.ro/pagina?id=42&lang=ro.",
    owns: ["raw-link"],
    structure: ["a[href^=\"https://example.org/ghid\"]", "a[href^=\"https://www.exemplu.ro/pagina\"]"],
  },
  {
    id: "link-plain",
    family: "link",
    category: "links-file-refs",
    inline: true,
    markdown: () => "Vezi [documentația oficială](https://example.com/docs/ghid-de-instalare) pentru detalii.",
    owns: ["raw-link"],
  },
  {
    id: "link-github",
    family: "link",
    category: "links-file-refs",
    inline: true,
    markdown: () => "Pull request-ul [vercel/next.js#123](https://github.com/vercel/next.js/pull/123) a fost aprobat.",
    owns: ["raw-link"],
  },
  {
    id: "link-figma",
    family: "link",
    category: "links-file-refs",
    inline: true,
    markdown: () => "Machetele sunt în [Figma](https://www.figma.com/design/AbC123/Studio?node-id=1-2).",
    owns: ["raw-link"],
  },
  {
    id: "image-remote",
    family: "media",
    category: "image-external",
    inline: true,
    markdown: () => "Graficul: ![Grafic vânzări trimestriale](https://upload.example.org/grafic-vanzari.png)",
    owns: ["raw-image"],
  },
  {
    id: "image-data",
    family: "media",
    category: "image-data-uri",
    inline: true,
    markdown: () => `Pictograma: ![Pătrat roșu în carouri](${RESPONSE_GALLERY_DATA_URI})`,
    owns: ["raw-image"],
  },
  {
    id: "link-youtube",
    family: "media",
    category: "youtube-links",
    inline: true,
    markdown: () => "Tutorialul complet: https://www.youtube.com/watch?v=dQw4w9WgXcQ",
    owns: ["raw-link"],
    structure: ["a[href*=\"youtube.com/watch\"]"],
  },
  {
    id: "footnote",
    family: "footnote",
    category: "quotes-rules-footnotes",
    inline: false,
    markdown: (n) => [`Afirmația are o sursă[^s${n}].`, "", `[^s${n}]: Raportul intern din 12 octombrie 2026.`].join("\n"),
    owns: ["raw-footnote"],
  },
  {
    id: "rule",
    family: "rule",
    category: "quotes-rules-footnotes",
    inline: false,
    markdown: () => ["Înainte de linie.", "", "---", "", "După linie."].join("\n"),
    owns: ["raw-rule"],
  },
  {
    id: "details",
    family: "html",
    category: "inline-html",
    inline: false,
    markdown: () => ["<details>", "<summary>Detalii de implementare</summary>", "", "Conținutul ascuns: pașii de migrare.", "", "</details>"].join("\n"),
    owns: ["raw-html-tag"],
  },
  {
    id: "svg-fence",
    family: "visual",
    category: "visual-svg",
    inline: false,
    markdown: () => [
      "```svg",
      "<svg xmlns=\"http://www.w3.org/2000/svg\" viewBox=\"0 0 320 160\" width=\"320\" height=\"160\" role=\"img\" aria-label=\"Vânzări pe regiuni\">",
      "  <rect x=\"0\" y=\"0\" width=\"320\" height=\"160\" fill=\"#f8fafc\"/>",
      "  <rect x=\"20\" y=\"60\" width=\"50\" height=\"90\" fill=\"#0ea5e9\"/>",
      "  <rect x=\"95\" y=\"30\" width=\"50\" height=\"120\" fill=\"#22c55e\"/>",
      "  <text x=\"160\" y=\"20\" text-anchor=\"middle\" font-size=\"14\" fill=\"#0f172a\">Vânzări pe regiuni</text>",
      "</svg>",
      "```",
    ].join("\n"),
    owns: ["raw-fence"],
    contains: ["raw-html-tag"],
  },
]

const BLOCKS_BY_ID = new Map(RESPONSE_COMBINATION_BLOCKS.map((entry) => [entry.id, entry]))

export function readResponseCombinationBlock(id: string): ResponseCombinationBlock {
  const found = BLOCKS_BY_ID.get(id)
  if (!found) throw new Error(`unknown response combination block ${id}`)
  return found
}

/** The first block of each family, in declaration order. */
export const RESPONSE_COMBINATION_FAMILY_REPRESENTATIVES: readonly ResponseCombinationBlock[] = RESPONSE_COMBINATION_BLOCKS
  .filter((entry, index, all) => all.findIndex((other) => other.family === entry.family) === index)

/** Families whose block written twice in a row parses differently from once. */
const REPEATING_FAMILIES: ReadonlySet<ResponseCombinationFamily> = new Set(["list", "table", "footnote", "quote", "code"])

function indent(markdown: string, spaces: number): string {
  const pad = " ".repeat(spaces)
  return markdown.split("\n").map((line) => line ? `${pad}${line}` : line).join("\n")
}

/** `markdown` inside one container. A block in a list item or a footnote follows a sentence, as models write it. */
function wrap(context: ResponseCombinationContext, inner: ResponseCombinationBlock, markdown: string, n: number): string {
  switch (context) {
    case "list-item":
      return inner.inline ? `- ${markdown}` : `- Elementul listei:\n\n${indent(markdown, 2)}`
    case "quote":
      return markdown.split("\n").map((line) => line ? `> ${line}` : ">").join("\n")
    case "footnote":
      return inner.inline
        ? `Afirmație cu notă de subsol[^c${n}].\n\n[^c${n}]: ${markdown}`
        : `Afirmație cu notă de subsol[^c${n}].\n\n[^c${n}]: Nota conține:\n\n${indent(markdown, 4)}`
    case "table-cell":
      return `| Coloană | Conținut |\n| --- | --- |\n| celulă | ${markdown} |`
    case "heading":
      return `## ${markdown}`
  }
}

type CaseDraft = {
  id: string
  combinator: ResponseCombinator
  blocks: readonly ResponseCombinationBlock[]
  contexts?: readonly ResponseCombinationContext[]
  category?: string
  markdown: string
  /** The block a streaming cut stops in. */
  cut?: ResponseCombinationBlock
  /** Heading levels, when the markdown is not the blocks' own (a long case built from one). */
  levels?: readonly number[]
}

function finish(draft: CaseDraft): ResponseCombinationCase {
  const contexts = draft.contexts ?? []
  const whole = draft.blocks.filter((entry) => entry !== draft.cut)
  const levels = new Set(draft.levels ?? whole.flatMap((entry) => entry.headingLevels ?? []))
  if (contexts.includes("heading")) levels.add(2)
  return {
    id: draft.id,
    combinator: draft.combinator,
    blocks: draft.blocks.map((entry) => entry.id),
    contexts,
    category: draft.category ?? draft.blocks.at(-1)!.category,
    markdown: draft.markdown,
    streaming: Boolean(draft.cut),
    expect: {
      allowed: draft.cut ? [...new Set([...draft.cut.owns, ...(draft.cut.contains ?? [])])] : [],
      headingLevels: [...levels].sort(),
      structure: [...new Set(whole.flatMap((entry) => entry.structure ?? []))],
      codeLines: readMarkdownCodeLines(draft.markdown),
    },
  }
}

function singles(): CaseDraft[] {
  return RESPONSE_COMBINATION_BLOCKS.map((entry) => ({ id: `single:${entry.id}`, combinator: "single", blocks: [entry], markdown: entry.markdown(1) }))
}

function pairs(): CaseDraft[] {
  const drafts: CaseDraft[] = []
  for (const first of RESPONSE_COMBINATION_FAMILY_REPRESENTATIVES) {
    for (const second of RESPONSE_COMBINATION_FAMILY_REPRESENTATIVES) {
      if (first === second && !REPEATING_FAMILIES.has(first.family)) continue
      drafts.push({ id: `pair:${first.id}+${second.id}`, combinator: "pair", blocks: [first, second], markdown: `${first.markdown(1)}\n\n${second.markdown(2)}` })
    }
  }
  return drafts
}

function nested(): CaseDraft[] {
  const drafts: CaseDraft[] = []
  const nest = (contexts: readonly ResponseCombinationContext[], inner: ResponseCombinationBlock) => {
    const markdown = [...contexts].reverse().reduce((text, context) => wrap(context, inner, text, 1), inner.markdown(1))
    drafts.push({ id: `nest:${contexts.join(">")}>${inner.id}`, combinator: "nest", blocks: [inner], contexts, markdown })
  }
  for (const inner of RESPONSE_COMBINATION_BLOCKS) nest(["list-item"], inner)
  for (const inner of RESPONSE_COMBINATION_BLOCKS) nest(["quote"], inner)
  for (const inner of RESPONSE_COMBINATION_BLOCKS) if (inner.family !== "footnote") nest(["footnote"], inner)
  for (const inner of RESPONSE_COMBINATION_BLOCKS) if (inner.inline) nest(["table-cell"], inner)
  for (const inner of RESPONSE_COMBINATION_BLOCKS) if (inner.inline) nest(["heading"], inner)
  for (const inner of RESPONSE_COMBINATION_FAMILY_REPRESENTATIVES) nest(["quote", "list-item"], inner)
  return drafts
}

/** mulberry32: a tiny PRNG, so the triple sample is the same on every machine and every run. */
function seededRandom(seed: number): () => number {
  let state = seed >>> 0
  return () => {
    state = (state + 0x6d2b79f5) >>> 0
    let value = state
    value = Math.imul(value ^ (value >>> 15), value | 1)
    value ^= value + Math.imul(value ^ (value >>> 7), value | 61)
    return ((value ^ (value >>> 14)) >>> 0) / 4294967296
  }
}

const TRIPLE_SEED = 20261013
const TRIPLE_COUNT = 40

function triples(): CaseDraft[] {
  const random = seededRandom(TRIPLE_SEED)
  const pick = () => RESPONSE_COMBINATION_BLOCKS[Math.floor(random() * RESPONSE_COMBINATION_BLOCKS.length)]!
  const drafts = new Map<string, CaseDraft>()
  while (drafts.size < TRIPLE_COUNT) {
    const chosen = [pick(), pick(), pick()]
    if (new Set(chosen).size !== 3) continue
    const id = `triple:${chosen.map((entry) => entry.id).join("+")}`
    if (!drafts.has(id)) drafts.set(id, { id, combinator: "triple", blocks: chosen, markdown: chosen.map((entry, index) => entry.markdown(index + 1)).join("\n\n") })
  }
  return [...drafts.values()]
}

const LONG_SENTENCES = [
  "Echipa a analizat cu atenție fiecare componentă și a notat riscurile care pot apărea în următoarele săptămâni.",
  "Am comparat trei variante posibile și am ales-o pe cea care păstrează compatibilitatea fără costuri mari de întreținere.",
  "Măsurătorile din mediul de test arată un comportament **stabil** chiar și când numărul de utilizatori crește brusc.",
  "Rămân deschise câteva întrebări, iar răspunsurile depind de deciziile luate împreună cu clientul luna viitoare.",
  "Fiecare schimbare din `src/config.ts` este documentată în [jurnalul proiectului](https://example.com/jurnal).",
]

function longCases(): CaseDraft[] {
  const codeTs = readResponseCombinationBlock("code-ts")
  const table = readResponseCombinationBlock("table")
  const text = readResponseCombinationBlock("inline-styles")
  const code = ["```ts", ...Array.from({ length: 400 }, (_, index) =>
    `  { id: ${index + 1}, nume: "element-${String(index + 1).padStart(3, "0")}", activ: ${index % 3 !== 0} },`), "```"].join("\n")
  const rows = Array.from({ length: 60 }, (_, index) =>
    `| ${index + 1} | Produsul numărul ${index + 1} | ${(index * 7) % 100} buc. | ${(index * 13.5).toFixed(2)} lei | ${index % 2 ? "în stoc" : "**la comandă**"} |`)
  const tallTable = ["| Nr. | Produs | Stoc | Preț | Stare |", "| ---: | :--- | ---: | ---: | :---: |", ...rows].join("\n")
  const wideTable = [
    "| Cod | Produs | Categorie | Furnizor | Stoc | Preț | TVA | Reducere | Depozit | Observații |",
    "| --- | --- | --- | --- | --- | --- | --- | --- | --- | --- |",
    "| P-001 | Șurubelniță electrică | Unelte | Atelierul Mărășești | 145 | 189,90 lei | 19% | 5% | Helsinki-Nord | Livrare în 48 de ore |",
    "| P-002 | Ciocan pneumatic | Unelte grele | Țesătoria Industrială | 12 | 1.249,00 lei | 19% | 0% | Turku | Doar la comandă |",
  ].join("\n")
  let paragraph = ""
  for (let index = 0; paragraph.length < 5_000; index += 1) paragraph += `${paragraph ? " " : ""}${LONG_SENTENCES[index % LONG_SENTENCES.length]}`
  const token = "galerie0123456789".repeat(24).slice(0, 400)
  const polynomial = "P(x) = a_0 + a_1 x + a_2 x^2 + a_3 x^3 + a_4 x^4 + a_5 x^5 + a_6 x^6 + a_7 x^7 + a_8 x^8 + a_9 x^9 + a_{10} x^{10}"
  const mathDisplay = readResponseCombinationBlock("math-display-dollars")
  const mathInline = readResponseCombinationBlock("math-inline")
  return [
    { id: "long:code-400-lines", combinator: "long", blocks: [codeTs], category: "code-300-lines", markdown: `Fișierul complet:\n\n${code}` },
    { id: "long:table-60-rows", combinator: "long", blocks: [table], category: "tables", markdown: `Inventarul complet:\n\n${tallTable}` },
    { id: "long:table-10-columns", combinator: "long", blocks: [table], category: "tables", markdown: `Tabel lat:\n\n${wideTable}` },
    { id: "long:paragraph-5k", combinator: "long", blocks: [text], category: "long-answer", markdown: paragraph },
    { id: "long:token-400", combinator: "long", blocks: [text], category: "long-token", markdown: `Tokenul generat:\n\n${token}\n\nAcelași token în cod inline: \`${token}\`` },
    {
      id: "long:heading-path",
      combinator: "long",
      blocks: [readResponseCombinationBlock("headings")],
      category: "long-token",
      levels: [2],
      markdown: "## Modificări în app/studio/_components/codevalancheStudioAssistantMarkdownImagePolicyForProducedFiles.tsx\n\nFișierul a fost rescris.",
    },
    { id: "long:formula-display-wide", combinator: "long", blocks: [mathDisplay], category: "latex", markdown: `Polinomul complet:\n\n$$\n${polynomial}\n$$` },
    { id: "long:formula-inline-wide", combinator: "long", blocks: [mathInline], category: "latex", markdown: `Polinomul $${polynomial}$ are unsprezece coeficienți.` },
  ]
}

/** A paragraph after the block, so a one-line block has a line ending too, and the block's last line ends in one. */
function crlfCases(): CaseDraft[] {
  return RESPONSE_COMBINATION_BLOCKS.map((entry) => ({
    id: `crlf:${entry.id}`,
    combinator: "crlf",
    blocks: [entry],
    markdown: `${entry.markdown(1)}\n\nUltimul paragraf, după bloc.`.replace(/\n/gu, "\r\n"),
  }))
}

/** Blocks CommonMark/GFM let interrupt a paragraph: no blank line before them. */
const TIGHT_BLOCKS = [
  "table", "ordered-list", "unordered-list", "task-list", "code-ts", "headings", "blockquote", "alert-note",
  "math-display-dollars", "math-display-brackets", "details",
]

function tightCases(): CaseDraft[] {
  return TIGHT_BLOCKS.map((id) => {
    const entry = readResponseCombinationBlock(id)
    return { id: `tight:${id}`, combinator: "tight", blocks: [entry], markdown: `Rezultatele sunt mai jos:\n${entry.markdown(1)}` }
  })
}

type StreamCut = { block: string; at: string; contexts?: readonly ResponseCombinationContext[]; cut: (markdown: string) => string }

const cutAfter = (marker: string) => (markdown: string) => {
  const index = markdown.indexOf(marker)
  if (index < 0) throw new Error(`streaming cut marker not found: ${marker}`)
  return markdown.slice(0, index + marker.length)
}
const dropLast = (characters: number) => (markdown: string) => markdown.slice(0, -characters)

const STREAM_CUTS: readonly StreamCut[] = [
  { block: "code-ts", at: "opener", cut: cutAfter("```ts") },
  { block: "code-ts", at: "body", cut: cutAfter("number {") },
  { block: "code-ts", at: "closing-ticks", cut: dropLast(1) },
  { block: "mermaid", at: "body", cut: cutAfter("B{Validă?}") },
  { block: "svg-fence", at: "body", cut: cutAfter("fill=\"#0ea5e9\"/>") },
  { block: "code-ansi", at: "line", cut: cutAfter("(3 ms)") },
  { block: "code-ansi", at: "mid-escape", cut: cutAfter(`${ESC}[3`) },
  { block: "math-display-dollars", at: "opened", cut: cutAfter("x^2 \\, dx") },
  { block: "math-display-brackets", at: "opened", cut: cutAfter("\\sum_{k=1}^{n}") },
  { block: "math-inline", at: "formula", cut: cutAfter("$E = mc") },
  { block: "table", at: "header", cut: cutAfter("| Durată |") },
  { block: "table", at: "delimiter", cut: cutAfter("| :--- | :-") },
  { block: "table", at: "half-row", cut: cutAfter("| `auth.lo") },
  { block: "link-plain", at: "text", cut: cutAfter("[documentația ofic") },
  { block: "link-plain", at: "url", cut: cutAfter("(https://example.com/do") },
  { block: "link-autolink", at: "angle", cut: cutAfter("<https://example.org/gh") },
  { block: "image-remote", at: "url", cut: cutAfter("(https://upload.example.org/gra") },
  { block: "inline-styles", at: "bold", cut: cutAfter("**îngro") },
  { block: "inline-styles", at: "code-span", cut: cutAfter("`cod inl") },
  { block: "footnote", at: "reference", cut: cutAfter("sursă[^s") },
  { block: "footnote", at: "definition", cut: cutAfter("]: Raportul int") },
  { block: "details", at: "summary", cut: cutAfter("<summary>Detalii de impl") },
  { block: "alert-note", at: "marker", cut: cutAfter("> [!NO") },
  { block: "inline-html", at: "kbd", cut: cutAfter("<kbd>Ct") },
  { block: "code-ts", at: "body", contexts: ["list-item"], cut: cutAfter("number {") },
  { block: "table", at: "half-row", contexts: ["quote"], cut: cutAfter("| `auth.lo") },
  { block: "math-display-dollars", at: "opened", contexts: ["list-item"], cut: cutAfter("x^2 \\, dx") },
]

function streamingCases(): CaseDraft[] {
  return STREAM_CUTS.map((spec) => {
    const entry = readResponseCombinationBlock(spec.block)
    const contexts = spec.contexts ?? []
    const whole = [...contexts].reverse().reduce((text, context) => wrap(context, entry, text, 1), entry.markdown(1))
    const where = contexts.length ? `${contexts.join(">")}>` : ""
    return {
      id: `stream:${where}${entry.id}@${spec.at}`,
      combinator: "streaming",
      blocks: [entry],
      contexts,
      markdown: `Lucrez la răspuns:\n\n${spec.cut(whole)}`,
      cut: entry,
    }
  })
}

/**
 * Real answers (net 3, 13 Oct 2026): the same 24 questions put to the Claude
 * Code CLI and the Codex CLI, tools off, saved verbatim (`real-answers/`), with
 * only the asker's home path replaced. The generator writes the shapes it knows;
 * these are the shapes the models actually write.
 */
const REAL_ANSWER_DIRECTORY = path.join(import.meta.dirname, "real-answers")
const REAL_ANSWER_CATEGORIES: Readonly<Record<string, string>> = {
  "01-compare-table": "tables",
  "02-install-guide": "lists",
  "03-math": "latex",
  "04-mermaid": "visual-mermaid",
  "05-alerts": "github-alerts",
  "06-footnotes": "quotes-rules-footnotes",
  "07-long-code": "code-languages",
  "08-diff": "code-diff",
  "09-terminal": "terminal-ansi",
  "10-config": "code-languages",
  "11-checklist": "lists",
  "12-headings-toc": "headings",
  "13-links": "links-file-refs",
  "14-inline-html": "inline-html",
  "15-romanian": "mixed-report",
  "16-nested-quote": "quotes-rules-footnotes",
  "17-sql": "tables",
  "18-regex": "inline-formatting",
  "19-csv-json": "tables",
  "20-mixed-scripts": "scripts-emoji",
  "21-overflow": "long-token",
  "22-ascii-art": "code-languages",
  "23-python-plot": "code-languages",
  "24-everything": "mixed-report",
}

/**
 * Syntax a real answer shows ON PURPOSE, reviewed one by one: the model wrote
 * the characters to be read, not rendered. Any other leftover in it still fails.
 */
const REAL_ANSWER_LITERAL_SYNTAX: Readonly<Record<string, readonly ResponseSyntaxResidueKind[]>> = {
  // "\_text\_ means italics": escaped underscores, drawn as "_text_" by design.
  "real:claude:18-regex": ["raw-emphasis"],
  // <kbd>Ctrl</kbd>+<kbd>`</kbd>: the backtick is the key's name.
  "real:claude:14-inline-html": ["raw-backtick"],
}

/** The ATX heading levels outside fenced code: what the answer declares. */
function readAtxHeadingLevels(markdown: string): number[] {
  const levels = new Set<number>()
  let fence: string | null = null
  for (const line of markdown.split("\n")) {
    const marker = /^ {0,3}(`{3,}|~{3,})/u.exec(line)?.[1]
    if (marker && (fence === null || (marker[0] === fence[0] && marker.length >= fence.length))) {
      fence = fence === null ? marker : null
      continue
    }
    const heading = fence === null ? /^ {0,3}(#{1,6})[ \t]/u.exec(line) : null
    if (heading) levels.add(heading[1]!.length)
  }
  return [...levels].sort()
}

function realAnswerCases(): ResponseCombinationCase[] {
  return ["claude", "codex"].flatMap((harness) => fs.readdirSync(path.join(REAL_ANSWER_DIRECTORY, harness))
    .filter((name) => name.endsWith(".md"))
    .sort()
    .map((name) => {
      const question = name.slice(0, -3)
      const category = REAL_ANSWER_CATEGORIES[question]
      if (!category) throw new Error(`real answer ${harness}/${name} has no gallery category`)
      // A checkout may hand the file back with CRLF; the answer itself came over a pipe with LF.
      const markdown = fs.readFileSync(path.join(REAL_ANSWER_DIRECTORY, harness, name), "utf8").replace(/\r\n/gu, "\n")
      const id = `real:${harness}:${question}`
      return {
        id,
        combinator: "real" as const,
        blocks: [],
        contexts: [],
        category,
        markdown,
        streaming: false,
        expect: {
          allowed: REAL_ANSWER_LITERAL_SYNTAX[id] ?? [],
          headingLevels: readAtxHeadingLevels(markdown),
          structure: [],
          codeLines: readMarkdownCodeLines(markdown),
        },
      }
    }))
}

function buildResponseCombinationCases(): readonly ResponseCombinationCase[] {
  const cases = [...[...singles(), ...pairs(), ...nested(), ...triples(), ...longCases(), ...crlfCases(), ...tightCases(), ...streamingCases()].map(finish), ...realAnswerCases()]
  const ids = new Set<string>()
  for (const entry of cases) {
    if (ids.has(entry.id)) throw new Error(`duplicate response combination case ${entry.id}`)
    ids.add(entry.id)
  }
  return cases
}

export const RESPONSE_COMBINATION_CASES: readonly ResponseCombinationCase[] = buildResponseCombinationCases()
