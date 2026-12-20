import assert from "node:assert/strict"
import test from "node:test"

import {
  createCodevalancheOutboundFetch,
  createCodevalancheOutboundHttpClient,
  CodevalancheOutboundHttpError,
  type CodevalancheOutboundDispatchPlan,
} from "../../lib/runtime/codevalancheOutboundHttpClient.ts"
import {
  CodevalancheDesktopUpdateFeedError,
  createCodevalancheDesktopUpdateStatusFeedReader,
  fetchCodevalancheDesktopUpdateFeedDocument,
  type CodevalancheDesktopUpdateFeedFetch,
} from "../../lib/desktop/updates/codevalancheDesktopUpdateFeedSource.ts"
import {
  buildCodevalancheDesktopUpdateStatusFromRuntimeInput,
  compareCodevalancheDesktopVersions,
} from "../../lib/desktop/updates/codevalancheDesktopUpdateStatus.ts"
import { TEST_FEED_TRUSTED_KEYS, signTestFeed } from "../_helpers/codevalancheDesktopUpdateFeedSigningFixture.mts"

/**
 * F-8 (WORKER2-ACCEPTANCE-E2E-20260903.md, Case 6).
 *
 * The shipped dev feed URL is a GitHub `releases/latest/download/…` link, which
 * ALWAYS answers 302. The update STATUS route read it through a door whose
 * default redirect policy is `error`, so the badge silently dropped the feed and
 * fell back to `manual-release` / `not-configured` — on a dev build the badge
 * could never report an available update, no matter what was published. The
 * downloader was unaffected only because it reads the same URL through a
 * different door.
 *
 * These tests serve a 302 and then the feed on the injected dispatch, so the
 * redirect is followed by the REAL door code, not by a stub.
 */

const RUNNING_VERSION = "0.2.0-dev.20260902-224857-513c4938f0c5"
const PUBLISHED_VERSION = "0.2.0-dev.20260903-101500-aaaaaaaaaaaa"
const FEED_ORIGIN_URL =
  "https://github.com/Radovar-com/codevalanche-desktop-releases/releases/latest/download/codevalanche-desktop-update-feed-dev.json"
const FEED_REDIRECT_TARGET =
  "https://objects.githubusercontent.com/codevalanche-desktop-releases/codevalanche-desktop-update-feed-dev.json"

function publishedFeedDocument(version: string) {
  // S2-UPDATE: the published feed is signed (throwaway test key).
  return signTestFeed({
    appName: "Codevalanche",
    version,
    commit: "aaaaaaaaaaaa0000000000000000000000000000",
    channel: "dev",
    generatedAt: "2026-09-03T10:15:00.000Z",
    updateSource: "public-github-releases",
    releasesUrl: "https://github.com/Radovar-com/codevalanche-desktop-releases/releases",
    autoUpdateReady: true,
    rolloutStage: "general",
    installer: {
      fileName: `Codevalanche-Desktop-Setup-${version}.exe`,
      url: `https://github.com/Radovar-com/codevalanche-desktop-releases/releases/download/v${version}/Codevalanche-Desktop-Setup-${version}.exe`,
      sizeBytes: 136_825_886,
      sha512: `${"A".repeat(86)}==`,
    },
  })
}

/**
 * A door client whose transport answers 302 for the `releases/latest/download`
 * URL and the feed bytes for whatever the `Location` points at. Returns the
 * plans so a test can prove both hops were independently dispatched.
 */
function redirectingFeedDoor(input: {
  readonly version?: string
  readonly body?: string
  readonly redirectStatus?: number
} = {}) {
  const plans: CodevalancheOutboundDispatchPlan[] = []
  const client = createCodevalancheOutboundHttpClient({
    resolve: async (hostname) => [{
      address: hostname === "github.com" ? "140.82.121.3" : "185.199.108.133",
      family: 4,
    }],
    dispatch: async (plan) => {
      plans.push(plan)
      if (plans.length === 1) {
        return new Response(null, {
          status: input.redirectStatus ?? 302,
          headers: { Location: FEED_REDIRECT_TARGET },
        })
      }
      return new Response(
        input.body ?? JSON.stringify(publishedFeedDocument(input.version ?? PUBLISHED_VERSION)),
        { status: 200, headers: { "content-type": "application/json" } },
      )
    },
  })
  return { plans, client }
}

test("the update-status feed read follows a 302 and reads the published feed", async () => {
  const { plans, client } = redirectingFeedDoor()
  const document = await fetchCodevalancheDesktopUpdateFeedDocument({
    feedUrl: FEED_ORIGIN_URL,
    feedFetch: createCodevalancheOutboundFetch(
      "artifact_download",
      client,
    ) as CodevalancheDesktopUpdateFeedFetch,
  })

  assert.equal(plans.length, 2, "both the 302 and the feed hop must be dispatched")
  assert.equal(plans[0]?.url.hostname, "github.com")
  assert.equal(plans[1]?.url.hostname, "objects.githubusercontent.com")
  assert.equal((document as { version?: string }).version, PUBLISHED_VERSION)
})

test("the badge reports the published version when the running build is older", async () => {
  const { client } = redirectingFeedDoor()
  const status = await buildCodevalancheDesktopUpdateStatusFromRuntimeInput({
    env: {
      CODEVALANCHE_DESKTOP_CURRENT_VERSION: RUNNING_VERSION,
      CODEVALANCHE_DESKTOP_COMMIT: "513c4938f0c55752da20b79deb800dfd8ee736bd",
      CODEVALANCHE_DESKTOP_UPDATE_FEED_URL: FEED_ORIGIN_URL,
    },
    fetchJson: createCodevalancheDesktopUpdateStatusFeedReader({
      trustedFeedKeys: TEST_FEED_TRUSTED_KEYS,
      feedFetch: createCodevalancheOutboundFetch(
        "artifact_download",
        client,
      ) as CodevalancheDesktopUpdateFeedFetch,
    }),
  })

  assert.equal(status.available, true)
  assert.equal(status.status, "update_available")
  assert.equal(status.latestVersion, PUBLISHED_VERSION)
  assert.equal(status.updateSource, "public-github-releases")
  assert.equal(status.releasesUrl, "https://github.com/Radovar-com/codevalanche-desktop-releases/releases")
})

test("the same feed behind a 302 reports up to date when the running build matches", async () => {
  const { client } = redirectingFeedDoor({ version: RUNNING_VERSION })
  const status = await buildCodevalancheDesktopUpdateStatusFromRuntimeInput({
    env: {
      CODEVALANCHE_DESKTOP_CURRENT_VERSION: RUNNING_VERSION,
      CODEVALANCHE_DESKTOP_COMMIT: "aaaaaaaaaaaa0000000000000000000000000000",
      CODEVALANCHE_DESKTOP_UPDATE_FEED_URL: FEED_ORIGIN_URL,
    },
    fetchJson: createCodevalancheDesktopUpdateStatusFeedReader({
      trustedFeedKeys: TEST_FEED_TRUSTED_KEYS,
      feedFetch: createCodevalancheOutboundFetch(
        "artifact_download",
        client,
      ) as CodevalancheDesktopUpdateFeedFetch,
    }),
  })

  assert.equal(status.available, false)
  // The feed was READ (this is the part F-8 broke): the source and releases URL
  // come from the feed, not from the `manual-release` / `not-configured` fallback.
  assert.equal(status.updateSource, "public-github-releases")
  assert.notEqual(status.releasesUrl, "not-configured")
})

test("the remote_api door still refuses the same redirect, so the class is load-bearing", async () => {
  const { client } = redirectingFeedDoor()
  await assert.rejects(
    fetchCodevalancheDesktopUpdateFeedDocument({
      feedUrl: FEED_ORIGIN_URL,
      feedFetch: createCodevalancheOutboundFetch(
        "remote_api",
        client,
      ) as CodevalancheDesktopUpdateFeedFetch,
    }),
    (error: unknown) => {
      assert.ok(error instanceof CodevalancheDesktopUpdateFeedError)
      assert.equal(error.code, "update_feed_unreachable")
      assert.match(error.message, /redirect_forbidden/u)
      return true
    },
  )
})

test("redirect hops stay bounded by the artifact class limit", async () => {
  let hops = 0
  const client = createCodevalancheOutboundHttpClient({
    resolve: async () => [{ address: "140.82.121.3", family: 4 }],
    dispatch: async () => {
      hops += 1
      return new Response(null, {
        status: 302,
        headers: { Location: `https://redirect-${hops}.example.test/feed.json` },
      })
    },
  })
  await assert.rejects(
    fetchCodevalancheDesktopUpdateFeedDocument({
      feedUrl: FEED_ORIGIN_URL,
      feedFetch: createCodevalancheOutboundFetch(
        "artifact_download",
        client,
      ) as CodevalancheDesktopUpdateFeedFetch,
    }),
    (error: unknown) => {
      assert.ok(error instanceof CodevalancheDesktopUpdateFeedError)
      assert.equal(error.code, "update_feed_unreachable")
      assert.match(error.message, /redirect_limit_exceeded/u)
      return true
    },
  )
  assert.equal(hops, 6, "five hops plus the original request, then the door refuses")
})

test("a redirect that leaves https is refused rather than followed", async () => {
  const client = createCodevalancheOutboundHttpClient({
    resolve: async () => [{ address: "140.82.121.3", family: 4 }],
    dispatch: async () => new Response(null, {
      status: 302,
      headers: { Location: "http://updates.example.test/feed.json" },
    }),
  })
  await assert.rejects(
    fetchCodevalancheDesktopUpdateFeedDocument({
      feedUrl: FEED_ORIGIN_URL,
      feedFetch: createCodevalancheOutboundFetch(
        "artifact_download",
        client,
      ) as CodevalancheDesktopUpdateFeedFetch,
    }),
    (error: unknown) => {
      assert.ok(error instanceof CodevalancheDesktopUpdateFeedError)
      assert.equal(error.code, "update_feed_unreachable")
      assert.match(error.message, /scheme_forbidden/u)
      return true
    },
  )
})

test("a feed body past the update-feed byte budget is refused, not buffered", async () => {
  const client = createCodevalancheOutboundHttpClient({
    resolve: async () => [{ address: "140.82.121.3", family: 4 }],
    dispatch: async () => new Response("x".repeat(300 * 1024), { status: 200 }),
  })
  await assert.rejects(
    fetchCodevalancheDesktopUpdateFeedDocument({
      feedUrl: FEED_ORIGIN_URL,
      feedFetch: createCodevalancheOutboundFetch(
        "artifact_download",
        client,
      ) as CodevalancheDesktopUpdateFeedFetch,
    }),
    (error: unknown) => {
      assert.ok(error instanceof CodevalancheDesktopUpdateFeedError)
      assert.equal(error.code, "update_feed_too_large")
      return true
    },
  )
})

test("a UTF-8 BOM on the feed does not read as no-feed", async () => {
  const { client } = redirectingFeedDoor({
    body: `﻿${JSON.stringify(publishedFeedDocument(PUBLISHED_VERSION))}`,
  })
  const document = await fetchCodevalancheDesktopUpdateFeedDocument({
    feedUrl: FEED_ORIGIN_URL,
    feedFetch: createCodevalancheOutboundFetch(
      "artifact_download",
      client,
    ) as CodevalancheDesktopUpdateFeedFetch,
  })
  assert.equal((document as { version?: string }).version, PUBLISHED_VERSION)
})

test("the status feed reader turns any refusal into no-feed rather than throwing", async () => {
  const reader = createCodevalancheDesktopUpdateStatusFeedReader({
    feedFetch: (async () => {
      throw new CodevalancheOutboundHttpError("transport_failed", "no route")
    }) as CodevalancheDesktopUpdateFeedFetch,
  })
  assert.equal(await reader(FEED_ORIGIN_URL), null)
})

/**
 * Found by running the fixed status route against the REAL published feed with
 * a fake older build stamp: the badge still said "up to date".
 *
 * The dev-label fold walked leading all-digit dash groups until one carried a
 * letter, so a commit suffix that happens to be all digits -- roughly one
 * twelve-hex sha in 150 -- was folded into the date-time number and swamped it.
 * A January build with an all-digit sha then compared GREATER than a September
 * one, which on the dev channel is either a phantom update or a real one that is
 * never offered.
 */
test("an all-digit commit suffix cannot outrank the build stamp it follows", () => {
  const september = "0.2.0-dev.20260902-224857-513c4938f0c5"
  const januaryAllDigitSha = "0.2.0-dev.20260101-000000-013984750192"

  assert.equal(compareCodevalancheDesktopVersions(januaryAllDigitSha, september), 1)
  assert.equal(compareCodevalancheDesktopVersions(september, januaryAllDigitSha), -1)
  assert.equal(compareCodevalancheDesktopVersions(september, september), 0)

  // Two builds from the same second differ only in their sha, and neither is
  // "newer": a sha is an identity, not an ordering.
  assert.equal(
    compareCodevalancheDesktopVersions(
      "0.2.0-dev.20260902-224857-000000000000",
      "0.2.0-dev.20260902-224857-ffffffffffff",
    ),
    0,
  )

  // The stamp still orders normally, and ordinary semver is untouched.
  assert.equal(
    compareCodevalancheDesktopVersions(
      "0.2.0-dev.20260902-224857-513c4938f0c5",
      "0.2.0-dev.20260902-224858-513c4938f0c5",
    ),
    1,
  )
  assert.equal(compareCodevalancheDesktopVersions("0.1.0", "0.1.1"), 1)
  assert.equal(compareCodevalancheDesktopVersions("0.2.0", "0.1.9"), -1)
  assert.equal(compareCodevalancheDesktopVersions("1.2.3", "1.2.3"), 0)
})

test("the badge offers a newer dev build whose sha is all digits", async () => {
  const { client } = redirectingFeedDoor({ version: "0.2.0-dev.20260903-101500-013984750192" })
  const status = await buildCodevalancheDesktopUpdateStatusFromRuntimeInput({
    env: {
      CODEVALANCHE_DESKTOP_CURRENT_VERSION: RUNNING_VERSION,
      CODEVALANCHE_DESKTOP_UPDATE_FEED_URL: FEED_ORIGIN_URL,
    },
    fetchJson: createCodevalancheDesktopUpdateStatusFeedReader({
      trustedFeedKeys: TEST_FEED_TRUSTED_KEYS,
      feedFetch: createCodevalancheOutboundFetch(
        "artifact_download",
        client,
      ) as CodevalancheDesktopUpdateFeedFetch,
    }),
  })
  assert.equal(status.available, true)
  assert.equal(status.status, "update_available")
  assert.equal(status.latestVersion, "0.2.0-dev.20260903-101500-013984750192")
})
