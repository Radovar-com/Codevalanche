import assert from "node:assert/strict"
import test from "node:test"
import { buildCodevalancheChromiumBundle, openCodevalancheChromiumBundle, CODEVALANCHE_ENGLISH_STUDIO_TRANSLATOR_STUB, CODEVALANCHE_ROMANIAN_STUDIO_TRANSLATOR_STUB } from "../_helpers/codevalancheChromiumComponentBundle.mts"

// SOL-24n 0021 (campaign 1.1.75, D23): a turn Claude Code opened by itself showed as the person's brown bubble.
// It is one grey event line in the reader's language, "Started by Claude Code", carrying the CLI's notice.
for (const [language, stub, origin] of [["en", CODEVALANCHE_ENGLISH_STUDIO_TRANSLATOR_STUB, "Started by Claude Code"], ["ro", CODEVALANCHE_ROMANIAN_STUDIO_TRANSLATOR_STUB, null]] as const) {
  test(`Claude Code's own turn is an event line with its notice, never a bubble (${language})`, async t => {
    const bundle = await buildCodevalancheChromiumBundle({ stubsByModule: { "lib/localization/codevalancheStudioLocalization": stub }, entry: `
      import React from 'react';import {createRoot} from 'react-dom/client';
      import {CodevalancheStudioHarnessTurnLine as Line} from '@/app/studio/_components/CodevalancheStudioHarnessTurnLine';
      createRoot(document.getElementById('root')).render(<main>
        <section data-case='notice'><Line body='Background command "npm test" completed (exit code 0)' createdAt='2026-11-24T19:20:00Z'/></section>
        <section data-case='historical'><Line body='Started by Claude Code' createdAt='2026-11-24T19:20:00Z'/></section>
      </main>);window.__ready=true;
    ` })
    const { page, errors } = await openCodevalancheChromiumBundle(t, bundle, { language })
    const notice = page.locator("[data-case='notice']").getByTestId("harness-turn-line")
    assert.equal(await notice.getAttribute("data-slot"), "event-line", "the existing event line, no new style")
    const text = (await notice.textContent())!
    const label = origin ?? text.split(":")[0]!
    assert.ok(label.length > 0 && !/studio./u.test(label), "a translated origin, never a key")
    if (origin === null) assert.notEqual(label, "Started by Claude Code", "the Romanian reader reads Romanian")
    assert.match(text, /npm test" completed/u, "the CLI's notice is on the line")
    const historical = (await page.locator("[data-case='historical']").getByTestId("harness-turn-line").textContent())!
    assert.equal(historical.split(label).length - 1, 1, "an old row that holds only the origin says it once")
    assert.equal(await page.locator("article, [data-role='user']").count(), 0)
    assert.deepEqual(errors, [])
  })
}
