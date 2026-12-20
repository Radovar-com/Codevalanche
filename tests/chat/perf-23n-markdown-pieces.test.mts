import assert from "node:assert/strict"
import test from "node:test"
import { createElement } from "react"
import { renderToStaticMarkup } from "react-dom/server"
import ReactMarkdown from "react-markdown"
import remarkGfm from "remark-gfm"
import { remarkCodevalancheAssistantProse } from "../../app/studio/_components/chatMessageMarkdownRemark.ts"
import { rehypeCodevalancheAssistantFootnoteLabel, remarkCodevalancheAssistantStructure } from "../../app/studio/_components/chatMessageMarkdownStructure.ts"
import { remarkCodevalancheAssistantFenceCompletion } from "../../app/studio/_components/codevalancheStudioAssistantVisualFence.ts"
import { splitCodevalancheAssistantMarkdownPieces } from "../../app/studio/_components/chatMessageMarkdownSegments.ts"
import { buildAnswer } from "../../scripts/perf-23n/bench-markdown.mts"

// The same plugin chain AssistantMarkdown gives ReactMarkdown.
function render(markdown: string, streaming: boolean): string {
  return renderToStaticMarkup(createElement(ReactMarkdown, {
    remarkPlugins: [
      remarkGfm,
      [remarkCodevalancheAssistantStructure, { anchorPrefix: "m-" }],
      [remarkCodevalancheAssistantProse, { workspaceId: "w", conversationId: "c" }],
      [remarkCodevalancheAssistantFenceCompletion, { streaming }],
    ],
    rehypePlugins: [[rehypeCodevalancheAssistantFootnoteLabel, { anchorPrefix: "m-" }]],
    remarkRehypeOptions: { clobberPrefix: "m-" },
  }, markdown))
}

/** What AssistantMarkdown puts on screen: earlier pieces settled, the last one live, `\n` between. */
function renderPieces(pieces: string[], streaming: boolean): string {
  return pieces.map((piece, index) => render(piece, streaming && index === pieces.length - 1)).join("\n")
}

function assertSame(markdown: string, minPieceChars: number, label: string) {
  const pieces = splitCodevalancheAssistantMarkdownPieces(markdown, minPieceChars)
  assert.equal(pieces.join(""), markdown, `${label}: pieces lose text`)
  if (pieces.length < 2) return 0
  for (const streaming of [true, false]) {
    assert.equal(renderPieces(pieces, streaming), render(markdown, streaming), `${label} streaming=${streaming}\n${JSON.stringify(pieces)}`)
  }
  return 1
}

// Blocks an answer is made of, including the ones that reach across blocks.
const BLOCKS = [
  "Paragraf simplu cu src/lib/a.ts și https://example.test/x.",
  "Al doilea rând\ncu continuare leneșă.",
  "## Titlu unu", "## Titlu doi", "### Titlu unu", "# **Gras**",
  "Titlu subliniat\n===", "Altul\n---", "---", "***",
  "- a\n- b", "- a\n\n- b", "1. unu\n2. doi", "3. trei", "- [ ] sarcină\n- [x] gata",
  "1. Rulează:\n   ```bash\n   npm i\n   ```", "- item\n  ```ts\n  const a = 1\n\nfoo\n  ```",
  "  ```\nindentat\n```", "```ts\nconst x = 1\n\n# nu e titlu\n```", "~~~~\ncod\n~~~",
  "```html\n<p>vizual</p>\n```", "```mermaid\ngraph TD; A-->B\n```", "```ts\nneînchis",
  "    cod indentat\n    încă", "> citat\n> continuă", "> [!NOTE]\n> alertă", "> - listă în citat",
  "| A | B |\n| - | - |\n| 1 | 2 |", "a | b\n--- | ---\nc | d",
  "Text cu nota[^1].", "[^1]: nota", "[ref]: https://example.test", "Folosește [ref].",
  "<details>\n<summary>Mai mult</summary>\n\nascuns\n</details>", "Tasta <kbd>Ctrl</kbd>.",
  "Entitate &amp; &#x219;.", "Linie cu două spații  \nrupere.", "\\# nu e titlu",
  "Lazy\ncontinuation\n- listă după", "Text\n\n\n\nTriplu gol", "",
  "- ## titlu în listă", "> # titlu în citat", "[eticheta\nlungă]: https://example.test", "<!-- comentariu -->",
  "Cale <C:\\Users\\dev\\a.ts> pe disc.", "Tip `Array<string>` inline.", "```ts\nconst a: Array<string> = []\n```",
  "10) zece\n11) unsprezece", "+ plus\n+ plus", "Paragraf\n    nu e cod (leneș)", "> citat\nleneș",
  "````\n```\ninterior\n```\n````", "- listă\n\n  paragraf în item\n\nafară", "> ```\n> cod în citat\n\nafară",
  "2. al doilea\n\n   ```\n   cod\n   ```\n\nDupă listă.", "| a |\n| - |\n\nDupă tabel.",
]

function random(seed: number) {
  let x = seed >>> 0
  return () => { x = (Math.imul(x, 1103515245) + 12345) >>> 0; return x >>> 8 }
}

test("an answer cut into pieces renders exactly like the whole answer, at every point of its stream", () => {
  const next = random(Number(process.env.PERF23N_SEED ?? 2311))
  let split = 0
  for (let doc = 0; doc < 600; doc += 1) {
    const count = 4 + (next() % 10)
    const blocks = Array.from({ length: count }, () => BLOCKS[next() % BLOCKS.length]!)
    const separators = blocks.map(() => ["\n\n", "\n\n", "\n", "\n\n\n"][next() % 4]!)
    const markdown = blocks.map((block, i) => block + separators[i]).join("")
    // Every line end, plus a point inside every line: the stream stops anywhere.
    const points = new Set<number>([markdown.length])
    for (let i = 0; i < markdown.length; i += 1) if (markdown[i] === "\n") { points.add(i); points.add(i + 1); points.add(Math.max(0, i - 3)) }
    for (const end of points) split += assertSame(markdown.slice(0, end), 20, `doc ${doc} @${end}`)
  }
  assert.ok(split > 2_000, `only ${split} prefixes were actually cut; the test would prove nothing`)
})

test("a long generated answer is cut and still renders the same", () => {
  const answer = buildAnswer(12_000)
  const pieces = splitCodevalancheAssistantMarkdownPieces(answer)
  assert.ok(pieces.length >= 4, `expected several pieces, got ${pieces.length}`)
  for (let end = 3_000; end <= answer.length; end += 997) assertSame(answer.slice(0, end), 1_500, `answer @${end}`)
  assertSame(answer, 1_500, "answer")
})

test("pieces already cut keep their text while the answer grows", () => {
  const answer = buildAnswer(12_000)
  let previous: string[] = []
  for (let end = 0; end <= answer.length; end += 37) {
    const pieces = splitCodevalancheAssistantMarkdownPieces(answer.slice(0, end))
    for (let i = 0; i < previous.length - 1 && i < pieces.length - 1; i += 1) assert.equal(pieces[i], previous[i], `piece ${i} moved at ${end}`)
    previous = pieces
  }
})

test("whatever reaches across blocks keeps the answer whole", () => {
  const body = ("Paragraf lung de text obișnuit. ".repeat(60) + "\n\n").repeat(4)
  for (const extra of ["Nota[^1].\n\n[^1]: x", "[a]: https://example.test", "<details>\nx\n</details>", "## A\n\n" + body + "## A", "Titlu\n===", "x\r\ny"]) {
    assert.deepEqual(splitCodevalancheAssistantMarkdownPieces(body + extra), [body + extra], extra)
  }
  assert.ok(splitCodevalancheAssistantMarkdownPieces(body).length > 1)
})
