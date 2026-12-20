import assert from "node:assert/strict"
import test from "node:test"
import { CodevalancheConfiguredConnectionSchema } from "../lib/ai/codevalancheConfiguredConnections.ts"
import { configuredPresentationFixture, mountConfiguredPresentation, PRIVATE_PRESENTATION_VALUES } from "./_helpers/codevalancheConfiguredPresentationFixture.mts"
const moduleName = "../app/studio/settings/_components/aiConnectionStatePresentation.ts"
const presentation = await import(moduleName).catch(() => null)

test("real configured projection keeps same-brand UUID state independent without a future Projects role", async () => {
  assert.equal(typeof presentation?.describeAiConnectionState, "function", "the actual state renderer must consume finite per-UUID presentation")
  const fixture = await configuredPresentationFixture(), a = presentation!.describeAiConnectionState(fixture.a), b = presentation!.describeAiConnectionState(fixture.b)
  assert.equal(a.statusKey, "settings.aiConnections.state.unknown"); assert.equal(b.statusKey, "settings.aiConnections.state.verified")
  assert.deepEqual(a.axes.map((axis: any) => [axis.labelKey, axis.stateKey]), [
    ["settings.aiConnections.configuration", "settings.aiConnections.state.saved"], ["settings.aiConnections.installation", "settings.aiConnections.state.unknown"],
    ["settings.aiConnections.authentication", "settings.aiConnections.state.unknown"], ["settings.aiConnections.catalogState", "settings.aiConnections.state.not_loaded"],
    ["settings.aiConnections.verification", "settings.aiConnections.state.unknown"], ["settings.aiConnections.policy", "settings.aiConnections.state.allowed"],
    ["settings.aiConnections.credentialSaved", "settings.aiConnections.state.saved"], ["settings.aiConnections.credentialLoaded", "settings.aiConnections.state.not_loaded"],
  ])
  assert.equal(fixture.b.stateVector.auth.state, "authenticated"); assert.equal(fixture.b.stateVector.catalog.state, "discovered")
  assert.equal(fixture.b.stateVector.role.state, "not_qualified"); assert.equal(fixture.b.modelSelection.availability, "unqualified")
  for (const privateValue of PRIVATE_PRESENTATION_VALUES) assert.equal(JSON.stringify(fixture.inventory).includes(privateValue), false)
  assert.equal(CodevalancheConfiguredConnectionSchema.safeParse({ ...fixture.account, email: PRIVATE_PRESENTATION_VALUES[0], plan: PRIVATE_PRESENTATION_VALUES[1] }).success, false)
})

test("actual per-UUID rows and detail never paint A connected from healthy B, and missing observations remain explicit", async t => {
  const { page } = await mountConfiguredPresentation(t)
  // An untested key cannot borrow another instance's current verification.
  assert.match(await page.getByRole("button", { name: "Manage Untested Claude key", exact: true }).innerText(), /Not connected/u)
  assert.doesNotMatch(await page.getByRole("button", { name: "Manage Healthy Claude key", exact: true }).innerText(), /Saved|Not verified/u)
  await page.getByRole("button", { name: "Manage Untested Claude key", exact: true }).click()
  const state = page.getByTestId("ai-connection-state")
  assert.equal(await state.innerText(), "Not connected")
  assert.equal(await state.locator("dt").count(), 0, "the public status is one state")
  // Owner, 30 Oct 2026: the per-axis internal states are no longer painted on the page.
  assert.equal(await page.getByTestId("ai-connection-advanced-state").count(), 0)
  assert.doesNotMatch(await page.locator("body").innerText(), /Projects qualification|Not qualified/u)
  assert.equal(await page.getByRole("button", { name: "Verify", exact: true }).count(), 0, "saved A cannot borrow loaded B's action")
  assert.doesNotMatch(await page.getByTestId("ai-connection-details").innerText(), /Connected|Optional connection|Subscription.*ready/u)
  for (const value of PRIVATE_PRESENTATION_VALUES) assert.equal((await page.content()).includes(value), false)
})

test("public status keeps one copy of existing controls and gives the saved key its own row", async t => {
  const { page } = await mountConfiguredPresentation(t)
  assert.equal(await page.getByRole("radio", { name: "Catalog", exact: true }).count(), 0)
  await page.getByRole("button", { name: "Manage Healthy Claude key", exact: true }).click()
  const details = page.getByTestId("ai-connection-details")
  const status = page.getByTestId("ai-connection-primary-status")
  const apiKey = status.getByTestId("ai-connection-api-key")
  assert.equal(await status.getByRole("button", { name: "Rename", exact: true }).count(), 1)
  assert.equal(await apiKey.getByRole("button", { name: "Remove", exact: true }).getAttribute("data-action-id"), "clear-key")
  assert.equal(await apiKey.getByRole("button", { name: "Replace", exact: true }).getAttribute("data-action-id"), "replace-key")
  assert.equal(await details.locator('button[data-action-id="clear-key"]').count(), 1)
  assert.equal(await details.locator('button[data-action-id="replace-key"]').count(), 1)
  assert.deepEqual(await status.getByTestId("ai-connection-proof").locator("dt").allTextContents(), ["Models"])
  assert.equal(await status.locator("dt").count(), 1, "the public catalog proof is the only definition row")
  assert.equal(await details.getByTestId("ai-connection-advanced").count(), 0, "More is absent when no additional actions remain")
})

test("correction 9: missing account runtime has a working repair on its own detail row", async t => {
  const { page } = await mountConfiguredPresentation(t, { pending: true, missingRuntime: true })
  await page.getByRole("button", { name: "Manage Claude Personal", exact: true }).click()
  const status = page.getByTestId("ai-connection-primary-status")
  assert.equal(await status.getByRole("button", { name: "Back to Connections", exact: true }).count(), 0)
  await status.getByTestId("ai-runtime-install-claude").click()
  assert.deepEqual(await page.evaluate(() => (window as any).__installCalls), ["claude"])
  assert.equal(await page.getByTestId("ai-connection-details").count(), 1)
})

test("official authentication pending/inconclusive never becomes signed-out or execution-qualified", async () => {
  assert.equal(typeof presentation?.describeAiConnectionState, "function")
  for (const authentication of ["checking", "inconclusive", "verified"] as const) {
    const fixture = await configuredPresentationFixture({ authentication }), view = presentation!.describeAiConnectionState(fixture.account)
    assert.equal(fixture.account.stateVector.auth.state, authentication === "checking" ? "pending" : authentication === "verified" ? "authenticated" : "unknown")
    assert.equal(fixture.account.stateVector.probe.state, authentication)
    assert.equal(fixture.account.stateVector.role.state, "not_qualified")
    assert.equal(fixture.account.modelSelection.availability, "unqualified")
    assert.equal(view.facetKey, "settings.aiConnections.facet.authentication")
    for (const value of PRIVATE_PRESENTATION_VALUES) assert.equal(JSON.stringify(fixture.inventory).includes(value), false)
  }
})

test("cold custody and a pending metadata mutation stay explicit without borrowing a healthy peer's loaded state", async t => {
  const { a, b } = await configuredPresentationFixture({ cold: true })
  assert.equal(a.stateVector.credential.saved.state, "saved")
  assert.equal(a.stateVector.credential.loaded.state, "not_loaded")
  assert.equal(a.stateVector.credential.loaded.reason, "runtime_cold")
  assert.equal(a.stateVector.auth.state, "unknown")
  assert.equal(b.stateVector.credential.loaded.state, "not_loaded")
  assert.equal(b.stateVector.role.state, "not_qualified")
  const unobserved = await configuredPresentationFixture({ unobserved: true })
  assert.equal(unobserved.a.stateVector.credential.loaded.state, "unknown")
  assert.equal(unobserved.a.stateVector.credential.loaded.freshness, "unknown")
  assert.equal(unobserved.a.stateVector.credential.loaded.reason, "runtime_not_observed")
  const { page } = await mountConfiguredPresentation(t, { pending: true })
  const row = page.getByRole("button", { name: "Manage Untested Claude key", exact: true })
  assert.match(await row.innerText(), /Not connected/u)
  assert.doesNotMatch(await row.innerText(), /Temporarily unavailable|Not verified|Out of date/u)
  await row.click()
  assert.equal(await page.getByRole("button", { name: "Verify", exact: true }).count(), 0)
  assert.equal(await page.getByRole("button", { name: "Rename", exact: true }).count(), 0)
  assert.equal(await page.locator("button:disabled,[aria-disabled=true]").count(), 0)
})
