import assert from "node:assert/strict"
import test, { type TestContext } from "node:test"
import {
  buildCodevalancheChromiumBundle, openCodevalancheChromiumBundle,
  CODEVALANCHE_ENGLISH_STUDIO_TRANSLATOR_STUB, CODEVALANCHE_ICON_STUB,
} from "../_helpers/codevalancheChromiumComponentBundle.mts"

let bundle: Promise<string> | undefined

async function answer(t: TestContext, body: string) {
  bundle ??= buildCodevalancheChromiumBundle({
    stubsBySpec: {
      "lucide-react": CODEVALANCHE_ICON_STUB,
      "next/link": "const React=require('react');exports.__esModule=true;exports.default=props=>React.createElement('a',props);",
      mermaid: "exports.__esModule=true;exports.default={initialize(){},render:async()=>({svg:''})};",
    },
    stubsByModule: {
      "lib/localization/codevalancheStudioLocalization": CODEVALANCHE_ENGLISH_STUDIO_TRANSLATOR_STUB,
      "app/studio/_components/CodevalancheStudioChangedFilesCard": `
        exports.isAssistantDocumentLink = href => {
          if (href === "https://example.test/unavailable") throw new Error("Synthetic link renderer failure")
          return false
        }
        exports.extractAssistantLinkText = () => ""
      `,
      "app/studio/_components/codevalancheStudioLocalLinkOpen": "exports.openCodevalancheStudioLocalLink=()=>{};",
    },
    entry: `
      import React from "react"
      import { flushSync } from "react-dom"
      import { createRoot } from "react-dom/client"
      import { AssistantMessageBody } from "@/app/studio/_components/CodevalancheStudioChatMessageBody"
      import { CodevalancheStudioPanelBoundary } from "@/app/studio/_components/CodevalancheStudioPanelBoundary"

      window.ClipboardItem = class { constructor(items) { this.items = items } }
      Object.defineProperty(navigator, "clipboard", { configurable: true, value: {
        writeText: async text => { window.plain = text },
        write: async ([item]) => {
          window.rich = await item.items["text/html"].text()
          window.plain = await item.items["text/plain"].text()
        },
      } })
      function Reply({ id, body }) {
        return <section id={id}><AssistantMessageBody messageId={id} body={body} workspaceId="sample"
          conversationId="chat" workspaceRoot={null} statusPresentation={{ status: null }} /></section>
      }
      const root = createRoot(document.getElementById("root"))
      window.showReply = body => flushSync(() => root.render(
        <CodevalancheStudioPanelBoundary name="transcript">
          <Reply id="before" body="~~Before~~" />
          {body !== null && <Reply id="subject" body={body} />}
          <Reply id="after" body="**After**" />
        </CodevalancheStudioPanelBoundary>
      ))
      window.showReply(null)
      window.__ready = true
    `,
  })
  const { page } = await openCodevalancheChromiumBundle(t, await bundle)
  // Mount the subject only after the actual GFM plugin has loaded.
  await page.locator("#before del").waitFor()
  const show = (value: string) => page.evaluate(text => (window as any).showReply(text), value)
  await show(body)
  assert.equal(await page.locator("[data-panel-error]").count(), 0)
  return { page, reply: page.locator("#subject"), show }
}

/** The web addresses a person can read in the reply. */
const addressesIn = (text: string) => text.match(/https?:\/\/[^\s"<>)\]]+/gu) ?? []

test("keeps neighbouring replies and the original deeply nested text visible", async t => {
  // A bounded example exercises the plain text path independently of the VM's stack size.
  const nested = ">".repeat(160) + " Last line"
  const { page, reply, show } = await answer(t, nested)
  assert.equal(await page.locator("#before del").innerText(), "Before")
  assert.equal(await page.locator("#after strong").innerText(), "After")
  assert.equal(await reply.innerText(), nested)
  await show("* - ".repeat(48) + "End")
  assert.equal(await reply.innerText(), "* - ".repeat(48) + "End")
  await show("> **Readable again**")
  assert.equal(await reply.locator("strong").innerText(), "Readable again")
})

test("isolates a rendering failure and retries when the same reply changes", async t => {
  const body = "See [Example](https://example.test/unavailable)."
  const { page, reply, show } = await answer(t, body)
  assert.equal(await reply.innerText(), body)
  assert.equal(await page.locator("#before del").innerText(), "Before")
  assert.equal(await page.locator("#after strong").innerText(), "After")
  await show("**Revised**")
  assert.equal(await reply.locator("strong").innerText(), "Revised")
})

test("preserves suffix prices and shell variables alongside inline math", async t => {
  const values = ["20$/month or 100$/month", "5$-10$ (20$) and (100$)", "$HOME/bin:$PATH", "$5 and $10"]
  const { reply } = await answer(t, [...values, "Area $x^2$."].join("\n\n"))
  await reply.locator(".katex").first().waitFor({ state: "attached" })
  assert.equal(await reply.locator(".katex").count(), 1)
  assert.deepEqual((await reply.locator("p").allTextContents()).slice(0, values.length), values)
})

test("keeps multiline summaries and the body of unfinished summaries", async t => {
  const { reply } = await answer(t, [
    "<details>\n<summary>\n\nBuild **notes**\n\n</summary>\n\nOverview\n\n</details>",
    "<details><summary>Steps\n\n1. Open\n2. Read\n\n</details>",
    "<details><summary>Result<summary>\n\nRetained\n\n</details>",
    "<details><summary>Pending\n\n```txt\nStill here\n```",
  ].join("\n\n"))
  assert.deepEqual(await reply.locator("summary").allTextContents(), ["Build notes", "Steps", "Result", "Pending"])
  assert.equal(await reply.locator("summary strong").textContent(), "notes")
  assert.deepEqual(await reply.locator("details li").allTextContents(), ["Open", "Read"])
  assert.equal(await reply.locator("details").nth(2).locator("p").textContent(), "Retained")
  assert.match(await reply.locator("details code").textContent() ?? "", /Still here/u)
})

test("keeps literal command groups in displayed and copied code", async t => {
  const command = String.raw`sed 's/\(a\)\(b\)/\2\1/' sample.txt`
  const { page, reply } = await answer(t, [
    "Area \\(x^2\\).", "    " + command + "\n    echo $$", "[Page](https://example.test/a_\\(b\\))",
    "`" + command + "`", "```txt\n" + command + "\n```",
  ].join("\n\n"))
  await reply.locator(".katex").first().waitFor({ state: "attached" })
  await reply.locator(".cv-agent-code-copy").first().click({ force: true })
  await page.waitForFunction(() => typeof (window as any).plain === "string")
  const expected = command + "\necho $$\n"
  assert.equal(await page.evaluate(() => (window as any).plain), expected)
  assert.deepEqual(await reply.locator(".cv-agent-code-block code").allTextContents(), [expected, command + "\n"])
  assert.equal(await reply.locator("p code").textContent(), command)
  assert.equal(await reply.locator("a").getAttribute("href"), "https://example.test/a_(b)")
})

test("keeps inline pipes inside the intended table cell", async t => {
  const { reply, page } = await answer(t, [
    "| Expression | Meaning |", "| --- | --- |", "| `string | null` | optional |",
    "| ``a || b`` | **fallback** |", "| `a \\| b` | escaped |", "| file | done | check |",
  ].join("\n"))
  const cells = ["string | null", "optional", "a || b", "fallback", "a | b", "escaped", "file", "done | check"]
  assert.deepEqual(await reply.locator("td").allTextContents(), cells)
  assert.deepEqual(await reply.locator("td code").allTextContents(), [cells[0], cells[2], cells[4]])
  assert.equal(await reply.locator("td strong").textContent(), "fallback")
  await reply.getByRole("button", { name: "Copy table" }).click({ force: true })
  await page.waitForFunction(() => typeof (window as any).plain === "string")
  const [plain, rich] = await page.evaluate(() => [(window as any).plain, (window as any).rich])
  assert.ok(plain.includes("| string \\| null | optional |"))
  assert.ok(rich.includes("<td>a || b</td><td>fallback</td>"))
})

test("distinguishes ranges from double tilde deletions", async t => {
  const ranges = "Wait 5~10 or 15~20 minutes. 安装需要5~10分钟，或者15~20分钟。 Use ~/backup~."
  const { reply } = await answer(t, ranges + "\n\n~~removed~~")
  assert.equal(await reply.locator("p").first().textContent(), ranges)
  assert.deepEqual(await reply.locator("del").allTextContents(), ["removed"])
})

test("shows orphan sources and retains referenced links and footnotes", async t => {
  const { reply } = await answer(t, [
    "See [Guide][used] and this note[^ref].", "Sources",
    '[1]: https://example.test/one "First source"\n[used]: https://example.test/guide',
    "[^unused]: Extra **detail**", "[^ref]: Cited note",
  ].join("\n\n"))
  const text = await reply.innerText()
  assert.ok(text.includes("[1]") && text.includes("First source"))
  assert.deepEqual(addressesIn(text), ["https://example.test/one"], "only the source nothing refers to is written out")
  assert.equal(await reply.locator('a[href="https://example.test/one"]').count(), 1)
  assert.equal(await reply.locator('a[href="https://example.test/guide"]').count(), 1)
  assert.equal(await reply.locator("strong").textContent(), "detail")
  assert.equal(text.split("Cited note").length, 2)
  assert.equal(await reply.locator('a[href="#cv-subject-fn-ref"]').count(), 1)
})

test("O38 repeated list tokens preserve the full reply and both siblings on reopening", async t => {
  const content = "* - ".repeat(900) + "final"
  const { page, reply, show } = await answer(t, content)
  const check = async () => {
    assert.equal(await page.locator("[data-panel-error]").count(), 0)
    assert.equal(await reply.textContent(), content)
    assert.equal(await page.locator("#before del").innerText(), "Before")
    assert.equal(await page.locator("#after strong").innerText(), "After")
  }
  await check()
  await page.evaluate(() => (window as any).showReply(null))
  assert.equal(await reply.count(), 0)
  await show(content)
  await check()
  await show("1. One\n2. Two")
  assert.deepEqual(await reply.locator("ol li").allTextContents(), ["One", "Two"])
})

test("O67 prices survive adding and removing a formula in the same reply", async t => {
  const prices = "Costă 20$/lună și 100$/lună. Planuri de 5$-10$."
  const { reply, show } = await answer(t, prices)
  await show(prices + "\n\n$x^2$")
  await reply.locator(".katex").first().waitFor({ state: "attached" })
  assert.equal(await reply.locator(".katex").count(), 1)
  assert.equal(await reply.locator("p").first().textContent(), prices)
  await show(prices)
  assert.equal(await reply.locator(".katex").count(), 0)
  assert.equal(await reply.textContent(), prices)
})

test("O68 a missing summary closer leaves the following paragraph in the body", async t => {
  const { reply } = await answer(t, "<details>\n<summary>\n\nTitle\n\nRead **this**\n\n</details>\n\nOutside")
  assert.equal(await reply.locator("summary").textContent(), "Title")
  await reply.locator("summary").click()
  assert.equal(await reply.locator("details strong").innerText(), "this")
  assert.ok((await reply.innerText()).includes("Outside"))
})

test("O69 command and link remain literal after a formula is loaded", async t => {
  const text = "sample '\\(foo\\)' $HOME/$USER"
  const { reply, page } = await answer(t, [
    "    " + text, "[Sample](https://example.test/part_\\(one\\))", "Area $x^2$.",
  ].join("\n\n"))
  await reply.locator(".katex").first().waitFor({ state: "attached" })
  assert.equal(await reply.locator(".cv-agent-code-block code").textContent(), text + "\n")
  assert.equal(await reply.locator("a").getAttribute("href"), "https://example.test/part_(one)")
  await reply.locator(".cv-agent-code-copy").click({ force: true })
  await page.waitForFunction(() => typeof (window as any).plain === "string")
  assert.equal(await page.evaluate(() => (window as any).plain), text + "\n")
})

test("O101 union types do not shift defaults or the final required flag", async t => {
  const { reply } = await answer(t, [
    "| Name | Type | Default | Required |", "| --- | --- | --- | --- |",
    "| subject | `string | null` | none | **yes** |",
    "| count | number | 0 | no |",
  ].join("\n"))
  assert.deepEqual(await reply.locator("td").allTextContents(), [
    "subject", "string | null", "none", "yes", "count", "number", "0", "no",
  ])
  assert.equal(await reply.locator("td:nth-child(4) strong").textContent(), "yes")
})

test("O102 single tildes survive next to an intentional deletion", async t => {
  const { reply } = await answer(t, "5~10 minute, ~~vechi~~, 15~20 minute")
  assert.equal(await reply.locator("p").textContent(), "5~10 minute, vechi, 15~20 minute")
  assert.deepEqual(await reply.locator("del").allTextContents(), ["vechi"])
})

test("O103 previously orphaned sources become references without duplication", async t => {
  const sources = "[1]: https://example.test/one\n[2]: https://example.test/two"
  const { reply, show } = await answer(t, "Surse:\n\n" + sources)
  assert.deepEqual(addressesIn(await reply.innerText()), ["https://example.test/one", "https://example.test/two"])
  await show("See [First][1].\n\n" + sources)
  assert.deepEqual(await reply.locator("a").evaluateAll(nodes => nodes.map(n => n.getAttribute("href"))),
    ["https://example.test/one", "https://example.test/two"])
  assert.deepEqual(addressesIn(await reply.innerText()), ["https://example.test/two"])
})

test("copies the exact command inside compact details", async t => {
  const command = String.raw`sed 's/\(a\)\(b\)/\2\1/' sample.txt`
  const { page, reply } = await answer(t, "<details><summary>Steps</summary>\n    " + command + "\n</details>")
  await reply.locator("summary").click()
  const block = reply.locator(".cv-agent-code-block")
  assert.equal(await block.locator("code").textContent(), command + "\n")
  await block.locator(".cv-agent-code-copy").click({ force: true })
  await page.waitForFunction(() => typeof (window as any).plain === "string")
  assert.equal(await page.evaluate(() => (window as any).plain), command + "\n")
})

test("copies each multiline block in adjacent compact details without changing prices or the next paragraph", async t => {
  const price = "Use $HOME and pay 20$/month."
  const examples = [
    { fence: "```", title: "Script", lines: ['const markup = "<summary>20$/month</summary>"', "", "console.log(markup)  "] },
    { fence: "~~~~", title: "Template", lines: ["<details><summary>100$/month</summary>", "", "</details>"] },
    { fence: "", title: "Command", lines: [String.raw`sed 's/\(a\)\(b\)/\2\1/' report.txt`, "", "echo '$HOME 20$/month'  "] },
  ]
  const sections = examples.map(({ fence, title, lines }) => [
    "<details><summary>" + title + "</summary>",
    ...(fence ? [fence + "txt", ...lines, fence] : lines.map(line => line && "    " + line)),
    "</details>",
  ].join("\n"))
  const body = [price, "", ...sections, "", "After $x^2$."].join("\n")
  const { page, reply } = await answer(t, body)
  await reply.locator(".katex").first().waitFor({ state: "attached" })
  assert.equal(await reply.locator(".katex").count(), 1)
  assert.equal(await reply.locator("p").first().textContent(), price)
  assert.deepEqual(await reply.locator("summary").allTextContents(), examples.map(example => example.title))
  const details = reply.locator("details")
  assert.equal(await details.count(), examples.length)
  for (const [index, example] of examples.entries()) {
    const section = details.nth(index)
    await section.locator("summary").click()
    const block = section.locator(".cv-agent-code-block")
    const expected = example.lines.join("\n") + "\n"
    assert.equal(await block.locator("code").textContent(), expected)
    await page.evaluate(() => { (window as any).plain = null })
    await block.locator(".cv-agent-code-copy").click({ force: true })
    await page.waitForFunction(() => typeof (window as any).plain === "string")
    assert.equal(await page.evaluate(() => (window as any).plain), expected, example.title)
  }
  assert.equal(await reply.locator("details .katex").count(), 0)
  assert.match(await reply.locator("p").last().textContent() ?? "", /^After /u)
})
