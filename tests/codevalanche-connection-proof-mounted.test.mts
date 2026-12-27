import { listCodevalancheLocaleBundles } from "../lib/localization/codevalancheLocaleBundleRegistry.ts"
import assert from "node:assert/strict"
import test from "node:test"
import { CODEVALANCHE_SETTINGS_MESSAGES_RO as ro } from "./helpers/localizedTexts.mts"
import { buildCodevalancheChromiumBundle, openCodevalancheChromiumBundle } from "./_helpers/codevalancheChromiumComponentBundle.mts"
import { connectionProofCopy } from "../lib/localization/codevalancheConnectionProofCopy.ts"
import { CODEVALANCHE_UI_LOCALE_TAGS } from "../lib/localization/codevalancheLocaleCatalog.ts"
import { loadCodevalancheLocaleBundle } from "../lib/localization/codevalancheLocaleBundleRegistry.ts"

// Every language is read below; the app itself downloads only the chosen one.
await listCodevalancheLocaleBundles()

type Fixture = typeof window & {
  mount(replies: unknown[], allowed?: boolean): void
  calls: Array<{ intent: string; expectedEndpoint?: string; model?: string }>
  signal: AbortSignal
  complete(): void
  unmount(): void
}

const endpoint = "http://127.0.0.1:1234/v1"
const probe = "private-details@invalid.example"
const script = buildCodevalancheChromiumBundle({
  stubsByModule: {
    "lib/localization/codevalancheLocalizationRuntime": `
      const snapshot = { presentation: {locale:"ro", timeFormat:"system"}, translator: { locale: "ro", formattingLocale: "ro-RO", t: key => (${JSON.stringify(ro)})[key] } }
      exports.getCodevalancheLocalizationSnapshot = exports.useCodevalancheLocalization = () => snapshot
    `,
    "app/studio/settings/_components/SettingsProviderCatalogState":
      "exports.useCodevalancheSettingsProviderCatalogSnapshot = () => window.snapshot",
  },
  entry: `
    import React from "react"
    import { createRoot } from "react-dom/client"
    import { loadCodevalancheLocaleBundle } from "@/lib/localization/codevalancheLocaleBundleRegistry"
    import { AiConnectionProof } from "@/app/studio/settings/_components/AiConnectionProof"
    const root = createRoot(document.getElementById("root"))
    const axis = {state: "unknown"}
    const entry = {
      kind: "local", driverId: "lmstudio", connectionId: "cvconn_aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa",
      stateVector: {freshness: "current", policy: {state: "allowed"}, install: axis, auth: axis,
        credential: {saved: axis, loaded: axis}, probe: axis, configuration: axis, catalog: axis},
      modelReferences: [{modelId: "lmstudio:sample", source: "live-discovery"}]
    }
    window.snapshot = { answerError: null, providers: [{providerId: entry.driverId, catalogState: "fresh"}],
      presentation: {configuredConnectionInventory: {entries: [entry]}} }
    window.calls = []
    const transport = async (url, init) => {
      if (url !== "/api/codevalanche-desktop/connections/local-generation" || init.method !== "POST") throw Error("wrong route")
      window.calls.push(JSON.parse(init.body))
      const [status, value] = window.replies.shift()
      if (status === "timeout") throw new DOMException("${probe}", "TimeoutError")
      if (status === "wait") return new Promise(resolve => {
        window.complete = () => resolve(Response.json(value, {status: 502}))
        window.signal = init.signal
      })
      return Response.json(value, {status})
    }
    window.mount = (replies, allowed = true) => {
      window.replies = replies
      const vector = {...entry.stateVector, policy: {state: allowed ? "allowed" : "disabled"}}
      root.render(<AiConnectionProof entry={{...entry, stateVector: vector}} fetchImpl={transport} />)
    }
    window.unmount = () => root.unmount()
    // As the app does: the chosen language is loaded before the first draw.
    loadCodevalancheLocaleBundle("ro").then(() => { window.__ready = true })
  `,
})
const read = [200, { ok: true, endpoint, proof: null }]
const refused = [502, { ok: false, error: "local_generation_unconfirmed", detail: probe }]
const changed = [409, { ok: false, error: "local_generation_connection_changed", endpoint: probe }]

test("local generation explains an unconfirmed response and timeout, with one explicit retry per click", async t => {
  const { page, errors } = await openCodevalancheChromiumBundle(t, await script)
  page.setDefaultTimeout(4000)
  await page.evaluate(replies => (window as Fixture).mount(replies), [
    read, refused, ["timeout"], [200, { ok: true, endpoint, proof: {model: "sample", observedAtMs: 1700000000000} }],
  ])
  const retry = page.getByRole("button", { name: "Încearcă din nou" })
  const alert = page.getByRole("alert")
  await page.getByRole("button", { name: "Testează generarea" }).click()
  assert.match(await alert.innerText(), /serverul local.*modelul/u)
  assert.equal((await page.locator("body").innerText()).includes(probe), false)
  await retry.click()
  assert.equal(await alert.innerText(), ro["settings.aiConnections.operationTimedOut"])
  await retry.click()
  await page.getByText("sample", { exact: true }).waitFor()
  assert.equal(await alert.count(), 0)
  const calls = await page.evaluate(() => (window as Fixture).calls)
  assert.deepEqual(calls.map(request => request.intent), ["read", "generate", "generate", "generate"])
  assert.equal(calls[1].expectedEndpoint, endpoint)
  assert.equal(calls[1].model, "sample")
  assert.deepEqual(calls[1], calls[2])
  assert.deepEqual(calls[1], calls[3])
  assert.deepEqual(errors, [])
})

test("a changed connection discards the old address and retries only the read", async t => {
  const { page, errors } = await openCodevalancheChromiumBundle(t, await script)
  page.setDefaultTimeout(4000)
  const next = "http://127.0.0.1:8080/v1"
  await page.evaluate(replies => (window as Fixture).mount(replies), [
    read, changed, [200, { ok: true, endpoint: next, proof: null }], refused,
  ])
  const generate = page.getByRole("button", { name: "Testează generarea" })
  await generate.click()
  assert.match(await page.getByRole("alert").innerText(), /Conexiunea s-a schimbat/u)
  const pageText = await page.locator("body").innerText()
  assert.equal(pageText.includes(endpoint) || pageText.includes(probe), false)
  await page.getByRole("button", { name: "Încearcă din nou" }).click()
  await page.getByText(next, { exact: true }).waitFor()
  assert.deepEqual(await page.evaluate(() => (window as Fixture).calls.map(call => call.intent)), ["read", "generate", "read"])
  await generate.click()
  await page.getByRole("alert").waitFor()
  assert.equal(await page.evaluate(() => (window as Fixture).calls.at(-1)?.expectedEndpoint), next)
  assert.deepEqual(errors, [])
})

test("a timed out read can retry without authorizing generation on a disabled connection", async t => {
  const { page, errors } = await openCodevalancheChromiumBundle(t, await script)
  page.setDefaultTimeout(4000)
  await page.evaluate(replies => (window as Fixture).mount(replies, false), [["timeout"], read])
  assert.equal(await page.getByRole("alert").innerText(), ro["settings.aiConnections.operationTimedOut"])
  await page.getByRole("button", { name: "Încearcă din nou" }).click()
  await page.getByText(endpoint, { exact: true }).waitFor()
  assert.deepEqual(await page.evaluate(() => (window as Fixture).calls.map(call => call.intent)), ["read", "read"])
  assert.equal(await page.getByRole("button").count(), 0)
  assert.deepEqual(errors, [])
})

test("unknown errors never display private response data or replace a confirmed receipt", async t => {
  const { page, errors } = await openCodevalancheChromiumBundle(t, await script)
  page.setDefaultTimeout(4000)
  await page.evaluate(replies => (window as Fixture).mount(replies), [
    [200, {ok: true, endpoint, proof: {model: "sample", observedAtMs: 1700000000000}}],
    [502, {ok: false, error: probe, message: probe, endpoint: probe}],
  ])
  await page.getByRole("button", { name: "Testează generarea" }).click()
  assert.equal(await page.getByRole("alert").innerText(), ro["settings.aiConnections.operationFailed"])
  assert.equal(await page.getByText("sample", { exact: true }).count(), 1)
  assert.equal((await page.locator("body").innerText()).includes(probe), false)
  assert.deepEqual(errors, [])
})

test("a second click shares the pending generation and closing cancels without a late error", async t => {
  const { page, errors } = await openCodevalancheChromiumBundle(t, await script)
  page.setDefaultTimeout(4000)
  await page.evaluate(replies => (window as Fixture).mount(replies), [read, ["wait", refused[1]]])
  await page.getByRole("button", { name: "Testează generarea" }).click()
  await page.getByRole("button").click()
  assert.equal(await page.evaluate(() => (window as Fixture).calls.length), 2)
  assert.equal(await page.evaluate(() => {
    const fixture = window as Fixture
    fixture.unmount()
    fixture.complete()
    return fixture.signal.aborted
  }), true)
  assert.equal(await page.getByRole("alert").count(), 0)
  assert.deepEqual(errors, [])
})

test("all 17 interface languages explain both failures and own retry and timeout labels", async () => {
  assert.ok(CODEVALANCHE_UI_LOCALE_TAGS.length >= 18)
  const english = connectionProofCopy("en")
  for (const locale of CODEVALANCHE_UI_LOCALE_TAGS) {
    const copy = connectionProofCopy(locale)
    assert.ok(copy.unconfirmed.trim() && copy.changed.trim())
    if (locale !== "en") {
      assert.notEqual(copy.unconfirmed, english.unconfirmed)
      assert.notEqual(copy.changed, english.changed)
    }
    const bundle = await loadCodevalancheLocaleBundle(locale)
    assert.ok(bundle)
    assert.ok(bundle.messages["settings.aiConnections.operationTimedOut"])
    assert.ok(bundle.messages["settings.aiConnections.retry"])
  }
})
