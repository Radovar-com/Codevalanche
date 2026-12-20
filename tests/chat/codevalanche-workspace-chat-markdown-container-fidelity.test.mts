import assert from "node:assert/strict"
import fs from "node:fs/promises"
import path from "node:path"
import test from "node:test"
import ts from "typescript"
import { chromium } from "@playwright/test"
import { unified } from "unified"
import remarkParse from "remark-parse"
import remarkGfm from "remark-gfm"
import { formatAssistantMessageMarkdown } from "../../app/studio/_components/chatMessageMarkdown.ts"
import { buildCodevalancheChromiumBundle, CODEVALANCHE_ENGLISH_STUDIO_TRANSLATOR_STUB, CODEVALANCHE_ICON_STUB } from "../_helpers/codevalancheChromiumComponentBundle.mts"

const parser = unified().use(remarkParse).use(remarkGfm)
function codeValues(markdown: string) {
  const values: { type: string; value: string }[] = []
  function visit(node: { type: string; value?: string; children?: unknown[] }): void {
    if (node.type === "code" || node.type === "inlineCode") values.push({ type: node.type, value: node.value ?? "" })
    for (const child of node.children ?? []) visit(child as Parameters<typeof visit>[0])
  }
  visit(parser.parse(markdown))
  return values
}

test("R08 control: root fences and native prose paths retain their separate meanings", () => {
  const input = '```ts\nconst path = "src/lib/value.ts"\n```\n\nOpen src/lib/value.ts.'
  const actual = formatAssistantMessageMarkdown(input, "fixture")
  assert.deepEqual(codeValues(actual), codeValues(input))
  assert.ok(actual.includes("/studio?"), "the prose path still opens the existing editor route")
})

test("R08 G3: spaced nested quote fences preserve CommonMark code bytes for display and copy", () => {
  for (const prefix of [">  > ", " >   > ", "> >  > ", ">\t>\t", "> \t> ", "> >\t> "]) {
    for (const fence of ["```", "~~~~", "`````"]) {
      for (const newline of ["\n", "\r\n"]) {
        const body = [
          `${prefix}${fence}ts`,
          `${prefix}const value = "src/lib/value.ts https://example.test/a?x=1&y=2"`,
          prefix.trimEnd(),
          `${prefix}const expected = "Ã¢"`,
          `${prefix}${fence}${fence[0]}`,
          "", "Open src/lib/value.ts.",
        ].join(newline)
        assert.ok(codeValues(body).length > 0, "the real CommonMark parser recognizes the fixture as code")
        assert.deepEqual(codeValues(formatAssistantMessageMarkdown(body, "fixture")), codeValues(body), `${JSON.stringify(prefix)} ${fence} ${JSON.stringify(newline)}`)
      }
    }
  }
})

test("R08 G3: a list plus blockquote retains nested fence literals and leaves following prose linkable", () => {
  for (const marker of ["-", "10."]) {
    for (const newline of ["\n", "\r\n"]) {
      const continuation = " ".repeat(marker.length + 1) + "> "
      const body = [
        `${marker} > ~~~markdown`,
        `${continuation}1. Example src/lib/value.ts`,
        `${continuation}    ~~~ts`,
        `${continuation}    const expected = "Ã¢"`,
        continuation.trimEnd(),
        `${continuation}    ~~~`,
        `${continuation}Open https://example.test/raw`,
        `${continuation}~~~~`,
        "", "Afterward open src/lib/value.ts.",
      ].join(newline)
      const actual = formatAssistantMessageMarkdown(body, "fixture")
      assert.ok(codeValues(body).length > 0)
      assert.deepEqual(codeValues(actual), codeValues(body), marker + JSON.stringify(newline))
      assert.ok(actual.includes("Afterward open [src/lib/value.ts](/studio?"), "a legal container close does not swallow subsequent prose")
    }
  }
})

test("R08 G3: a child quote container ending reprocesses its parent's empty-info fence", () => {
  for (const fence of ["~~~", "```"]) for (const newline of ["\n", "\r\n"]) {
    const body = ["> > " + fence, "> > src/lib/inner.ts", "> " + fence, "> src/lib/outer.ts https://example.test/raw", "> " + fence].join(newline)
    assert.equal(codeValues(body).length, 2, "CommonMark sees distinct child and parent blocks")
    assert.deepEqual(codeValues(formatAssistantMessageMarkdown(body, "fixture")), codeValues(body), fence + JSON.stringify(newline))
  }
})

test("R08 G3: nested list markers on one line protect raw code and release following prose", () => {
  for (const fence of ["~~~", "```"]) for (const newline of ["\n", "\r\n"]) {
    const body = ["- - " + fence + "ts", "    src/lib/inner.ts https://example.test/raw", "    " + fence, "", "After src/lib/after.ts"].join(newline)
    assert.equal(codeValues(body).length, 1, "the real parser recognizes the nested list fence")
    const actual = formatAssistantMessageMarkdown(body, "fixture")
    assert.deepEqual(codeValues(actual), codeValues(body), fence + JSON.stringify(newline))
    assert.ok(actual.includes("After [src/lib/after.ts](/studio?"))
  }
})

test("R08 G3 control: parent fences with info and greater quote depth inside code retain their content", () => {
  for (const body of [
    "> > ~~~\n> > src/lib/inner.ts\n> ~~~ts\n> src/lib/outer.ts\n> ~~~",
    "~~~\n> ~~~\nsrc/lib/outer.ts\n~~~",
    "> ~~~\n> > ~~~\n> src/lib/outer.ts\n> ~~~",
  ]) assert.deepEqual(codeValues(formatAssistantMessageMarkdown(body, "fixture")), codeValues(body))
})

test("R08 G3: list item and quote container drops keep the parent's next code block exact", () => {
  for (const fence of ["~~~", "```"]) for (const newline of ["\n", "\r\n"]) {
    for (const lines of [
      ["- Parent", "  - " + fence, "    src/lib/inner.ts", "  " + fence, "  src/lib/outer.ts https://example.test/raw", "  " + fence],
      ["- Parent", "  > > " + fence, "  > > src/lib/inner.ts", "  > " + fence, "  > src/lib/outer.ts https://example.test/raw", "  > " + fence],
    ]) {
      const body = lines.join(newline)
      assert.equal(codeValues(body).length, 2)
      assert.deepEqual(codeValues(formatAssistantMessageMarkdown(body, "fixture")), codeValues(body))
    }
  }
})

test("R08 control: quoted prose remains prose and malformed fence-like lines do not hide paths", () => {
  const body = '> > Open src/lib/value.ts.\n\nMention an unmatched ` then open src/lib/other.ts.'
  const actual = formatAssistantMessageMarkdown(body, "fixture")
  assert.deepEqual(codeValues(actual), codeValues(body))
  assert.ok(actual.includes("[src/lib/value.ts](/studio?"))
  assert.ok(actual.includes("[src/lib/other.ts](/studio?"))
})

test("R08 G3: quoted indented and unfinished fenced code retain path URL and mojibake literals", () => {
  for (const newline of ["\n", "\r\n"]) {
    for (const lines of [
      [">", '>     const path = "src/lib/value.ts"', '>     const expected = "Ã¢"', ">", "> After the code."],
      [">  > ~~~ts", '>  > const path = "src/lib/value.ts https://example.test/value"', ">  >", '>  > const expected = "Ã¢"'],
    ]) {
      const body = lines.join(newline)
      assert.ok(codeValues(body).length > 0)
      assert.deepEqual(codeValues(formatAssistantMessageMarkdown(body, "fixture", { streaming: true })), codeValues(body))
    }
  }
})

test("R08 G3: the real Markdown code component copies the original nested quote code node", async (t) => {
  const body = '>  > ~~~ts\r\n>  > const path = "src/lib/value.ts https://example.test/raw"\r\n>  >\r\n>  > const expected = "Ã¢ @@V0CMASK0@@"\r\n>  > ~~~~'
  const nestedList = "- - ~~~ts\n    src/lib/inner.ts https://example.test/raw\n    ~~~\n\nAfter src/lib/after.ts"
  const depthDrop = "> > ~~~\n> > src/lib/inner.ts\n> ~~~\n> src/lib/outer.ts https://example.test/raw\n> ~~~"
  const footnote = "[^one]:\n    ~~~ts\n    src/lib/a.ts https://example.test/raw\n    ~~~\n\nUse [^one]"
  const bodies = [body.replace(/\r\n/g, "\n"), body, nestedList, nestedList.replaceAll("\n", "\r\n"), depthDrop, depthDrop.replaceAll("\n", "\r\n"), footnote, footnote.replaceAll("\n", "\r\n")]
  const expected = bodies.flatMap(source => codeValues(source).filter(node => node.type === "code").map(node => node.value + "\n"))
  // Compile only the real document-link helpers from the card; the card's
  // unrelated diff/editor controllers do not belong to this code-copy mount.
  const file = path.join(process.cwd(), "app/studio/_components/CodevalancheStudioChangedFilesCard.tsx")
  const tree = ts.createSourceFile(file, await fs.readFile(file, "utf8"), ts.ScriptTarget.Latest, true, ts.ScriptKind.TSX)
  const helpers = tree.statements.filter(statement => ts.isFunctionDeclaration(statement)
    && ["isAssistantDocumentLink", "extractAssistantLinkText"].includes(statement.name?.text ?? ""))
  assert.equal(helpers.length, 2)
  const documentHelpers = ts.transpileModule(helpers.map(statement => statement.getText(tree)).join("\n"), {
    compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2022 },
  }).outputText
  const script = await buildCodevalancheChromiumBundle({
    stubsBySpec: {
      "lucide-react": CODEVALANCHE_ICON_STUB,
      "next/link": "const React=require('react');exports.__esModule=true;exports.default=props=>React.createElement('a',props);",
      // Mermaid diagrams (Astra 94) load lazily and are not part of this code-copy fixture.
      mermaid: "exports.__esModule=true;exports.default={initialize(){},render:async()=>({svg:''})};",
    },
    stubsByModule: {
      "lib/localization/codevalancheStudioLocalization": CODEVALANCHE_ENGLISH_STUDIO_TRANSLATOR_STUB,
      "app/studio/_components/CodevalancheStudioChangedFilesCard": documentHelpers,
      "app/studio/_components/codevalancheStudioLocalLinkOpen": "exports.openCodevalancheStudioLocalLink=()=>{throw new Error('Unexpected native link bridge in code-copy fixture');};",
    },
    entry: `
      import React from 'react';import {createRoot} from 'react-dom/client';
      import {AssistantMessageBody} from '@/app/studio/_components/CodevalancheStudioChatMessageBody';
      window.__copies=[];
      Object.defineProperty(navigator,'clipboard',{configurable:true,value:{writeText:async value=>window.__copies.push(value)}});
      const bodies=${JSON.stringify(bodies)};
      createRoot(document.getElementById('root')).render(<>{bodies.map((body,index)=><AssistantMessageBody key={index} messageId={'nested-code-'+index} body={body} workspaceId="fixture" conversationId="fixture-chat" statusPresentation={{status:null}}/>)}</>);
      window.__ready=true;
    `,
  })
  const browser = await chromium.launch({ headless: true })
  t.after(() => browser.close())
  const page = await browser.newPage()
  const errors: string[] = []
  page.on("pageerror", error => errors.push(error.message))
  await page.setContent('<div id="root"></div>')
  await page.addScriptTag({ content: script })
  assert.deepEqual(errors, [], "the real Markdown component must load without bootstrap errors")
  await page.locator("code.codevalanche-code-highlight").nth(expected.length - 1).waitFor()
  for (let index = 0; index < expected.length; index += 1) {
    const code = page.locator("code.codevalanche-code-highlight").nth(index)
    await code.locator("..").getByRole("button", { name: "Copy code block", exact: true }).click()
    await page.waitForFunction(count => (globalThis as unknown as { __copies: string[] }).__copies.length === count, index + 1)
    assert.deepEqual(await page.evaluate(() => (globalThis as unknown as { __copies: string[] }).__copies), expected.slice(0, index + 1))
    assert.equal((await code.textContent())?.replace(/\r\n/g, "\n"), expected[index]!.replace(/\r\n/g, "\n"), "highlighting preserves visible code lines while copy retains raw EOL bytes")
  }
  assert.deepEqual(errors, [])
})
