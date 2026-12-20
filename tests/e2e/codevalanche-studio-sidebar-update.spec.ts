import crypto from "node:crypto"
import fs from "node:fs/promises"
import os from "node:os"
import path from "node:path"

import { expect, test, type Page } from "@playwright/test"
import { createCodevalancheDesktopUpdateSettings } from "../../lib/desktop/updates/codevalancheDesktopUpdateAutoDownload.ts"

const E2E_SESSION_SECRET =
  process.env.CODEVALANCHE_SESSION_SECRET || "codevalanche-e2e-session-secret-dev-only"

test("sidebar update notice fails closed for installer handoff and stages only a verified installer", async ({ page, baseURL }) => {
  test.setTimeout(120_000)
  await installLocalDevSession(page, baseURL!)
  await installSidebarUpdateBridge(page)
  // This journey exercises explicit transfer commands. Automatic updates are
  // on by default since 10 Oct; keep that independent preference controlled.
  await page.route("**/api/codevalanche-desktop/settings", async route => {
    if (route.request().method() !== "GET") return route.fallback()
    const response = await route.fetch(), payload = await response.json()
    payload.settings.updates = { ...createCodevalancheDesktopUpdateSettings(false, payload.settings.updates), automaticCliUpdates: false }
    await route.fulfill({ json: payload })
  })

  let state = updateState("installing")
  const commands: string[] = []
  await page.route("**/api/codevalanche-desktop/update/download", async (route) => {
    if (route.request().method() === "POST") {
      const body = route.request().postDataJSON() as { action?: string }
      const action = body.action || ""
      commands.push(action)
      if (action === "download") {
        state = updateState(commands.filter((command) => command === "download").length === 1 ? "downloading" : "verifying")
      } else if (action === "resume") {
        state = updateState(commands.filter((command) => command === "resume").length === 1 ? "verifying" : "recovery-required", {
          failureCode: "update_staging_requires_clear",
        })
      } else if (action === "clear") {
        state = updateState("available")
      }
      await route.fulfill({
        contentType: "application/json",
        body: JSON.stringify({ ok: true, state }),
      })
      return
    }

    await route.fulfill({
      contentType: "application/json",
      body: JSON.stringify({ ok: true, state }),
    })
  })

  const workspaceRoot = await fs.mkdtemp(path.join(os.tmpdir(), "codevalanche-sidebar-update-e2e-"))
  let workspaceId: string | null = null
  try {
    workspaceId = await createWorkspace(page, workspaceRoot)
    await page.goto(`/studio?workspaceId=${encodeURIComponent(workspaceId)}&conversationId=draft-new`)

    const notice = page.getByTestId("codevalanche-sidebar-update-notice")
    await expect(notice).toBeVisible({ timeout: 90_000 })
    // "installing" is a real state now (main executed the verified installer
    // silently); the notice reports it and offers no command while it runs.
    await expect(notice).toHaveAttribute("data-update-status", "installing")
    await expect(notice).toContainText("Installing update…")
    await expect(notice.getByRole("button")).toHaveCount(0)

    state = updateState("available")
    await page.reload()
    await expect(notice.getByRole("button", { name: "Download update", exact: true })).toBeVisible({ timeout: 90_000 })
    await notice.getByRole("button", { name: "Download update", exact: true }).click()
    await expect(notice.getByRole("progressbar", { name: "Installer download progress" })).toHaveAttribute("aria-valuenow", "25")
    await expect(notice).toContainText("1 kB of 4.1 kB")

    state = updateState("paused")
    await page.reload()
    await expect(notice.getByRole("button", { name: "Resume download", exact: true })).toBeVisible()
    await notice.getByRole("button", { name: "Resume download", exact: true }).click()
    await expect(notice).toContainText("Verifying installer…")

    state = updateState("failed", { failureCode: "update_transport_failed" })
    await page.reload()
    await expect(notice).toContainText("Update download failed")
    await expect(notice.getByRole("button", { name: "Resume download", exact: true })).toBeVisible()
    await notice.getByRole("button", { name: "Resume download", exact: true }).click()
    await expect(notice.getByRole("button", { name: "Clear staged update", exact: true })).toBeVisible()
    await notice.getByRole("button", { name: "Clear staged update", exact: true }).click()
    await expect(notice.getByRole("button", { name: "Download update", exact: true })).toBeVisible()

    await notice.getByRole("button", { name: "Download update", exact: true }).click()
    await expect(notice).toContainText("Verifying installer…")

    state = updateState("downloaded", { bytesDownloaded: 4096 })
    await page.reload()
    // ONE command in the ready state, per the owner decision carried by
    // 571d015b2: `downloaded`/`ready_to_install` offer the verified silent
    // install as the single primary and `secondaryActions: []`
    // (codevalancheDesktopUpdateUiContract.ts). The hands-off "Open installer"
    // handoff this spec used to click is gone from that state, so asserting it
    // asserted a surface the product no longer offers.
    const readyCommand = notice.getByRole("button", { name: "Install and restart", exact: true })
    await expect(readyCommand).toBeVisible()
    await expect(readyCommand).toHaveText("Restart to update")
    // fecee5d0a added the shared install coordinator's explicit Later choice.
    // Keep exactly one installer command and exactly one deferral control.
    await expect(notice.getByRole("button", { name: "Later", exact: true })).toBeVisible()
    await expect(notice.getByRole("button")).toHaveCount(2)
    await expect(notice.getByRole("button", { name: "Open installer", exact: true })).toHaveCount(0)

    // FAILS CLOSED. The bridge this page installed answers openStagedInstaller
    // and installAndRestart but NOT observeRestart, and main will not execute a
    // restart it cannot vouch for quiescence on: the click stops at the missing
    // observation, states it, and installs nothing.
    await readyCommand.click()
    // The refusal is said in plain words (lane L2-E: no raw code reaches the
    // person); the code itself stays in the update audit log.
    await expect(notice.getByRole("alert")).toContainText("Updates can only be installed from the installed Codevalanche app.")
    await expect(notice.getByRole("alert")).not.toContainText("staged_installer_bridge_unavailable")
    expect(await readInstalledVersions(page)).toEqual([])

    // With the observation answered — no active task — the same click hands the
    // exact staged version to the shell.
    await installRestartObservation(page, { version: "0.2.0", activeTaskCount: 0 })
    await page.reload()
    await expect(readyCommand).toBeVisible()
    await readyCommand.click()
    await expect.poll(() => readInstalledVersions(page)).toEqual(["0.2.0"])

    // Nothing in the ready state sent another transfer command, and the
    // hands-off open was never reached.
    expect(commands).toEqual(["download", "resume", "resume", "clear", "download"])
    expect(await page.evaluate(() => (
      globalThis as typeof globalThis & { __codevalancheSidebarUpdateE2E: { openedVersions: string[] } }
    ).__codevalancheSidebarUpdateE2E.openedVersions)).toEqual([])
  } finally {
    if (workspaceId) {
      await page.request.delete(`/api/codevalanche/workspaces/${encodeURIComponent(workspaceId)}`).catch(() => null)
    }
    await fs.rm(workspaceRoot, { recursive: true, force: true })
  }
})

function updateState(
  status: string,
  options: { bytesDownloaded?: number; failureCode?: string } = {},
) {
  return {
    status,
    currentVersion: "0.1.0",
    latestVersion: "0.2.0",
    bytesDownloaded: options.bytesDownloaded ?? (status === "available" ? 0 : 1024),
    totalBytes: 4096,
    resumed: false,
    failureCode: options.failureCode ?? "",
    enabled: true,
  }
}

async function installLocalDevSession(page: Page, baseURL: string): Promise<void> {
  const claims = {
    tenantId: "local-dev",
    userId: "sidebar-update-e2e",
    displayName: "Sidebar Update E2E",
    email: "sidebar-update-e2e@codevalanche.dev",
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

async function installSidebarUpdateBridge(page: Page): Promise<void> {
  await page.addInitScript(() => {
    const state = { openedVersions: [] as string[], installedVersions: [] as string[] }
    Object.defineProperty(globalThis, "__codevalancheSidebarUpdateE2E", { configurable: true, value: state })
    Object.defineProperty(globalThis, "codevalancheDesktop", {
      configurable: true,
      value: {
        enabled: true,
        source: "local-sidecar",
        platform: "win32",
        power: {
          publishActivity: async () => ({ ok: true, activeTaskCount: 0 }),
          getStatus: async () => ({ ok: false, error: "fixture", authorityAvailable: true, activeTaskCount: 0 }),
          onEvent: () => () => {},
        },
        updates: {
          openStagedInstaller: async (version: string) => {
            state.openedVersions.push(version)
            return { ok: true }
          },
          installAndRestart: async (version: string) => {
            state.installedVersions.push(version)
            return { ok: true }
          },
        },
      },
    })
    const observed = (globalThis as typeof globalThis & { __sidebarUpdateObservation?: { version: string; activeTaskCount: number } }).__sidebarUpdateObservation
    if (observed) {
      const bridge = (globalThis as any).codevalancheDesktop
      bridge.updates.observeRestart = async (version: string, rollback: boolean) => ({ ok: true, observation: {
        schema: "codevalanche.update-restart-activity@1", nonce: "a".repeat(48), fingerprint: "b".repeat(64),
        version: version || observed.version, rollback: rollback === true, activeTaskCount: observed.activeTaskCount, observedAtMs: Date.now(),
      } })
    }
  })
}

async function readInstalledVersions(page: Page): Promise<string[]> {
  return page.evaluate(() => (
    globalThis as typeof globalThis & { __codevalancheSidebarUpdateE2E: { installedVersions: string[] } }
  ).__codevalancheSidebarUpdateE2E.installedVersions)
}

/**
 * Adds the activity observation main would return for a quiescent app.
 *
 * `observeRestart` is a separate bridge method from `installAndRestart`, and
 * the notice refuses the restart when it is absent — which is exactly the
 * fail-closed step asserted above. This arms it for the next navigation, so
 * the same click can be shown to reach the install.
 */
async function installRestartObservation(
  page: Page,
  input: { version: string; activeTaskCount: number },
): Promise<void> {
  await page.addInitScript((observed: { version: string; activeTaskCount: number }) => {
    // addInitScript ordering is unspecified. The bridge initializer reads this
    // marker too, so either execution order supplies the same native boundary.
    Object.defineProperty(globalThis, "__sidebarUpdateObservation", { configurable: true, value: observed })
    const bridge = (globalThis as typeof globalThis & {
      codevalancheDesktop?: { updates?: Record<string, unknown> }
    }).codevalancheDesktop
    if (!bridge?.updates) return
    bridge.updates.observeRestart = async (version: string, rollback: boolean) => ({
      ok: true,
      observation: {
        schema: "codevalanche.update-restart-activity@1",
        nonce: "a".repeat(48),
        fingerprint: "b".repeat(64),
        version: version || observed.version,
        rollback: rollback === true,
        activeTaskCount: observed.activeTaskCount,
        observedAtMs: Date.now(),
      },
    })
  }, input)
}

async function createWorkspace(page: Page, rootDir: string): Promise<string> {
  const response = await page.request.post("/api/codevalanche/workspaces", {
    data: {
      name: "Sidebar update E2E",
      templateId: "general_code_project",
      brief: "Exercise the staged desktop update notice without a live feed.",
      fidelityMode: "close",
      rootDir,
    },
  })
  expect(response.status()).toBe(201)
  const payload = await response.json() as { workspace?: { id?: string } }
  expect(payload.workspace?.id).toBeTruthy()
  return payload.workspace!.id!
}
