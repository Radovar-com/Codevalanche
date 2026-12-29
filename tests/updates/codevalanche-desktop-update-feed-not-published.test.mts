// A feed that answers HTTP 404 means nothing is published on that channel yet.
// That is not a connection problem: it gets its own outcome, a calm "latest
// version" presentation, and its own line in the update-check audit trail.
// Real network failures (fetch throws, 5xx) stay `update_feed_unreachable`.

import assert from "node:assert/strict"
import test from "node:test"

import {
  CodevalancheDesktopUpdateFeedError,
  fetchCodevalancheDesktopUpdateFeedDocument,
  type CodevalancheDesktopUpdateFeedFetch,
} from "../../lib/desktop/updates/codevalancheDesktopUpdateFeedSource.ts"
import {
  buildCodevalancheDesktopUpdateTransferView,
  buildCodevalancheDesktopUpdateNoticeVisibility,
  EMPTY_CODEVALANCHE_DESKTOP_UPDATE_STATE,
  isCodevalancheDesktopUpdateCheckFailure,
  type CodevalancheDesktopUpdateState,
} from "../../lib/desktop/codevalancheDesktopUpdateUiContract.ts"
import {
  buildCodevalancheDesktopUpdateCheckAuditEntry,
} from "./reference/codevalancheDesktopUpdateCheckAudit.ts"

const FEED_URL = "https://updates.example.test/feed.json"

async function feedCode(feedFetch: CodevalancheDesktopUpdateFeedFetch): Promise<string> {
  try {
    await fetchCodevalancheDesktopUpdateFeedDocument({ feedUrl: FEED_URL, feedFetch })
  } catch (error) {
    assert.ok(error instanceof CodevalancheDesktopUpdateFeedError)
    return error.code
  }
  throw new Error("the feed read was expected to refuse")
}

test("HTTP 404 is update_feed_not_published", async () => {
  assert.equal(await feedCode(async () => new Response("Not Found", { status: 404 })), "update_feed_not_published")
})

test("a network throw and a 500 stay update_feed_unreachable", async () => {
  assert.equal(await feedCode(async () => { throw new TypeError("fetch failed") }), "update_feed_unreachable")
  assert.equal(await feedCode(async () => new Response("boom", { status: 500 })), "update_feed_unreachable")
  assert.equal(await feedCode(async () => new Response("no", { status: 403 })), "update_feed_unreachable")
})

// The states are the ones the Rust service publishes for these two answers:
// desktop/domains/updates/tests/legacy_parity.rs.
test("an unpublished feed reads as a calm up-to-date notice, and an unreachable one as a failed check", () => {
  const calm: CodevalancheDesktopUpdateState = {
    ...EMPTY_CODEVALANCHE_DESKTOP_UPDATE_STATE, enabled: true, status: "up-to-date",
    currentVersion: "1.0.0", latestVersion: "1.0.0", failureCode: "update_feed_not_published",
  }
  assert.equal(isCodevalancheDesktopUpdateCheckFailure(calm), false)
  const view = buildCodevalancheDesktopUpdateTransferView(calm)
  assert.equal(view.tone, "success")
  assert.equal(view.detail, "No update has been published yet. You have the latest version.")
  assert.equal(view.errorDetail, "")
  assert.equal(view.failureCodeLine, "")
  assert.notEqual(view.statusLabel, "Update check failed")
  assert.equal(buildCodevalancheDesktopUpdateNoticeVisibility({ state: calm, busy: false, deferredVersion: "" }).visible, false)

  const failed: CodevalancheDesktopUpdateState = { ...calm, status: "failed", latestVersion: "", failureCode: "update_feed_unreachable" }
  assert.equal(buildCodevalancheDesktopUpdateTransferView(failed).statusLabel, "Update check failed")
})

test("the audit trail records a 404 check as a success with its own outcome", async () => {
  const entry = buildCodevalancheDesktopUpdateCheckAuditEntry({
    observation: {
      ok: true, status: "up-to-date", currentVersion: "1.0.0", latestVersion: "1.0.0",
      failureCode: "update_feed_not_published",
    },
    previous: null,
    occurredAt: new Date("2026-10-20T00:00:00.000Z"),
  })
  assert.equal(entry.event, "update_check_succeeded")
  assert.equal(entry.outcome, "update_feed_not_published")
  assert.equal(entry.reason, "")
})
