import assert from "node:assert/strict"
import test from "node:test"
import { CODEVALANCHE_SETTINGS_MESSAGES_RO as ro } from "../../lib/localization/bundles/roSettings.ts"
import { buildCodevalancheChromiumBundle, openCodevalancheChromiumBundle } from "../_helpers/codevalancheChromiumComponentBundle.mts"

type Fixture = typeof window & { mount(hasKey: boolean): void; sent: unknown[][] }

const script = buildCodevalancheChromiumBundle({
  stubsByModule: {
    "lib/localization/codevalancheLocalizationRuntime": `
      const snapshot = { presentation: {locale:"ro", timeFormat:"system"}, translator: { locale: "ro", formattingLocale: "ro-RO", t: key => (${JSON.stringify(ro)})[key] } }
      exports.getCodevalancheLocalizationSnapshot = exports.useCodevalancheLocalization = () => snapshot
    `,
  },
  entry: `
    import React from "react"
    import { createRoot } from "react-dom/client"
    import { flushSync } from "react-dom"
    import { AiConnectionActionFields } from "@/app/studio/settings/_components/AiConnectionFields"
    const root = createRoot(document.getElementById("root"))
    let round = 0
    window.mount = hasKey => {
      window.sent = []
      const action = { id: "configure-cloud", connectionId: "cvconn_a", label: { key: "settings.aiConnections.compatibleCloudEndpoint" }, applies: "next_run",
        input: "endpoint", publicCloud: true, initialValue: "https://old.example/v1", keyForNewEndpoint: hasKey, run: async () => {} }
      flushSync(() => root.render(<AiConnectionActionFields key={++round} action={action} onSubmit={(...values) => window.sent.push(values)} onCancel={() => window.sent.push(["cancelled"])} />))
    }
    window.__ready = true
  `,
})

test("a new cloud address asks for its own key and the old key is never sent along", async t => {
  const { page, errors } = await openCodevalancheChromiumBundle(t, await script)
  page.setDefaultTimeout(4000)
  const address = page.getByLabel(ro["settings.aiConnections.compatibleCloudEndpoint"] as string)
  const key = page.getByLabel(ro["settings.aiConnections.apiKey"] as string)
  const save = page.getByRole("button", { name: ro["settings.aiConnections.save"] as string })
  const sent = () => page.evaluate(() => (window as Fixture).sent)

  await page.evaluate(() => (window as Fixture).mount(true))
  assert.equal(await key.count(), 0)
  await address.fill("https://new.example/v1")
  await key.waitFor()
  await page.getByText(ro["settings.aiConnections.compatibleCloudKeyForNewEndpoint"] as string).waitFor()
  await save.click()
  assert.deepEqual(await sent(), [])
  await key.fill(" synthetic-new ")
  await save.click()
  assert.deepEqual(await sent(), [["https://new.example/v1", "synthetic-new"]])

  // Cancel sends nothing, and the form opens again on the saved address.
  await page.evaluate(() => (window as Fixture).mount(true))
  await address.fill("https://new.example/v1")
  await key.fill("synthetic-new")
  await page.getByRole("button", { name: ro["settings.aiConnections.cancel"] as string }).click()
  assert.deepEqual(await sent(), [["cancelled"]])
  await page.evaluate(() => (window as Fixture).mount(true))
  assert.equal(await address.inputValue(), "https://old.example/v1")
  assert.equal(await key.count(), 0)

  await page.evaluate(() => (window as Fixture).mount(true))
  await address.fill("https://OLD.example/v1/")
  assert.equal(await key.count(), 0)
  await save.click()
  assert.deepEqual(await sent(), [["https://old.example/v1"]])

  await page.evaluate(() => (window as Fixture).mount(false))
  await address.fill("https://new.example/v1")
  assert.equal(await key.count(), 0)
  await save.click()
  assert.deepEqual(await sent(), [["https://new.example/v1"]])
  assert.deepEqual(errors, [])
})
