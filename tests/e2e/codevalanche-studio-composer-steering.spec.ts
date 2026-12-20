/**
 * The composer, while a run is going, in a real browser against a real
 * `next dev` server.
 *
 * WHAT THIS PROVES THAT A UNIT TEST CANNOT. The follow-up notice is derived in
 * one module, threaded through two prop layers and rendered in a 4,000-line
 * panel. Every prior defect in this area was a WIRING defect — a value computed
 * correctly and then never passed, or passed and never rendered — so the proof
 * has to be the shipped component tree with its real props.
 *
 * HOW THE LIVE STATE IS REACHED. A composer notice only exists while a run is
 * in flight, and catching a real run mid-turn on demand is exactly the thing
 * nobody can do. The dev-only `?__ui=` catalog
 * (`codevalancheStudioUiStateOverride.ts`) fabricates the projection for one
 * named case while keeping the SHIPPED components and their real wiring, which
 * is why the assertions below are meaningful: the notice under test is built by
 * the product's own model from the product's own props.
 */
import crypto from "node:crypto"
import fs from "node:fs/promises"
import os from "node:os"
import path from "node:path"

import { expect, test, type Page } from "@playwright/test"

const E2E_SESSION_SECRET =
  process.env.CODEVALANCHE_SESSION_SECRET || "codevalanche-e2e-session-secret-dev-only"

async function installLocalDevSession(page: Page, baseURL: string): Promise<void> {
  const claims = {
    tenantId: "local-dev",
    userId: "local-user",
    displayName: "Composer steering E2E",
    email: "composer-steering-e2e@codevalanche.dev",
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

async function createWorkspace(page: Page, workspaceRoot: string): Promise<string> {
  const created = await page.request.post("/api/codevalanche/workspaces", {
    data: {
      name: "Composer steering",
      templateId: "general_code_project",
      brief: "Provider-free composer steering proof.",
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

function studioUrl(workspaceId: string, uiCase?: string): string {
  const base = `/studio?workspaceId=${encodeURIComponent(workspaceId)}&conversationId=draft-new`
  return uiCase ? `${base}&__ui=${encodeURIComponent(uiCase)}` : base
}

test.beforeEach(async ({ page, baseURL }) => {
  await installLocalDevSession(page, baseURL!)
})

test("the composer states what a mid-run message will do, and how far sent ones got", async ({ page }) => {
  test.setTimeout(240_000)
  const workspaceRoot = await fs.mkdtemp(path.join(os.tmpdir(), "codevalanche-composer-steer-"))
  let workspaceId: string | null = null

  try {
    workspaceId = await createWorkspace(page, workspaceRoot)

    // ---- 1. An IDLE composer must say nothing about steering. -------------
    await page.setViewportSize({ width: 1_280, height: 900 })
    await page.goto(studioUrl(workspaceId))
    const composer = page.locator("#codevalanche-agent-composer")
    await expect(composer).toBeVisible({ timeout: 120_000 })
    await expect(page.getByTestId("codevalanche-composer-follow-up-notice")).toHaveCount(0)

    // ---- 2. A LIVE, steerable run accepts input, and says so where the
    //         user is looking rather than in a strip over the composer. ---
    await page.goto(studioUrl(workspaceId, "steered-mid-run"))
    // Nothing stands above the composer any more: the sentence rides the
    // send control's tooltip and the per-message states sit in the
    // transcript, under the messages they describe.
    await expect(page.getByTestId("codevalanche-composer-follow-up-notice")).toHaveCount(0)
    await expect(page.getByTestId("codevalanche-composer-steer-status-list"))
      .toHaveCount(2, { timeout: 120_000 })

    // The whole point of steering is that the input still takes a message
    // while the agent works. A disabled composer would make the notice a lie.
    const input = page.locator("#codevalanche-agent-composer textarea").first()
    await expect(input).toBeEnabled()
    await input.click()
    await input.fill("Actually, only change the rounding helper.")
    await expect(input).toHaveValue("Actually, only change the rounding helper.")

    // ---- 3. Sent messages carry their real state, not a uniform label,
    //         and they are attached to the transcript, not to the input. --
    const receiptRows = page.getByTestId("studio-chat-message-with-steer-receipt")
    await expect(receiptRows).toHaveCount(2)
    const firstReceiptRow = receiptRows.filter({ has: page.locator('[data-steer-message-id="steer-1"]') })
    const secondReceiptRow = receiptRows.filter({ has: page.locator('[data-steer-message-id="steer-2"]') })
    await expect(firstReceiptRow).toHaveAttribute(
      "data-transcript-message-id",
      "desktop-run-steer:run_uistate_steered_mid_0001:steer-1",
    )
    await expect(firstReceiptRow.getByTestId("studio-chat-message-user"))
      .toContainText("Actually, stop touching the exporter")
    await expect(firstReceiptRow.locator('[data-steer-message-id="steer-1"]'))
      .toHaveText("Picked up in the next turn")
    await expect(secondReceiptRow).toHaveAttribute(
      "data-transcript-message-id",
      "desktop-run-steer:run_uistate_steered_mid_0001:steer-2",
    )
    await expect(secondReceiptRow.getByTestId("studio-chat-message-user"))
      .toContainText("Then check the invoice fixtures too.")
    await expect(secondReceiptRow.locator('[data-steer-message-id="steer-2"]'))
      .toContainText("Steering")
    // A delivered message must never be rendered as one the agent has read.
    await expect(secondReceiptRow.locator('[data-steer-message-id="steer-2"]'))
      .not.toHaveText(/Picked up/)

    // A later ordinary run in the same conversation keeps an old receipt on
    // the exact historical steer message; it never attaches it to new prompt.
    await page.goto(studioUrl(workspaceId, "cancel-restart-steer-receipt"))
    const staleRunReceipt = page.getByTestId("studio-chat-message-with-steer-receipt")
    await expect(staleRunReceipt).toHaveCount(1)
    await expect(staleRunReceipt).toHaveAttribute(
      "data-transcript-message-id",
      "desktop-run-steer:run_uistate_stale_steer_0001:old-client-message",
    )
    await expect(staleRunReceipt.getByTestId("studio-chat-message-user"))
      .toContainText("In the old run, show the active receipt under this message.")
    await expect(staleRunReceipt).toContainText("Picked up in the next turn")
    await expect(page.getByText("The first response piece.", { exact: true })).toBeVisible()
    await expect(page.getByText("The response after the steer.", { exact: true })).toBeVisible()
    await expect(page.getByText("The run was stopped.", { exact: true })).toBeVisible()
    const ordinaryNextPrompt = page.getByTestId("studio-chat-message-user").filter({
      hasText: "Ordinary next-turn request: check the account filter labels.",
    })
    await expect(ordinaryNextPrompt).toHaveCount(1)
    await expect(ordinaryNextPrompt.locator('xpath=ancestor::div[@data-testid="studio-chat-message-with-steer-receipt"]'))
      .toHaveCount(0)

    // ---- 4. A harness that cannot steer still says SO, and says why --
    //         on the control that is about to queue the message, at the
    //         moment the user reaches for it. ---------------------------
    await page.goto(studioUrl(workspaceId, "follow-up-queued-harness"))
    const queueSubmit = page.locator("[data-follow-up-outcome='queue']")
    await expect(queueSubmit).toBeVisible({ timeout: 120_000 })
    await expect(queueSubmit)
      .toHaveAttribute("title", /does not expose a native steering operation/)
    await expect(page.getByTestId("codevalanche-composer-follow-up-notice")).toHaveCount(0)
    // The input stays usable: the message is queued, not refused.
    await expect(page.locator("#codevalanche-agent-composer textarea").first()).toBeEnabled()
  } finally {
    await fs.rm(workspaceRoot, { recursive: true, force: true }).catch(() => undefined)
  }
})
