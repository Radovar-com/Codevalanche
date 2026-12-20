import test from "node:test"
import assert from "node:assert/strict"
import { readFile } from "node:fs/promises"
import { stripTypeScriptTypes } from "node:module"
import { fileURLToPath } from "node:url"
import {
  formatAssistantMessageMarkdown,
  projectAssistantMessageBodyForDisplay,
  resolveAssistantSerializedDocumentLanguage,
} from "../app/studio/_components/chatMessageMarkdown.ts"

test("assistant chat markdown preserves full answers without language-specific prose rewriting", () => {
  const body = [
    "Prompt: fa-mi un site",
    "## Result",
    "Am terminat.",
    "",
    "- am schimbat pagina",
    "- am rulat verificarea",
    "",
    "```tsx",
    "export default function Page() {",
    "  return <main />",
    "}",
    "```",
    "",
    "Verification: npm run build passed.",
  ].join("\n")

  const markdown = formatAssistantMessageMarkdown(body, "cws_test")

  assert.match(markdown, /^Prompt: fa-mi un site/m)
  assert.match(markdown, /## Result/)
  assert.match(markdown, /- am schimbat pagina/)
  assert.match(markdown, /```tsx[\s\S]*return <main \/>[\s\S]*```/)
  assert.match(markdown, /Verification:/)
  assert.match(markdown, /npm run build passed/)
  // Indentation inside fenced code must be preserved verbatim (no per-line trim).
  assert.match(markdown, /\n {2}return <main \/>/)
})

test("assistant chat markdown linkifies bare relative workspace paths with a line anchor", () => {
  const markdown = formatAssistantMessageMarkdown(
    "I updated app/page.tsx and src/components/Button.tsx:42 for you.",
    "cws_demo",
  )

  assert.match(markdown, /\[app\/page\.tsx\]\(\/studio\?workspaceId=cws_demo&path=app%2Fpage\.tsx&tab=code\)/)
  assert.match(
    markdown,
    /\[src\/components\/Button\.tsx:42\]\(\/studio\?workspaceId=cws_demo&path=src%2Fcomponents%2FButton\.tsx&tab=code\)/,
  )
})

test("assistant chat markdown rewrites explicit relative-path links to studio hrefs", () => {
  const markdown = formatAssistantMessageMarkdown(
    "See [the page](app/page.tsx) and [the docs](https://example.test/docs).",
    "cws_demo",
  )

  assert.match(markdown, /\[the page\]\(\/studio\?workspaceId=cws_demo&path=app%2Fpage\.tsx&tab=code\)/)
  // External links are left untouched.
  assert.match(markdown, /\[the docs\]\(https:\/\/example\.test\/docs\)/)
})

test("assistant chat markdown does not linkify prose or code that only looks path-like", () => {
  const markdown = formatAssistantMessageMarkdown(
    [
      "Runs 24/7 and supports and/or logic; upgraded to version 1.2.3.",
      "Open `app/page.tsx` from the inline code span.",
      "```ts",
      "const p = \"lib/util.ts\"",
      "```",
    ].join("\n"),
    "cws_demo",
  )

  // No false-positive links for non-paths.
  assert.doesNotMatch(markdown, /24%2F7|and%2For|version%201/)
  // Paths inside inline code / fenced code are left as code, not linkified.
  assert.doesNotMatch(markdown, /\[app\/page\.tsx\]\(\/studio/)
  assert.doesNotMatch(markdown, /\[lib\/util\.ts\]\(\/studio/)
  assert.match(markdown, /`app\/page\.tsx`/)
})

test("assistant chat markdown linkifies relative workspace paths and public urls", () => {
  const markdown = formatAssistantMessageMarkdown(
    "Updated app/page.tsx and opened https://example.test/demo",
    "cws_demo",
  )

  assert.match(
    markdown,
    /\[app\/page\.tsx\]\(\/studio\?workspaceId=cws_demo&path=app%2Fpage\.tsx&tab=code\)/,
  )
  assert.match(markdown, /\[https:\/\/example\.test\/demo\]\(https:\/\/example\.test\/demo\)/)
})

test("streaming markdown closes a dangling code fence to avoid mid-stream reflow", () => {
  const partial = "Here is the change:\n```ts\nconst x = 1"

  // While streaming, the unterminated fence is balanced so the renderer does not
  // swallow the rest of the message as one giant code block.
  const streamed = formatAssistantMessageMarkdown(partial, "cws_demo", { streaming: true })
  assert.equal((streamed.match(/```/g) || []).length % 2, 0)

  // When not streaming, the partial fence is left untouched (no synthetic close).
  const settled = formatAssistantMessageMarkdown(partial, "cws_demo")
  assert.equal((settled.match(/```/g) || []).length % 2, 1)
})

test("streaming markdown closes a tilde fence with matching tilde syntax", () => {
  const streamed = formatAssistantMessageMarkdown("~~~ts\nconst x = 1", "cws_demo", { streaming: true })
  assert.equal(streamed, "~~~ts\nconst x = 1\n~~~")
})

test("assistant markdown keeps structural indentation outside fences", () => {
  const body = "- Parent\n  - Child\n\n1. Step\n   continuation\n\n    indented code"
  assert.equal(formatAssistantMessageMarkdown(body, "cws_demo"), body)
})

test("assistant markdown retains an indented code block at the start of a response", () => {
  assert.equal(formatAssistantMessageMarkdown("    const x = 1\n    const y = 2", "cws_demo"),
    "    const x = 1\n    const y = 2")
})

test("assistant markdown retains trailing spaces that make a hard line break", () => {
  assert.equal(formatAssistantMessageMarkdown("First line  \nSecond line", "cws_demo"),
    "First line  \nSecond line")
})

test("outer blank normalization preserves interior bytes with linear line-array work", () => {
  const body = `${" \n".repeat(256)}    indented code  \nSecond line  \n${"\n".repeat(20)}`
  const originalSplit = String.prototype.split
  let indexedOperations = 0
  String.prototype.split = function (separator: string | RegExp | { [Symbol.split](value: string, limit?: number): string[] }, limit?: number) {
    const lines = Reflect.apply(originalSplit, this, [separator, limit]) as string[]
    if (String(this) !== body || !(separator instanceof RegExp) || separator.source !== "\\r?\\n") return lines
    const indexed = (key: PropertyKey) => typeof key === "string" && /^\d+$/u.test(key)
    return new Proxy(lines, {
      get(target, key, receiver) { if (indexed(key)) indexedOperations += 1; return Reflect.get(target, key, receiver) },
      has(target, key) { if (indexed(key)) indexedOperations += 1; return Reflect.has(target, key) },
      set(target, key, value, receiver) { if (indexed(key)) indexedOperations += 1; return Reflect.set(target, key, value, receiver) },
      deleteProperty(target, key) { if (indexed(key)) indexedOperations += 1; return Reflect.deleteProperty(target, key) },
    })
  }
  try {
    assert.equal(formatAssistantMessageMarkdown(body, "cws_demo"), "    indented code  \nSecond line  ")
  } finally {
    String.prototype.split = originalSplit
  }
  assert.ok(indexedOperations < 2_000, `normalizing 256 leading blank lines used ${indexedOperations} indexed operations`)
  assert.equal(formatAssistantMessageMarkdown(" \n\t\n", "cws_demo"), "")
})

test("assistant chat markdown hides the final runtime-owned success receipt without matching its language", () => {
  for (const [lineEnding, runtimeReceipt] of [
    ["\n", "## Status\nRun-ul s-a finalizat."],
    ["\r\n", "## État\r\nExécution terminée."],
    ["\n", "## 状態\n実行が完了しました。"],
  ] as const) {
    const body = `Answer preserved byte for byte.${lineEnding}${lineEnding}${runtimeReceipt}`

    assert.equal(
      formatAssistantMessageMarkdown(body, "cws_demo"),
      body.replace(/\r\n/g, "\n"),
    )
    assert.equal(
      projectAssistantMessageBodyForDisplay(body, { hasRuntimeGeneratedNormalSuccessReceipt: true }),
      "Answer preserved byte for byte.",
    )
    assert.equal(
      projectAssistantMessageBodyForDisplay(body, {
        hasRuntimeGeneratedNormalSuccessReceipt: true,
        streaming: true,
      }),
      body,
    )
    assert.equal(
      projectAssistantMessageBodyForDisplay(body, { hasRuntimeGeneratedNormalSuccessReceipt: false }),
      body,
    )
  }
})

test("assistant chat markdown retains actionable Status sections", () => {
  for (const status of [
    "Run-ul a esuat.",
    "Run-ul a fost oprit.",
    "Modificarile sunt pregatite pentru review. Verifica diff-ul, apoi alege Apply sau Reject.",
    "Modificarile au fost aplicate.",
    "Modificarile au fost respinse.",
  ]) {
    const body = `Am actualizat pagina.\n\n## Status\n${status}`
    assert.equal(formatAssistantMessageMarkdown(body, "cws_demo"), body)
  }
})

test("assistant chat markdown trusts the server-owned success-receipt provenance over receipt wording", () => {
  const body = "Nu am putut continua.\n\n## Status\nThe run stopped with a blocked or failed verdict."

  assert.equal(
    projectAssistantMessageBodyForDisplay(body, { hasRuntimeGeneratedNormalSuccessReceipt: true }),
    "Nu am putut continua.",
  )
})

test("live defect 3: a persisted answer no longer shows the 'Files this run deleted' section Codevalanche appended to it", () => {
  // Exactly what 0.2.8863 wrote under an 11-second answer that changed nothing
  // (BUGURI-LIVE-20261009.md, defect 3), with the status line after it.
  const answer = "Am verificat fișierele; nu am modificat nimic."
  const section = [
    "## Files this run deleted",
    "- `src/app/components/layout/AppLayout.tsx` was deleted by this run and was tracked by git, so the version git last recorded can be put back with `git restore -- src/app/components/layout/AppLayout.tsx`.",
    "- `src/lib/utils.ts` was deleted by this run and was tracked by git, so the version git last recorded can be put back with `git restore -- src/lib/utils.ts`.",
  ].join("\n")
  const stored = `${answer}\n\n${section}`
  // Display only, and only for a row the run wrote: the stored bytes, Copy
  // and every other reader keep what was persisted.
  assert.equal(projectAssistantMessageBodyForDisplay(stored, { runtimeWrittenTranscript: true }), answer)
  assert.equal(projectAssistantMessageBodyForDisplay(stored, {}), stored)
  assert.equal(projectAssistantMessageBodyForDisplay(stored, { runtimeWrittenTranscript: true, streaming: true }), stored)
  // A model that writes the same heading in its own words keeps every byte.
  const modelProse = `${answer}\n\n## Files this run deleted\n- I removed \`old.ts\` because it was unused.`
  assert.equal(projectAssistantMessageBodyForDisplay(modelProse, { runtimeWrittenTranscript: true }), modelProse)
})

test("assistant chat markdown does not rewrite sentence boundaries based on vocabulary", () => {
  for (const body of [
    "Voi localiza ecranul relevant.Pagina principala e tinta buna.",
    "I will locate the screen.The main page is the target.",
    "画面を確認します。次の手順に進みます。",
    "سأراجع الشاشة.ثم أتابع.",
  ]) {
    assert.equal(formatAssistantMessageMarkdown(body, "cws_demo"), body)
  }
})

test("assistant chat markdown repairs common Romanian mojibake", () => {
  const markdown = formatAssistantMessageMarkdown(
    "Am ad\u00C4\u0192ugat sec\u00C8\u203Aiunea \u00C3\u00AEn pagin\u00C4\u0192.Sec\u00C8\u203Aiunea noua.",
    "cws_demo",
  )

  assert.equal(markdown, "Am ad\u0103ugat sec\u021Biunea \u00EEn pagin\u0103.Sec\u021Biunea noua.")
})

test("structurally valid YAML and JSON bypass Markdown reinterpretation in every prompt language", () => {
  const yaml = [
    "tests:",
    "  - tests/a.test.mts",
    "  - tests/b.test.mts",
    "uncovered:",
    "  - missing invariant",
  ].join("\n")
  for (const serializedYaml of [
    yaml,
    "teste:\n  - unu\nrezultat:\n  - bun",
    "テスト:\n  - 一つ\n結果:\n  - 成功",
    "اختبارات:\n  - واحد\nنتيجة:\n  - نجاح",
  ]) {
    assert.equal(resolveAssistantSerializedDocumentLanguage(serializedYaml), "yaml")
  }
  assert.equal(resolveAssistantSerializedDocumentLanguage('{"ok":true}'), "json")
  assert.equal(resolveAssistantSerializedDocumentLanguage('["one",2]'), "json")
  assert.equal(resolveAssistantSerializedDocumentLanguage('{"ok":true}\nprose'), null)
  assert.equal(resolveAssistantSerializedDocumentLanguage("Explain what YAML is and give an example."), null)
  const serializedWithRuntimeReceipt = `${yaml}\n\n## Status\nRun-ul s-a finalizat.`
  const projectedSerialized = projectAssistantMessageBodyForDisplay(serializedWithRuntimeReceipt, {
    hasRuntimeGeneratedNormalSuccessReceipt: true,
  })
  assert.equal(
    resolveAssistantSerializedDocumentLanguage(projectedSerialized),
    "yaml",
  )
  assert.equal(
    projectedSerialized,
    yaml,
  )
})

test("assistant Markdown prose with emphasized and inline-code bullets is not classified as YAML", () => {
  const markdownAnswer = [
    "Am actualizat următoarele:",
    "- **panoul principal** are acum un rezumat mai clar.",
    "- Am ajustat `app/studio/page.tsx` pentru spațiere.",
  ].join("\n")

  assert.equal(resolveAssistantSerializedDocumentLanguage(markdownAnswer), null)
})

test("assistant Markdown prose headings with plain bullets are not classified as YAML", () => {
  const markdownAnswer = [
    "Changes:",
    "- Updated sidebar",
    "- Added tests",
  ].join("\n")

  assert.equal(resolveAssistantSerializedDocumentLanguage(markdownAnswer), null)
})

test("owner, 11 Oct: prose with a clock time in every paragraph stays Markdown, while a real mapping is still YAML", () => {
  const streamedProse = [
    "Verific personal ce au găsit cei 3 agenți (s-au oprit la 10:02) și trec în registru doar ce e nou. Termenul rămâne 10:08.",
    "",
    "Notez în registru ce am verificat; mai am ~4 minute până la 10:08 și continui să sap până atunci.",
    "",
    "Am găsit că și mesajele trimise în timpul unei ture trec prin același drum „doar local”. Verific pe disc dacă mesajul tău de la 09:14 a ajuns în arhiva conversației.",
  ].join("\n")
  assert.equal(resolveAssistantSerializedDocumentLanguage(streamedProse), null)
  assert.equal(resolveAssistantSerializedDocumentLanguage("Am verificat ce s-a întâmplat. Concluzia: totul merge.\nUrmătorul pas, după prânz: testul complet."), null)
  assert.equal(resolveAssistantSerializedDocumentLanguage("name: sample\nstarted: 10:02\nfinished: 10:08"), "yaml")
  assert.equal(resolveAssistantSerializedDocumentLanguage("server:\n  host: localhost\n  port: 8080"), "yaml")
})

test("plain top-level bullet answers remain Markdown lists", () => {
  assert.equal(resolveAssistantSerializedDocumentLanguage("- First\n- Second"), null)
  assert.equal(resolveAssistantSerializedDocumentLanguage("- Parent\n  - Child"), null)
})

test("a status line beside top-level bullets, or a link still streaming, is an answer and not YAML", () => {
  // A root mapping next to a root sequence is invalid YAML and common prose.
  assert.equal(resolveAssistantSerializedDocumentLanguage("Stare: gata\n\n- Teste trecute"), null)
  assert.equal(resolveAssistantSerializedDocumentLanguage("Emoji: 🎉\n\n- [x] Teste trecute\n\n# Raport"), null)
  // An image whose target has not arrived yet is already Markdown.
  assert.equal(resolveAssistantSerializedDocumentLanguage("Lucrez la răspuns:\n\nGraficul: ![Grafic](https://upload.example.org/gra"), null)
  // A mapping whose sequence is indented under its key stays a document.
  assert.equal(resolveAssistantSerializedDocumentLanguage("stare: gata\nteste:\n  - unu\n  - doi"), "yaml")
})

test("assistant message body renders GFM tables, strikethrough, and internal links via next/link", async () => {
  const source = await readFile(
    fileURLToPath(new URL("../app/studio/_components/CodevalancheStudioChatMessageBody.tsx", import.meta.url)),
    "utf8",
  )

  // GFM is lazy-loaded (dynamic import) so remark-gfm code-splits out of the
  // /studio first-load bundle instead of being statically bundled.
  assert.doesNotMatch(source, /^import remarkGfm from "remark-gfm"/m)
  assert.match(source, /import\("remark-gfm"\)/)
  assert.match(source, /remarkPlugins=\{remarkPlugins\}/)
  assert.match(source, /import Link from "next\/link"/)
  assert.match(source, /<Link href=\{href\}/)
  const renderers = await readFile(new URL("../app/studio/_components/codevalancheStudioAssistantMarkdownComponents.tsx", import.meta.url), "utf8")
  assert.match(renderers, /table: \(\{ children \}\)/)
  assert.match(source, /noopener noreferrer/)
  assert.match(source, /studio-assistant-serialized-document/)
  assert.match(source, /<code>\{displayBody\}<\/code>/)
  // 73aae1255 routes the classification through the finished-message memo; it
  // still classifies the displayed answer, never the request prompt.
  assert.match(source, /resolveFinishedAssistantSerializedDocumentLanguage\(\{\s*body: displayBody,/)
  assert.doesNotMatch(source, /resolve(?:Finished)?AssistantSerializedDocumentLanguage\(\{?\s*(?:body: )?input\.requestPrompt/)
  const markdownSource = await readFile(
    fileURLToPath(new URL("../app/studio/_components/chatMessageMarkdown.ts", import.meta.url)),
    "utf8",
  )
  const finished = markdownSource.slice(
    markdownSource.indexOf("export function resolveFinishedAssistantSerializedDocumentLanguage"),
    markdownSource.indexOf("export function formatAssistantMessageMarkdown"),
  )
  assert.match(finished, /resolveAssistantSerializedDocumentLanguage\(input\.body\)/)
})

test("assistant message body never renders a workspace-relative href as a window-navigating anchor", async () => {
  const source = await readFile(
    fileURLToPath(new URL("../app/studio/_components/CodevalancheStudioChatMessageBody.tsx", import.meta.url)),
    "utf8",
  )

  // The defect: a relative path the pre-pass did not recognise (an extension
  // outside its list, a reference-style link, a titled link) reached
  // `AssistantLink` as a bare href and rendered as `<a href>`, which in the
  // desktop shell navigates the ONE window holding the application. The link
  // now resolves the path and opens it through the same client-side file route
  // the changed-files card uses, carrying the conversation it was read in.
  const link = source.slice(source.indexOf("function AssistantLink"), source.indexOf("type CodevalancheCodeHighlightFn"))
  assert.match(link, /const workspacePath = resolveAssistantWorkspaceLinkPath\(href\)/)
  assert.match(link, /buildCodevalancheStudioFileRoute\(\{\s*workspaceId: linkRoute\.workspaceId,\s*conversationId: linkRoute\.conversationId,\s*path: workspacePath,\s*tab: "code",\s*\}\)/)
  // With no route to open in, the click is inert rather than a reload.
  assert.match(link, /onClick=\{\(event\) => event\.preventDefault\(\)\}/)
  // The route reaches the link through context, from the body that knows it.
  assert.match(source, /<AssistantLinkRouteContext\.Provider value=\{linkRoute\}>/)
  assert.match(source, /const linkRoute = useContext\(AssistantLinkRouteContext\)/)

  // The classifier, pinned on the shapes that matter. Evaluated from source
  // because the module is a client component that node cannot import.
  const resolverSource = source.slice(
    source.indexOf("export function resolveAssistantWorkspaceLinkPath"),
    source.indexOf("const STUDIO_ASSISTANT_MARKDOWN_COMPONENTS"),
  )
  const resolverJs = stripTypeScriptTypes(resolverSource.replace("export function", "function"))
  const resolve = new Function(`${resolverJs}\nreturn resolveAssistantWorkspaceLinkPath`)() as
    (href: string | undefined) => string | null
  assert.equal(resolve("components/ResourceHeader.tsx"), "components/ResourceHeader.tsx")
  assert.equal(resolve("./src/index.mts:42:7"), "src/index.mts")
  assert.equal(resolve("docs/README.md#usage"), "docs/README.md")
  assert.equal(resolve("Dockerfile"), "Dockerfile")
  assert.equal(resolve("/studio?workspaceId=cws&path=a.ts"), null, "in-app routes stay Link")
  assert.equal(resolve("https://example.com/x.ts"), null, "external stays external")
  assert.equal(resolve("mailto:someone@example.com"), null)
  assert.equal(resolve("C:\\Users\\me\\file.ts"), null, "a drive letter is not workspace-relative")
  assert.equal(resolve("#section"), null)
  assert.equal(resolve(""), null)
  assert.equal(resolve(undefined), null)
})

test("assistant message body removes duplicate bullets from GFM task lists", async () => {
  const renderers = await readFile(new URL("../app/studio/_components/codevalancheStudioAssistantMarkdownComponents.tsx", import.meta.url), "utf8")

  assert.match(renderers, /hasMarkdownClass\(className,\s*"contains-task-list"\)/)
  assert.match(renderers, /hasMarkdownClass\(className,\s*"task-list-item"\)/)
  assert.match(renderers, /list-none/)
  assert.match(renderers, /flex items-start gap-2/)
})

test("assistant code blocks are syntax-highlighted via sugar-high with escaped, themed output", async () => {
  const source = await readFile(
    fileURLToPath(new URL("../app/studio/_components/CodevalancheStudioChatMessageBody.tsx", import.meta.url)),
    "utf8",
  )
  // B6: fenced code blocks are tokenized with sugar-high and injected as
  // pre-escaped HTML, themed by the --sh-* vars on .codevalanche-code-highlight.
  // sugar-high is lazy-loaded (dynamic import) so it code-splits out of the
  // /studio first-load chunk, mirroring the remark-gfm pattern.
  assert.doesNotMatch(source, /^import \{ highlight \} from "sugar-high"/m)
  assert.match(source, /import\("sugar-high"\)/)
  assert.match(source, /codevalanche-code-highlight/)
  assert.match(source, /dangerouslySetInnerHTML=\{\{ __html: highlightedHtml \}\}/)

  // Safety contract: sugar-high HTML-escapes the code, so dangerouslySetInnerHTML
  // cannot inject markup. If a future bump stopped escaping, this would catch it.
  const { highlight } = await import("sugar-high")
  const out = highlight('const x = "</span><img src=x onerror=alert(1)>"')
  assert.doesNotMatch(out, /<img/)
  assert.match(out, /&lt;img/)
})
