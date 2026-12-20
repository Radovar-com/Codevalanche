// Before/after benchmark for the assistant-answer Markdown path (plan points 1 and 2).
// Mirrors what AssistantMarkdown does on every committed streaming render:
// react-markdown with remark-gfm + structure + prose + fence completion and the
// footnote rehype plugin, rendered to markup. Deterministic input, no network.
//
// Run: node --experimental-strip-types scripts/perf-23n/bench-markdown.mts
import { createElement } from "react"
import { renderToStaticMarkup } from "react-dom/server"
import ReactMarkdown from "react-markdown"
import remarkGfm from "remark-gfm"
import { unified } from "unified"
import remarkParse from "remark-parse"
import { remarkCodevalancheAssistantProse } from "../../app/studio/_components/chatMessageMarkdownRemark.ts"
import { repairCommonUtf8Mojibake } from "../../app/studio/_components/chatMessageMarkdown.ts"
import { rehypeCodevalancheAssistantFootnoteLabel, remarkCodevalancheAssistantStructure } from "../../app/studio/_components/chatMessageMarkdownStructure.ts"
import { remarkCodevalancheAssistantFenceCompletion } from "../../app/studio/_components/codevalancheStudioAssistantVisualFence.ts"
import { splitCodevalancheAssistantMarkdownPieces } from "../../app/studio/_components/chatMessageMarkdownSegments.ts"

export function buildAnswer(targetChars = 30_000): string {
  const parts: string[] = []
  let i = 0
  while (parts.join("\n\n").length < targetChars) {
    i += 1
    parts.push(`## Pasul ${i}: verificăm modulul ${i}`)
    parts.push(`Am citit src/lib/modul${i}.ts și app/studio/_components/Componenta${i}.tsx, apoi am rulat testele. `
      + `Când rezultatul e verde, trecem mai departe; până atunci păstrăm starea în română, cu diacritice: ăâîșț ĂÂÎȘȚ. `
      + `Vezi https://example.test/docs/pas-${i} pentru detalii și <C:\\Users\\dev\\proiect\\fisier${i}.ts> pe disc.`)
    parts.push(`- primul punct cu \`cod inline ${i}\`\n- al doilea punct, **important**\n  - sub-punct cu src/util/helper${i}.ts\n- al treilea [link](https://example.test/${i})`)
    parts.push("```ts\n" + `export function step${i}(value: number): number {\n  // calcul\n  return value * ${i} + 1\n}\n` + "```")
    if (i % 4 === 0) parts.push(`| Fișier | Stare |\n| --- | --- |\n| src/a${i}.ts | gata |\n| src/b${i}.ts | în lucru |`)
  }
  return parts.join("\n\n").slice(0, targetChars)
}

const proseOptions = { workspaceId: "bench-workspace", conversationId: "bench-conversation", runtimeWrittenTranscript: false }

function renderOnce(markdown: string, streaming: boolean): string {
  return renderToStaticMarkup(createElement(ReactMarkdown, {
    remarkPlugins: [
      remarkGfm,
      [remarkCodevalancheAssistantStructure, { anchorPrefix: "m1-" }],
      [remarkCodevalancheAssistantProse, proseOptions],
      [remarkCodevalancheAssistantFenceCompletion, { streaming }],
    ],
    rehypePlugins: [[rehypeCodevalancheAssistantFootnoteLabel, { anchorPrefix: "m1-" }]],
    remarkRehypeOptions: { clobberPrefix: "m1-" },
  }, markdown))
}

function time(label: string, runs: number, fn: () => unknown) {
  for (let w = 0; w < 2; w += 1) fn()
  const samples: number[] = []
  for (let r = 0; r < runs; r += 1) {
    const start = performance.now()
    fn()
    samples.push(performance.now() - start)
  }
  samples.sort((a, b) => a - b)
  const median = samples[Math.floor(samples.length / 2)]!
  console.log(`${label.padEnd(58)} median ${median.toFixed(2).padStart(9)} ms  (min ${samples[0]!.toFixed(2)}, n=${runs})`)
  return median
}

if (import.meta.main) {
  const answer = buildAnswer()
  const deltas = 500
  const step = Math.ceil(answer.length / deltas)
  const prefixes = Array.from({ length: deltas }, (_, k) => answer.slice(0, Math.min(answer.length, (k + 1) * step)))

  console.log(`answer ${answer.length} chars, ${deltas} streaming snapshots`)
  time("A. full render, final 30 KB answer", 15, () => renderOnce(answer, false))
  time("B. stream: 500 snapshots rendered one after another", 3, () => { for (const p of prefixes) renderOnce(p, true) })

  const parseOnly = unified().use(remarkParse).use(remarkGfm)
  time("C. parse only (remark-parse + gfm), 30 KB", 15, () => parseOnly.runSync(parseOnly.parse(answer)))
  const withProse = unified().use(remarkParse).use(remarkGfm).use(remarkCodevalancheAssistantProse, proseOptions)
  time("D. parse + prose plugin, 30 KB", 15, () => { const file = { value: answer }; withProse.runSync(withProse.parse(answer), file as never) })

  const longClean = answer.repeat(4)
  time("E. repairCommonUtf8Mojibake on 120 KB clean Romanian text", 30, () => repairCommonUtf8Mojibake(longClean))

  // After: what AssistantMarkdown does now. Pieces whose text did not change
  // are skipped by their memo; only new or changed pieces render.
  const piecesStream = () => {
    let previous: string[] = []
    let worst = 0
    for (const p of prefixes) {
      const start = performance.now()
      const pieces = splitCodevalancheAssistantMarkdownPieces(p)
      pieces.forEach((piece, i) => { if (previous[i] !== piece || i === pieces.length - 1) renderOnce(piece, i === pieces.length - 1) })
      previous = pieces
      worst = Math.max(worst, performance.now() - start)
    }
    return worst
  }
  time("F. stream in pieces: 500 snapshots (only changed pieces render)", 3, piecesStream)
  console.log(`   slowest single update in pieces: ${piecesStream().toFixed(2)} ms`)
  console.log(`   last update, whole answer:       ${time("   (A again, streaming)", 9, () => renderOnce(answer, true)).toFixed(2)} ms`)
}
