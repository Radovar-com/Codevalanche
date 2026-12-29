import assert from "node:assert/strict"
import test from "node:test"
import { changesAnswer } from "../_helpers/gitChangesPanelFixture.mts"
import { bundleGitPanel, launchGitPanelBrowser, mountGitPanel } from "../_helpers/gitPanelMountedFixture.mts"
import { onboardingBrowserCss } from "../components/onboardingBrowserFixture.mts"
import { shotsFolder } from "../_helpers/shotsFolder.mts"

test("Git keeps History discoverable beside Refresh, Maximize and Close when a 420px pane narrows to 320px", async t => {
  const script = await bundleGitPanel(`
    import { createRoot } from "react-dom/client"
    import { CodevalancheStudioGitChangesPanel } from "@/app/studio/_components/CodevalancheStudioGitChangesPanel"
    import { CodevalancheStudioPaneControls } from "@/app/studio/_components/CodevalancheStudioPaneChrome"
    const controls = <CodevalancheStudioPaneControls kind="changes" name="Changes" maximized={false}
      onClose={() => {}} onToggleMaximized={() => {}} />
    createRoot(document.getElementById("root")).render(
      <div className="flex h-screen min-h-0 flex-col overflow-hidden">
        <CodevalancheStudioGitChangesPanel workspaceId="demo" headerControls={controls} />
      </div>)
  `)
  const { page, calls, errors } = await mountGitPanel(await launchGitPanelBrowser(t), script, changesAnswer)
  await page.setViewportSize({ width:420, height:680 })
  await page.addStyleTag({ content:await onboardingBrowserCss() })
  await page.getByTestId("git-changes-summary").waitFor()
  await page.evaluate(() => document.fonts.ready.then(() => undefined))
  const tabs = page.getByTestId("git-changes-tabs")
  const clipped: string[] = []
  async function inspect(step: number) {
    const bounds = await tabs.evaluate(strip => {
      const area = strip.getBoundingClientRect()
      const buttons = [...document.querySelectorAll<HTMLElement>(".cv-studio-panel-header button")]
      return buttons.map(button => {
        const tab = button.getAttribute("role") === "tab"
        const rect = button.getBoundingClientRect()
        const label = button.querySelector("[data-pane-tab-label]")
        const fits = rect.left >= (tab ? area.left : 0) - 0.5 && rect.right <= (tab ? area.right : innerWidth) + 0.5
          && (!label || label.scrollWidth <= label.clientWidth + 1)
          && button.contains(document.elementFromPoint(rect.left + rect.width / 2, rect.top + rect.height / 2))
        return { name:button.getAttribute("aria-label") ?? button.dataset.testid, fits, left:rect.left, right:rect.right }
      })
    })
    t.diagnostic(JSON.stringify({step, bounds}))
    assert.equal(bounds.length, 7)
    for (const b of bounds) if (!b.fits) clipped.push(step + " " + b.name)
    if (shotsFolder) await page.screenshot({path:shotsFolder + "/history-tabs-" + step + ".png", animations:"disabled"})
  }
  await inspect(1)
  await page.setViewportSize({ width:320, height:680 })
  await inspect(2)
  const changes = tabs.getByRole("tab", {name:"Changes"})
  const history = tabs.getByRole("tab", {name:"History"})
  await changes.press("End")
  await page.getByTestId("git-history-empty").waitFor()
  assert.ok(await history.evaluate(el => document.activeElement === el && el.getAttribute("aria-selected") === "true"))
  await inspect(3)
  await page.keyboard.press("Home")
  await page.getByTestId("git-changes-summary").waitFor()
  assert.ok(await changes.evaluate(el => document.activeElement === el && el.getAttribute("aria-selected") === "true"))
  await inspect(4)
  assert.equal(calls.filter(c => c.method === "GET" && c.query.view === "history").length, 1)
  assert.equal(calls.filter(c => c.method === "POST").length, 0)
  assert.deepEqual(errors, [])
  assert.deepEqual(clipped, [], "no clipped or covered tab or pane control")
})
