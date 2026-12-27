import assert from "node:assert/strict"
import { readFileSync } from "node:fs"
import test from "node:test"
import { bundleGitPanel, launchGitPanelBrowser, mountGitPanel } from "../_helpers/gitPanelMountedFixture.mts"

const recorded = JSON.parse(readFileSync(new URL("../fixtures/fn7-l7b/accounts-node.json", import.meta.url), "utf8")) as
  { cases: { steps: { expected: { body: string } }[] }[] }
const overview = JSON.parse(recorded.cases[0]!.steps[0]!.expected.body) as Record<string, unknown>

for (const name of ["AccountV2Page", "LegacyAccountPage"]) {
  test(`${name}: an account that cannot be read whole is an error with a way to try again, not half a page`, async t => {
    const script = await bundleGitPanel(`
      import { createRoot } from "react-dom/client"
      import Page from "@/app/account/${name}"
      createRoot(document.getElementById("root")).render(<Page/>)
    `)
    const browser = await launchGitPanelBrowser(t)
    const mount = (body: unknown) => mountGitPanel(browser, script, ({ path }) =>
      ({ body: path === "/api/codevalanche/accounts" ? body : { ok: true, signup: false, enabledBrokers: [] } }))

    const shown = await mount({ ...overview, addedLater: 1 })
    await shown.page.getByRole("heading", { name: "Synthetic Person" }).waitFor()
    assert.equal(await shown.page.getByText("Synthetic Agent/1.0").count(), 1)
    assert.deepEqual(shown.errors, [])

    const { sessions: _sessions, devices: _devices, ...partial } = overview
    const refused = await mount(partial)
    await refused.page.getByText("The account response could not be verified. Please try again.").waitFor()
    assert.equal(await refused.page.getByRole("heading", { name: "Synthetic Person" }).count(), 0)
    assert.equal(await refused.page.getByRole("button", { name: "Try again" }).count(), 1)
    assert.deepEqual(refused.errors, [])
  })
}
