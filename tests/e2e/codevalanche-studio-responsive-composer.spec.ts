import crypto from "node:crypto"
import fs from "node:fs/promises"
import os from "node:os"
import path from "node:path"

import { expect, test, type Locator, type Page, type Route } from "@playwright/test"

const E2E_SESSION_SECRET =
  process.env.CODEVALANCHE_SESSION_SECRET || "codevalanche-e2e-session-secret-dev-only"
const CLAUDE_MODEL_ID = "claude:claude-fable-5"

async function installLocalDevSession(page: Page, baseURL: string): Promise<void> {
  const claims = {
    tenantId: "local-dev",
    userId: "local-user",
    displayName: "Responsive Composer E2E",
    email: "responsive-composer-e2e@codevalanche.dev",
    groups: [],
    provider: "local-dev",
    expiresAt: new Date(Date.now() + 60 * 60 * 1000).toISOString(),
    source: "local-dev",
    sourceVersion: null,
  }
  const payload = Buffer.from(JSON.stringify({ claims, jti: crypto.randomUUID(), issuedAtMs: Date.now() })).toString("base64url")
  const signature = crypto.createHmac("sha256", E2E_SESSION_SECRET).update(payload).digest("base64url")
  await page.context().addCookies([{
    name: "codevalanche_session",
    value: `${payload}.${signature}`,
    url: baseURL,
    httpOnly: true,
    sameSite: "Lax",
  }])
}

async function stubModelDiscovery(page: Page): Promise<void> {
  const payload = {
    source: "live",
    degraded: false,
    fallbackReason: null,
    defaultModelId: CLAUDE_MODEL_ID,
    models: [
      { id: "auto", label: "Auto", provider: "auto", tier: "auto", providerStatus: "ready" },
      {
        id: CLAUDE_MODEL_ID,
        label: "Fable 5",
        // The picker only OFFERS a row it can run: the selectable list is
        // filtered by isCodevalancheStudioModelHarnessExecutable, which reads
        // the exact binding (`modelChoice.harnessId`) against the
        // host-attached `harnessAvailability`. A stub carrying neither lands
        // every model in the "cannot run" list with "No native harness on this
        // computer can run …", and there is no row and no submenu to measure —
        // which also makes the result depend on which CLIs the host machine
        // happens to have installed.
        modelChoice: { connectionId: "conn-a", driverId: "claude", modelId: "claude-fable-5", harnessId: "claude-code" },
        harnessAvailability: [{ harnessId: "claude-code", executable: true, reason: null }],
        provider: "anthropic",
        tier: "quality",
        roleLabel: "Claude subscription",
        providerStatus: "ready",
        isDefault: true,
        connections: [
          { connectionId: "conn-a", profileId: "profile-a", alias: "Primary", isActive: true },
          { connectionId: "conn-b", profileId: "profile-b", alias: "Backup", isActive: false },
        ],
      },
      {
        id: "claude-cli:claude-fable-5",
        label: "Fable 5",
        modelChoice: { connectionId: "conn-a", driverId: "claude-cli", modelId: "claude-fable-5", harnessId: "claude-code" },
        harnessAvailability: [{ harnessId: "claude-code", executable: true, reason: null }],
        provider: "anthropic-cli",
        tier: "quality",
        roleLabel: "Claude API",
        providerStatus: "ready",
        connections: [
          { connectionId: "conn-a", profileId: "profile-a", alias: "Primary", isActive: true },
          { connectionId: "conn-b", profileId: "profile-b", alias: "Backup", isActive: false },
        ],
      },
      {
        id: "claude-cli:claude-verse-5",
        label: "Verse 5",
        modelChoice: { connectionId: "conn-a", driverId: "claude-cli", modelId: "claude-verse-5", harnessId: "claude-code" },
        harnessAvailability: [{ harnessId: "claude-code", executable: true, reason: null }],
        provider: "anthropic-cli",
        tier: "quality",
        roleLabel: "Claude subscription",
        providerStatus: "ready",
        connections: [
          { connectionId: "conn-a", profileId: "profile-a", alias: "Primary", isActive: true },
          { connectionId: "conn-b", profileId: "profile-b", alias: "Backup", isActive: false },
        ],
      },
    ],
  }
  const fulfill = async (route: Route) => {
    await route.fulfill({
      status: 200,
      contentType: "application/json",
      body: JSON.stringify(payload),
    })
  }
  await page.route("**/api/codevalanche/models", fulfill)
  await page.route("**/api/codevalanche-desktop/models*", fulfill)
}

/**
 * The dev server's UI-state bench (CodevalancheStudioUiStatePicker, rendered only
 * when NODE_ENV is development) is pinned to the bottom-right corner, and at a
 * 390 px phone width it covers the composer's model control. The shipped build
 * never renders it, so this proof hides it rather than measure a dev overlay.
 */
async function hideDevelopmentUiStateBench(page: Page): Promise<void> {
  await page.addStyleTag({ content: '[data-testid="codevalanche-ui-state-picker"]{display:none !important}' })
}

async function createWorkspace(page: Page, workspaceRoot: string): Promise<string> {
  const created = await page.request.post("/api/codevalanche/workspaces", {
    data: {
      name: "Responsive composer",
      templateId: "general_code_project",
      brief: "Provider-free responsive composer proof.",
      fidelityMode: "close",
      rootDir: workspaceRoot,
    },
  })
  expect(created.status()).toBe(201)
  const payload = await created.json() as { workspace?: { id?: string } }
  const workspaceId = payload.workspace?.id || null
  expect(workspaceId).toBeTruthy()
  return workspaceId!
}

type SettingsPayload = {
  settings: Record<string, unknown> & {
    localization?: Record<string, unknown>
  }
}

async function readDesktopSettings(page: Page): Promise<SettingsPayload> {
  const response = await page.request.get("/api/codevalanche-desktop/settings")
  expect(response.ok()).toBe(true)
  const payload = await response.json() as Partial<SettingsPayload>
  expect(payload.settings).toBeTruthy()
  return payload as SettingsPayload
}

async function writeDesktopSettings(page: Page, settings: SettingsPayload["settings"]): Promise<void> {
  const response = await page.request.put("/api/codevalanche-desktop/settings", { data: settings })
  expect(response.ok()).toBe(true)
}

async function expectInsideViewport(locator: Locator, page: Page): Promise<void> {
  const box = await locator.boundingBox()
  const viewport = page.viewportSize()
  expect(box).toBeTruthy()
  expect(viewport).toBeTruthy()
  expect(box!.x).toBeGreaterThanOrEqual(0)
  expect(box!.y).toBeGreaterThanOrEqual(0)
  expect(box!.x + box!.width).toBeLessThanOrEqual(viewport!.width)
  expect(box!.y + box!.height).toBeLessThanOrEqual(viewport!.height)
}

test.beforeEach(async ({ page, baseURL }) => {
  await installLocalDevSession(page, baseURL!)
})

test("LTR Studio overlays, picker submenu focus and toggle geometry stay viewport safe", async ({ page }) => {
  test.setTimeout(240_000)
  const workspaceRoot = await fs.mkdtemp(path.join(os.tmpdir(), "codevalanche-ltr-shell-"))
  let workspaceId: string | null = null
  let originalSettings: SettingsPayload["settings"] | null = null

  try {
    await stubModelDiscovery(page)
    workspaceId = await createWorkspace(page, workspaceRoot)
    originalSettings = (await readDesktopSettings(page)).settings
    await writeDesktopSettings(page, {
      ...originalSettings,
      localization: { ...originalSettings.localization, uiLocale: "en" },
    })
    await page.setViewportSize({ width: 1_280, height: 800 })
    await page.goto(`/studio?workspaceId=${encodeURIComponent(workspaceId)}&conversationId=draft-new`)
    await hideDevelopmentUiStateBench(page)

    const composer = page.locator("#codevalanche-agent-composer")
    await expect(composer).toBeVisible({ timeout: 120_000 })
    await expect(page.locator("html")).toHaveAttribute("lang", "en")
    await expect(page.locator("html")).toHaveAttribute("dir", "ltr")
    await expect(page.getByTestId("codevalanche-studio-sidebar-identity")).toBeVisible()

    const modelTrigger = page.getByRole("button", { name: /^Select AI model:/ }).first()
    await modelTrigger.click()
    // The picker's direction lives on the surface, not on the list: the portal
    // renders `role="dialog" dir={anchor.direction}` and the `role="menu"`
    // inside it inherits (CodevalancheStudioModelPicker.tsx). Asserting `dir`
    // on the inner list asserts an attribute the product never wrote there.
    const modelSurface = page.getByRole("dialog", { name: "Select AI model" })
    const modelMenu = page.getByRole("menu", { name: "Select AI model" })
    await expect(modelMenu).toBeVisible()
    await expect(modelSurface).toHaveAttribute("dir", "ltr")
    expect(await modelMenu.evaluate((element) => getComputedStyle(element).direction)).toBe("ltr")

    const autoRow = page.getByRole("menuitemradio", { name: "Auto", exact: true })
    const autoTrack = page.getByTestId("codevalanche-model-picker-auto-toggle")
    const autoThumb = page.getByTestId("codevalanche-model-picker-auto-toggle-thumb")
    const ltrUnchecked = await autoThumb.boundingBox()
    const ltrTrack = await autoTrack.boundingBox()
    expect(ltrUnchecked).toBeTruthy()
    expect(ltrTrack).toBeTruthy()
    expect(ltrUnchecked!.x - ltrTrack!.x).toBeLessThan(8)
    await autoRow.click()
    await modelTrigger.click()
    const ltrChecked = await autoThumb.boundingBox()
    expect(ltrChecked).toBeTruthy()
    expect(ltrChecked!.x - ltrTrack!.x).toBeGreaterThan(12)
    await page.keyboard.press("Escape")

    for (const width of [1_280, 390]) {
      await page.setViewportSize({ width, height: width === 390 ? 320 : 800 })
      const overflow = await page.evaluate(() => ({
        clientWidth: document.documentElement.clientWidth,
        scrollWidth: document.documentElement.scrollWidth,
      }))
      expect(overflow.scrollWidth).toBeLessThanOrEqual(overflow.clientWidth + 2)

      // "New task" used to raise a WHERE-does-this-live menu, and this is where
      // that overlay's geometry was measured. The owner removed the menu on
      // 2026-08-31 (CodevalancheStudioConversationSidebar.tsx): one press opens
      // the draft and the project choice stays beside the prompt, so the
      // control is a plain command and raises no overlay at all. The overlay
      // geometry it used to cover is carried below by the picker surfaces.
      const newTaskTrigger = page.getByTestId("sidebar-new-task")
      await expect(newTaskTrigger).toBeVisible()
      await expect(newTaskTrigger).not.toHaveAttribute("aria-haspopup", /./)
      await expectInsideViewport(newTaskTrigger, page)
      await expect(page.locator('[data-slot="dropdown-menu-content"]')).toHaveCount(0)

      await modelTrigger.click()
      await expect(modelMenu).toBeVisible()
      await expect(modelSurface).toHaveAttribute("dir", "ltr")
      await expectInsideViewport(modelSurface, page)

      // A model with more than one connection advertises them on the ROW (the
      // group they open under and the key that opens them); the chevron that
      // also opens them is a sibling disclosure button, never a child of the
      // row, so `aria-expanded` lives there and not on the menuitemradio.
      for (const label of ["Fable 5", "Verse 5"]) {
        const row = page.getByRole("menuitemradio", { name: new RegExp(`^${label}`) }).first()
        await expect(row).toHaveAttribute("data-codevalanche-model-picker-sources-group", /.+/)
        await expect(row).toHaveAttribute("aria-keyshortcuts", "ArrowRight")
        const sourcesToggle = page
          .locator('[data-testid^="codevalanche-model-picker-sources-toggle-"]')
          .first()
        await expect(sourcesToggle).toHaveAttribute("aria-expanded", "false")

        await row.focus()
        await page.keyboard.press("ArrowRight")
        // Under the row, inside the one menu: no second surface.
        const connections = modelMenu.locator("[data-codevalanche-model-picker-connections]")
        await expect(connections).toBeVisible()
        await expect(connections.getByRole("menuitemradio")).not.toHaveCount(0)
        await expect(page.getByTestId("codevalanche-model-picker-sources-panel")).toHaveCount(0)

        // Escape folds the row and hands focus back to it; the model menu
        // stays open (one Escape per level).
        await page.keyboard.press("Escape")
        await expect(connections).toHaveCount(0)
        await expect(row).toBeFocused()
        await expect(modelMenu).toBeVisible()
      }

      await page.keyboard.press("Escape")
    }

  } finally {
    if (originalSettings) await writeDesktopSettings(page, originalSettings).catch(() => undefined)
    await page.goto("about:blank").catch(() => null)
    if (workspaceId) {
      await page.request.delete(`/api/codevalanche/workspaces/${encodeURIComponent(workspaceId)}`).catch(() => null)
    }
    await fs.rm(workspaceRoot, { recursive: true, force: true })
  }
})

test("canonical Settings Arabic keeps Studio RTL and overlays inside the viewport", async ({ page }) => {
  test.setTimeout(240_000)
  const workspaceRoot = await fs.mkdtemp(path.join(os.tmpdir(), "codevalanche-arabic-shell-"))
  let workspaceId: string | null = null
  let originalSettings: SettingsPayload["settings"] | null = null

  try {
    await stubModelDiscovery(page)
    workspaceId = await createWorkspace(page, workspaceRoot)
    originalSettings = (await readDesktopSettings(page)).settings
    await writeDesktopSettings(page, {
      ...originalSettings,
      localization: { ...originalSettings.localization, uiLocale: "ar" },
    })
    await page.goto(`/studio?workspaceId=${encodeURIComponent(workspaceId)}&conversationId=draft-new`)
    await hideDevelopmentUiStateBench(page)

    const composer = page.locator("#codevalanche-agent-composer")
    await expect(composer).toBeVisible({ timeout: 120_000 })
    await expect(page.locator("html")).toHaveAttribute("lang", "ar")
    await expect(page.locator("html")).toHaveAttribute("dir", "rtl")

    for (const viewport of [
      { width: 1_280, height: 800 },
      { width: 640, height: 720 },
      { width: 390, height: 720 },
    ]) {
      await page.setViewportSize(viewport)
      const overflow = await page.locator("html").evaluate((element) => ({
        scrollWidth: element.scrollWidth,
        clientWidth: element.clientWidth,
      }))
      expect(overflow.scrollWidth).toBeLessThanOrEqual(overflow.clientWidth + 2)
      await expect(composer).toBeVisible()
    }

    await page.setViewportSize({ width: 640, height: 720 })
    const modelTrigger = page.getByRole("button", { name: /^حدد نموذج الذكاء الاصطناعي:/ }).first()
    await modelTrigger.click()
    // Same shape as LTR: `dir` is declared on the picker's role=dialog surface
    // and the role=menu inside inherits it.
    const modelSurface = page.getByRole("dialog", { name: "حدد نموذج الذكاء الاصطناعي" })
    const modelMenu = page.getByRole("menu", { name: "حدد نموذج الذكاء الاصطناعي" })
    await expect(modelMenu).toBeVisible()
    await expect(modelSurface).toHaveAttribute("dir", "rtl")
    expect(await modelMenu.evaluate((element) => getComputedStyle(element).direction)).toBe("rtl")
    const bounds = await modelSurface.boundingBox()
    expect(bounds).toBeTruthy()
    expect(bounds!.x).toBeGreaterThanOrEqual(0)
    expect(bounds!.x + bounds!.width).toBeLessThanOrEqual(642)
    expect(bounds!.y).toBeGreaterThanOrEqual(0)
    expect(bounds!.y + bounds!.height).toBeLessThanOrEqual(722)
  } finally {
    if (originalSettings) await writeDesktopSettings(page, originalSettings).catch(() => undefined)
    await page.goto("about:blank").catch(() => null)
    if (workspaceId) {
      await page.request.delete(`/api/codevalanche/workspaces/${encodeURIComponent(workspaceId)}`).catch(() => null)
    }
    await fs.rm(workspaceRoot, { recursive: true, force: true })
  }
})
