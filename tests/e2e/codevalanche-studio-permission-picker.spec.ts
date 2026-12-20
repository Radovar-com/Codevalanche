/**
 * The permission picker, in the running app.
 *
 * The model catalog and the permission catalog are both stubbed at the network
 * boundary: this journey is about what the composer OFFERS and which row opens
 * selected, and neither question needs a signed-in Claude Code or a Codex
 * binary on the host. Everything below the stub — the picker component, the
 * precedence resolver, the locale bundles, the keyboard handling — is the
 * shipped wiring.
 *
 * It writes one screenshot per harness under `scratchpad/permission-picker/`,
 * which is ignored, so the owner can see both menus without starting anything.
 */
import crypto from "node:crypto"
import fs from "node:fs/promises"
import os from "node:os"
import path from "node:path"

import { expect, test, type Page, type Route } from "@playwright/test"

const E2E_SESSION_SECRET =
  process.env.CODEVALANCHE_SESSION_SECRET || "codevalanche-e2e-session-secret-dev-only"

const SCREENSHOT_DIR = path.join(process.cwd(), "scratchpad", "permission-picker")

const CLAUDE_MODEL_ID = "claude-cli:claude-fable-5"
const CODEX_MODEL_ID = "codex:gpt-5.6-sol"

const CLAUDE_PROFILES = ["manual", "dontAsk", "bypassPermissions", "plan", "acceptEdits", "auto"]
const CODEX_PROFILES = [":read-only", ":workspace", ":danger-full-access"]

async function installLocalDevSession(page: Page, baseURL: string): Promise<void> {
  const claims = {
    tenantId: "local-dev",
    userId: "local-user",
    displayName: "Permission Picker E2E",
    email: "permission-picker-e2e@codevalanche.dev",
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

function modelPayload(defaultModelId: string) {
  return {
    source: "live",
    degraded: false,
    fallbackReason: null,
    defaultModelId,
    // The renderer fails closed on harness executability: a model whose exact
    // harness cannot run here is omitted from the picker, so the stub carries
    // the host verdict the real route computes.
    harnessExecutability: {
      packaged: false,
      entries: [
        { harnessId: "claude-code", executable: true, reason: null },
        { harnessId: "codex", executable: true, reason: null },
      ],
    },
    models: [
      {
        id: CLAUDE_MODEL_ID,
        label: "Fable 5",
        provider: "anthropic-cli",
        tier: "quality",
        roleLabel: "Claude subscription",
        providerStatus: "ready",
        isDefault: defaultModelId === CLAUDE_MODEL_ID,
        modelChoice: {
          connectionId: "claude-subscription",
          driverId: "anthropic-cli",
          modelId: "claude-fable-5",
          harnessId: "claude-code",
        },
      },
      {
        id: CODEX_MODEL_ID,
        label: "GPT-5.6 Sol",
        provider: "codex",
        tier: "quality",
        roleLabel: "Codex subscription",
        providerStatus: "ready",
        isDefault: defaultModelId === CODEX_MODEL_ID,
        modelChoice: {
          connectionId: "codex-subscription",
          driverId: "codex",
          modelId: "gpt-5.6-sol",
          harnessId: "codex",
        },
      },
    ],
  }
}

/** What each stubbed harness reports it starts in: Claude Code's "Manual" (`default`), Codex's read-only row. */
const HARNESS_OWN_MODE: Record<string, unknown> = {
  "claude-code": { harnessId: "claude-code", modeId: "default" },
  codex: { harnessId: "codex", modeId: ":read-only", approvalPolicy: "on-request", approvalsReviewer: "user" },
}

async function stubCatalogs(page: Page, defaultModelId: string): Promise<void> {
  const models = async (route: Route) => {
    await route.fulfill({
      status: 200,
      contentType: "application/json",
      body: JSON.stringify(modelPayload(defaultModelId)),
    })
  }
  await page.route("**/api/codevalanche/models", models)
  await page.route("**/api/codevalanche-desktop/models*", models)
  await page.route("**/api/codevalanche-desktop/permissions*", async (route) => {
    const url = new URL(route.request().url())
    const harnessId = url.searchParams.get("harnessId") || ""
    // Owner, 11 Oct 2026: the mode each harness says it starts in, asked apart.
    if (url.searchParams.get("part") === "harness-mode") {
      await route.fulfill({
        status: 200,
        contentType: "application/json",
        body: JSON.stringify({ ok: true, harnessId, mode: HARNESS_OWN_MODE[harnessId] ?? null }),
      })
      return
    }
    const profiles = harnessId === "claude-code"
      ? CLAUDE_PROFILES
      : harnessId === "codex"
        ? CODEX_PROFILES
        : []
    await route.fulfill({
      status: 200,
      contentType: "application/json",
      body: JSON.stringify({
        ok: true,
        harnessId,
        providerSupported: profiles.length > 0,
        profiles: profiles.map((id) => ({ id, description: id, allowed: true })),
      }),
    })
  })
}

async function createWorkspace(page: Page, workspaceRoot: string, name: string): Promise<string> {
  const created = await page.request.post("/api/codevalanche/workspaces", {
    data: {
      name,
      templateId: "general_code_project",
      brief: "Provider-free permission picker proof.",
      fidelityMode: "close",
      rootDir: workspaceRoot,
    },
  })
  expect(created.status()).toBe(201)
  const payload = await created.json() as { workspace?: { id?: string } }
  expect(payload.workspace?.id).toBeTruthy()
  return payload.workspace!.id!
}

type SettingsPayload = { settings: Record<string, unknown> & { localization?: Record<string, unknown> } }

/** The picker's copy is asserted in English, so the profile is pinned to it. */
async function useEnglishLocale(page: Page): Promise<void> {
  const response = await page.request.get("/api/codevalanche-desktop/settings")
  expect(response.ok()).toBe(true)
  const payload = await response.json() as Partial<SettingsPayload>
  expect(payload.settings).toBeTruthy()
  const settings = payload.settings!
  const written = await page.request.put("/api/codevalanche-desktop/settings", {
    data: { ...settings, localization: { ...settings.localization, uiLocale: "en" } },
  })
  expect(written.ok()).toBe(true)
}

async function selectModel(page: Page, label: string): Promise<void> {
  const modelTrigger = page.getByRole("button", { name: /^Select AI model:/ }).first()
  await expect(modelTrigger).toBeVisible({ timeout: 120_000 })
  await modelTrigger.click()
  const row = page.getByRole("menuitemradio", { name: new RegExp(label) }).first()
  await expect(row).toBeVisible({ timeout: 30_000 })
  await row.click()
  await expect(page.getByRole("menu", { name: "Select AI model" })).toHaveCount(0)
}

async function openPermissionMenu(page: Page) {
  const trigger = page.getByTestId("codevalanche-native-permission-picker")
  await expect(trigger).toBeVisible({ timeout: 120_000 })
  await trigger.click()
  // Radix labels the content from its trigger, so the menu is named by the
  // harness and the mode the composer opened on.
  const menu = page.getByRole("menu", { name: /permission:/ })
  await expect(menu).toBeVisible()
  return { trigger, menu }
}

async function openStudio(page: Page, workspaceId: string): Promise<void> {
  await page.setViewportSize({ width: 1_280, height: 800 })
  await page.goto(`/studio?workspaceId=${encodeURIComponent(workspaceId)}&conversationId=draft-new`)
  await expect(page.locator("#codevalanche-agent-composer")).toBeVisible({ timeout: 120_000 })
}

test.beforeEach(async ({ page, baseURL }) => {
  await installLocalDevSession(page, baseURL!)
  await fs.mkdir(SCREENSHOT_DIR, { recursive: true })
})

test("Claude Code offers exactly its five modes, with the mode Claude Code reports checked", async ({ page }) => {
  test.setTimeout(240_000)
  const workspaceRoot = await fs.mkdtemp(path.join(os.tmpdir(), "codevalanche-permission-claude-"))
  await stubCatalogs(page, CLAUDE_MODEL_ID)
  await useEnglishLocale(page)
  const workspaceId = await createWorkspace(page, workspaceRoot, "Permission picker (Claude Code)")
  await openStudio(page, workspaceId)
  await selectModel(page, "Fable 5")

  // Nothing ever picked: the composer shows the mode Claude Code itself reports
  // (owner, 11 Oct 2026); its "Manual" is `default`, and that row is checked.
  const { trigger, menu } = await openPermissionMenu(page)
  await expect(trigger).toHaveAttribute("data-permission-mode", "default")
  await expect(trigger).toHaveAttribute("data-permission-source", "harness")
  await expect(trigger).toContainText("Manual")

  const rows = menu.getByRole("menuitemradio")
  await expect(rows).toHaveCount(5)
  await expect(rows.nth(0)).toContainText("Auto")
  await expect(rows.nth(0)).toContainText("Claude handles permission decisions")
  await expect(rows.nth(1)).toContainText("Manual")
  await expect(rows.nth(1)).toHaveAttribute("aria-checked", "true")
  await expect(rows.nth(1)).toContainText("Always ask before making changes")
  await expect(rows.nth(2)).toContainText("Accept edits")
  await expect(rows.nth(2)).toContainText("Automatically accept all file edits")
  await expect(rows.nth(3)).toContainText("Plan")
  await expect(rows.nth(3)).toContainText("Create a plan before making changes")
  await expect(rows.nth(4)).toContainText("Bypass permissions")
  await expect(rows.nth(4)).toContainText("Accepts all permissions")
  // dontAsk is advertised by the runtime above and must not be on the menu.
  await expect(menu).not.toContainText("Don’t ask")
  await expect(menu).not.toContainText("Harness default")
  await expect(menu.getByTestId("codevalanche-native-permission-default-chip")).toHaveCount(0)

  await menu.screenshot({ path: path.join(SCREENSHOT_DIR, "claude-code.png") })

  // Digits select; the trigger moves to the mode the digit names.
  await page.keyboard.press("3")
  await expect(menu).toHaveCount(0)
  await expect(trigger).toHaveAttribute("data-permission-mode", "acceptEdits")
  await expect(trigger).toContainText("Accept edits")

  await fs.rm(workspaceRoot, { recursive: true, force: true, maxRetries: 10, retryDelay: 200 })
})

test("Codex keeps its own order, and Full access is the warning tone in menu and trigger", async ({ page }) => {
  test.setTimeout(240_000)
  const workspaceRoot = await fs.mkdtemp(path.join(os.tmpdir(), "codevalanche-permission-codex-"))
  await stubCatalogs(page, CODEX_MODEL_ID)
  await useEnglishLocale(page)
  const workspaceId = await createWorkspace(page, workspaceRoot, "Permission picker (Codex)")
  await openStudio(page, workspaceId)
  await selectModel(page, "5.6 Sol")

  // Nothing ever picked: Codex's own read-only profile with its own approval
  // settings is exactly the "Ask for approval" row, so that row is checked.
  const { trigger, menu } = await openPermissionMenu(page)
  await expect(trigger).toHaveAttribute("data-permission-mode", ":read-only")
  await expect(trigger).toHaveAttribute("data-permission-source", "harness")

  const rows = menu.getByRole("menuitemradio")
  await expect(rows).toHaveCount(3)
  await expect(rows.nth(0)).toContainText("Ask for approval")
  // Q80 (lot D, D4): the read-only row asks before every change, so it says so.
  await expect(rows.nth(0)).toContainText("Asks you before each action that changes files or uses the internet")
  await expect(rows.nth(1)).toContainText("Approve for me")
  await expect(rows.nth(1)).toContainText("Only ask for actions detected as potentially unsafe")
  await expect(rows.nth(0)).toHaveAttribute("aria-checked", "true")
  await expect(rows.nth(2)).toContainText("Full access")
  await expect(rows.nth(2)).toContainText("Unrestricted access to the internet and any file on your computer")
  await expect(rows.nth(2)).toHaveAttribute("data-permission-tone", "warning")
  // No raw runtime id is ever presented as copy.
  await expect(menu).not.toContainText(":danger-full-access")
  await expect(menu).not.toContainText("Harness default")

  await menu.screenshot({ path: path.join(SCREENSHOT_DIR, "codex.png") })

  await rows.nth(2).click()
  await expect(menu).toHaveCount(0)
  await expect(trigger).toHaveAttribute("data-permission-tone", "warning")
  await expect(trigger).toContainText("Full access")
  await trigger.screenshot({ path: path.join(SCREENSHOT_DIR, "codex-full-access-trigger.png") })

  await fs.rm(workspaceRoot, { recursive: true, force: true, maxRetries: 10, retryDelay: 200 })
})
