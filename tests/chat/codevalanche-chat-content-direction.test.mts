import "../_helpers/codevalancheTestSandboxIsolate.mts"
import "../_helpers/repair-r09/L2/_loader/register.mts"

import assert from "node:assert/strict"
import { readFile } from "node:fs/promises"
import test from "node:test"

import React from "react"
import { renderToStaticMarkup } from "react-dom/server"
import { chromium, type Page } from "@playwright/test"

/**
 * H-L2-14 — raspunsul modelului nu are directie de text per bloc (`dir="auto"`): textul arabesc intr-o interfata LTR si textul englez/codul intr-o interfata RTL (araba) se afiseaza cu semnele de punctuatie la capatul gresit.
 *
 * Aplicatia seteaza `dir` pe `<html>` din limba interfetei (`codevalancheLocalizationRuntime.ts:156`; araba = `rtl`). Corpul mesajelor (`CodevalancheStudioChatMessageBody.tsx`) si compozitorul NU au `dir`
 * (nici `dir="auto"`, nici `dir="ltr"` pe blocurile de cod; `grep dir=` pe cele trei fisiere = 0; `app/globals.css` nu are reguli `direction`/`unicode-bidi` pentru continutul chatului), deci directia de baza
 * a fiecarui paragraf si a fiecarui bloc de cod e cea a interfetei, nu cea a continutului. Algoritmul bidi plaseaza atunci semnele neutre de la capatul liniei pe partea gresita:
 *  - interfata LTR (orice limba) + raspuns in araba/ebraica: punctul de la sfarsitul propozitiei apare in dreapta textului, nu in stanga lui; paragraful se aliniaza la stanga;
 *  - interfata araba (RTL) + raspuns in engleza sau cod: `Done.` se afiseaza `.Done`, iar `const x = 1;` devine `;const x = 1`, cu indentarea pe partea gresita.
 *
 * Masurat in Chromium (acelasi randament de bidi ca WebView2) cu HTML-ul real al `AssistantMessageBody` (react-dom/server); pozitia caracterului final fata de primul caracter, prin `Range.getBoundingClientRect`.
 * Controale verzi: continutul si interfata cu aceeasi directie (engleza in LTR; araba in RTL).
 *
 * Comanda (sub heavy-lock): node --experimental-strip-types --experimental-specifier-resolution=node --experimental-test-module-mocks --test --test-concurrency=1 tests/chat/codevalanche-chat-content-direction.test.mts
 */

const { AssistantMessageBody } = await import("../../app/studio/_components/CodevalancheStudioChatMessageBody.tsx")
const { CodevalancheStudioComposerTextarea } = await import("../../app/studio/_components/CodevalancheStudioComposerTextarea.tsx")

const ARABIC = "مرحبا بالعالم."
const ENGLISH = "Done with the migration."
const CODE_LINE = "const total = count + 1;"

const markdown = [ARABIC, "", ENGLISH, "", "```ts", CODE_LINE, "```"].join("\n")

const bodyHtml = renderToStaticMarkup(React.createElement(AssistantMessageBody, {
  messageId: "m1", body: markdown, workspaceId: "cws_1", conversationId: "cwc_1", statusPresentation: { status: null },
} as never))

async function openPage(page: Page, direction: "ltr" | "rtl") {
  await page.setContent(`<!doctype html><html dir="${direction}" lang="${direction === "rtl" ? "ar" : "en"}"><body style="width:600px;font-size:18px;font-family:Arial,sans-serif">${bodyHtml}</body></html>`)
}

/** x(caracterul final) - x(primul caracter) pentru primul text care contine `needle`. Pozitiv = capatul final e in dreapta. */
async function lastMinusFirst(page: Page, needle: string): Promise<number> {
  return page.evaluate((text) => {
    const walker = document.createTreeWalker(document.body, NodeFilter.SHOW_TEXT)
    let node: Node | null
    while ((node = walker.nextNode())) {
      const value = node.nodeValue ?? ""
      if (!value.includes(text)) continue
      const start = value.indexOf(text)
      const rangeAt = (offset: number) => {
        const range = document.createRange()
        range.setStart(node!, offset)
        range.setEnd(node!, offset + 1)
        return range.getBoundingClientRect().left
      }
      return Math.round(rangeAt(start + text.length - 1) - rangeAt(start))
    }
    throw new Error(`text not found: ${text}`)
  }, needle)
}

let browser: Awaited<ReturnType<typeof chromium.launch>>
test.before(async () => { browser = await chromium.launch({ headless: true, args: ["--disable-gpu"] }) })
test.after(async () => { await browser.close() })
async function withPage<T>(direction: "ltr" | "rtl", run: (page: Page) => Promise<T>): Promise<T> {
  const page = await browser.newPage()
  try {
    await openPage(page, direction)
    return await run(page)
  } finally {
    await page.close()
  }
}

test("control: interfata LTR + text englez si cod — caracterul final e in dreapta (ordine logica)", async () => {
  await withPage("ltr", async (page) => {
    assert.ok(await lastMinusFirst(page, ENGLISH) > 0)
    assert.ok(await lastMinusFirst(page, CODE_LINE) > 0)
  })
})

test("control: interfata RTL + text arabesc — punctul final e in stanga primei litere (ordine corecta pentru araba)", async () => {
  await withPage("rtl", async (page) => {
    assert.ok(await lastMinusFirst(page, ARABIC) < 0)
  })
})

test("interfata LTR + raspuns in araba: punctul final al propozitiei apare in stanga textului (directie per paragraf)", async () => {
  await withPage("ltr", async (page) => {
    const delta = await lastMinusFirst(page, ARABIC)
    assert.ok(delta < 0, `punctul final e la ${delta}px fata de prima litera (pozitiv = in dreapta): paragraful arabesc are directia de baza LTR (fara dir="auto")`)
  })
})

test("interfata RTL (araba) + propozitie englezeasca: punctul final ramane in dreapta textului", async () => {
  await withPage("rtl", async (page) => {
    const delta = await lastMinusFirst(page, ENGLISH)
    assert.ok(delta > 0, `punctul final e la ${delta}px fata de prima litera (negativ = in stanga): „Done…” se afiseaza „.Done…”`)
  })
})

test("interfata RTL (araba) + bloc de cod: ';' de la sfarsitul liniei ramane in dreapta codului", async () => {
  await withPage("rtl", async (page) => {
    const delta = await lastMinusFirst(page, CODE_LINE)
    assert.ok(delta > 0, `';' e la ${delta}px fata de primul caracter (negativ = in stanga): linia de cod se afiseaza cu punctuatia la inceput`)
  })
})

test("Arabic lists choose their own direction in an English UI, and inline code stays LTR", async () => {
  const html = renderToStaticMarkup(React.createElement(AssistantMessageBody, {
    messageId: "list", body: `- ${ARABIC}\n- مثال آخر.\n\n1. ${ARABIC}\n2. مثال ثان.\n\n${ARABIC} \`${CODE_LINE}\``,
    workspaceId: "cws_1", conversationId: "cwc_1", statusPresentation: { status: null },
  } as never))
  await withPage("ltr", async page => {
    await page.setContent(`<html dir="ltr"><body style="width:600px;font-size:18px;font-family:Arial">${html}</body></html>`)
    assert.deepEqual(await page.locator("li").evaluateAll(nodes => nodes.map(node => getComputedStyle(node).direction)), ["rtl", "rtl", "rtl", "rtl"])
    assert.ok(await lastMinusFirst(page, ARABIC) < 0)
    assert.ok(await lastMinusFirst(page, CODE_LINE) > 0)
  })
})

test("the actual composer textarea follows Arabic and English content in either UI direction", async () => {
  const noop = () => {}
  for (const ui of ["ltr", "rtl"] as const) {
    for (const [value, expected] of [[ARABIC, "rtl"], [ENGLISH, "ltr"]]) {
      const html = renderToStaticMarkup(React.createElement(CodevalancheStudioComposerTextarea, {
        inputRef: { current: null }, value, disabled: false, readOnlyReason: null, label: "Compose", placeholder: "", slashCommandMenuOpen: false,
        handlersRef: { current: { onChangeAgentPrompt: noop, syncAgentPromptFromTextarea: noop, setSlashCommandTriggerFromTextarea: noop, handlePasteAttachment: noop, handleComposerKeyDown: noop } },
      } as never))
      await withPage(ui, async page => {
        await page.setContent(`<html dir="${ui}"><body>${html}</body></html>`)
        assert.equal(await page.locator("textarea").evaluate(node => getComputedStyle(node).direction), expected)
        assert.equal(await page.locator("textarea").inputValue(), value)
      })
    }
  }
})

test("an empty composer keeps its hint on the interface's side, and the typed words take over", async () => {
  const css = await readFile(new URL("../../app/globals.css", import.meta.url), "utf8")
  const rule = css.match(/:is\(input, textarea\)\[dir="auto"\]:placeholder-shown \{[^}]*\}/u)?.[0]
  assert.ok(rule, "globals.css keeps the rule for empty fields")
  const noop = () => {}
  const html = renderToStaticMarkup(React.createElement(CodevalancheStudioComposerTextarea, {
    inputRef: { current: null }, value: "", disabled: false, readOnlyReason: null, label: "Compose", placeholder: "כתבו הודעה", slashCommandMenuOpen: false,
    handlersRef: { current: { onChangeAgentPrompt: noop, syncAgentPromptFromTextarea: noop, setSlashCommandTriggerFromTextarea: noop, handlePasteAttachment: noop, handleComposerKeyDown: noop } },
  } as never))
  for (const ui of ["ltr", "rtl"] as const) await withPage(ui, async page => {
    await page.setContent(`<html dir="${ui}"><head><style>${rule}</style></head><body>${html}</body></html>`)
    const field = page.locator("textarea")
    const direction = () => field.evaluate(node => getComputedStyle(node).direction)
    assert.equal(await direction(), ui, "empty")
    for (const [typed, expected] of [[ENGLISH, "ltr"], [ARABIC, "rtl"], ["", ui]] as const) {
      await field.fill(typed)
      assert.equal(await direction(), expected, typed || "emptied again")
    }
  })
})
