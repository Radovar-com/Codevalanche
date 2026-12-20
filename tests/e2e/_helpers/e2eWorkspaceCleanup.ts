import fs from "node:fs/promises"

import type { Page } from "@playwright/test"

/**
 * TRANSPORT RETRIES FOR `page.request`, AND NOTHING ELSE.
 *
 * Playwright sends every `page.request` call through ONE module-global
 * keep-alive agent, shared by every test in the worker. The Next dev server
 * closes a keep-alive socket after about six idle seconds; a request written
 * onto a pooled socket in that instant fails with `read ECONNRESET` before the
 * server has read it. On a busy server the instant is wide: 38 of 40 probes at
 * 5.94-6.02 s of idle failed that way on 2026-09-23 (0 of 40 with one retry),
 * which is the error codevalanche-studio-onboarding-walk-stability met in a
 * `beforeEach` that day.
 *
 * Playwright's `maxRetries` retries ECONNRESET only, never an HTTP status, so
 * every status and body assertion stays exactly as strict.
 */
export const E2E_REQUEST_RETRIES = 2

/**
 * Leaves a project the way the spec found the machine, in the only order that
 * works on Windows.
 *
 *  1. The page goes first. While it is open Studio keeps polling the project,
 *     and the server answers with `git` children whose current directory IS
 *     the project folder; a folder that is some process's current directory
 *     cannot be removed (`EBUSY rmdir project`, and Node's rm then gives up
 *     before deleting anything: the leftovers found in %TEMP% on 2026-09-23).
 *  2. The project is unregistered. The server drops its recursive tree watcher
 *     on the folder, and the registry does not keep a row for a folder that no
 *     longer exists (the release registry had 1,474 of those that morning).
 *  3. The folder is removed with Node's own retry for the transient EBUSY /
 *     EPERM / ENOTEMPTY a process that was already running there causes while
 *     it exits.
 *
 * `root` may be null when a spec's project lives in the managed registry.
 */
export async function releaseE2eWorkspace(page: Page, input: {
  workspaceId: string | null | undefined
  root: string | null | undefined
}): Promise<void> {
  await page.goto("about:blank").catch(() => undefined)
  if (input.workspaceId) {
    await page.request
      .delete(`/api/codevalanche/workspaces/${encodeURIComponent(input.workspaceId)}`, { maxRetries: E2E_REQUEST_RETRIES })
      .catch(() => undefined)
  }
  if (input.root) {
    await fs.rm(input.root, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 })
  }
}
