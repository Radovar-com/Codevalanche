import { test, expect } from "@playwright/test"
import path from "node:path"
import { getEnvironment } from "../../lib/config/environment.ts"
import { PLAYLIST_TEST_IDS as ids } from "../../components/ui/test-ids"
import { StachetaApp } from "./aplicatie"
import { enterGuest, response } from "../lib/user-journeys"

// Opt-in smoke test for a new, isolated Windows guest profile without gh on PATH.
// Kept separate from the release playlist, which owns its own launch and account.
test("Plugins opens setup, refuses incomplete credentials and works without GitHub CLI", async () => {
  const { STACHETA_REZULTATE: results, STACHETA_APPDATA, STACHETA_EXE } = getEnvironment()
  if (!results || !STACHETA_APPDATA || !STACHETA_EXE) throw Error("Missing isolated test paths")
  const app = await StachetaApp.launch(4)
  try {
    const pulse = await app.pulse()
    expect(pulse.testMode).toBe(true)
    console.log("Boot", pulse.version, pulse.testMode)
    await enterGuest(app)
    const route = "/api/codevalanche-desktop/plugins"
    const snapshot = await response(app, route)
    expect(snapshot.ok).toBe(true)
    const catalog = snapshot.data.catalog as { id: string, connect?: { state?: string, reason?: string }, requiresDiscovery?: boolean }[]
    console.log("Registry", snapshot.status, catalog.length)
    expect(catalog.find(row => row.id === "github")?.connect?.state).toBe("token")
    expect(catalog.find(row => row.id === "gmail")?.connect?.reason).toBe("google_desktop")
    expect(catalog.find(row => row.id === "data-analytics")?.requiresDiscovery).toBe(true)
    for (const action of ["connect_github", "read_figma_frame"]) {
      const check = await response(app, route, "POST", { action, secret: "bad" })
      console.log("Refused incomplete request", action, check.status)
      expect(check.status).toBe(400)
    }

    const page = app.page
    page.setDefaultTimeout(15500)
    const capture = (name: string) => page.screenshot({ path: path.join(results, name + ".png"), animations: "disabled" })
    await page.getByTestId(ids.settingsOpen)
      .or(page.getByTestId(ids.sidebar).getByRole("button", { name: /^(Settings|Setări)$/u }))
      .filter({ visible: true }).first().click()
    await page.locator("#codevalanche-settings-tab-plugins").click()
    await page.getByTestId("codevalanche-plugin-install-github").waitFor()
    const vercel = page.getByTestId("vercel-settings")
    await expect(vercel.getByRole("button")).toBeVisible()
    await expect(page.getByTestId("vercel-retry")).toHaveCount(0)
    await expect(page.getByRole("heading", { name: /^(Connected services|Servicii conectate)$/u })).toHaveCount(1, { timeout: 2000 })
    await capture("plugins")
    await vercel.getByRole("button").click()
    const service = await response(app, "/api/codevalanche-desktop/vercel")
    console.log("Vercel", service.status, service.data?.ok, "publishing available", service.data?.installed)
    expect(service.status).toBe(200)
    expect(service.data?.ok).toBe(true)
    expect(service.data?.authenticated).toBe(false)
    const field = service.data.installed ? page.locator('input[type="password"]') : page.locator("pre", { hasText: "npm install -g vercel@" })
    const guide = page.getByRole("dialog").filter({ has: field }).last()
    await expect(guide).toBeVisible()
    if (!service.data.installed) {
      await expect(guide.getByRole("heading", { name: /Vercel/u })).toBeVisible()
      await expect(guide.locator("input")).toHaveCount(0)
    }
    await capture("vercel")
    await page.keyboard.press("Escape")
    await expect(guide).toHaveCount(0)
    await page.getByTestId("codevalanche-plugin-install-github").click()
    await page.getByTestId("github-secret").waitFor()
    await page.getByTestId("github-repo").fill("team/project")
    await page.mouse.move(30, 40)
    await capture("github")
    await page.keyboard.press("Escape")
    await page.getByTestId("github-secret").waitFor({ state: "detached" })
    await page.getByTestId("codevalanche-plugin-connect-gmail").click()
    await page.getByTestId("google-desktop-json").waitFor()
    await capture("google")
    await page.keyboard.press("Escape")
    await page.getByTestId("google-desktop-json").waitFor({ state: "detached" })
  } finally {
    await app.stop()
  }
})