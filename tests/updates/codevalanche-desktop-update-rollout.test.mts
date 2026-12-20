// Wave 6 item 2 (owner, 16 Oct 2026): gradual rollout inside the SIGNED feed.
// Default = no rollout = 100 % for everyone, immediately; minimumVersion and the
// remote switch override it; the installation id is local and stable.
// Throwaway keys only.

import assert from "node:assert/strict"
import { mkdtempSync, readFileSync, rmSync, writeFileSync, existsSync } from "node:fs"
import { tmpdir } from "node:os"
import path from "node:path"
import test from "node:test"

import {
  CodevalancheDesktopUpdateFeedError,
  createCodevalancheDesktopUpdateStatusFeedReader,
  fetchCodevalancheDesktopUpdateCandidate,
} from "../../lib/desktop/updates/codevalancheDesktopUpdateFeedSource.ts"
import {
  CODEVALANCHE_DESKTOP_UPDATE_INSTALLATION_ID_FILE,
  codevalancheDesktopUpdateRolloutBucket,
  createCodevalancheDesktopUpdateInstallationIdFile,
  isCodevalancheDesktopUpdateRolloutEligible,
  parseCodevalancheDesktopUpdateRollout,
  resolveCodevalancheDesktopUpdateRolloutPercent,
} from "../../lib/desktop/updates/codevalancheDesktopUpdateRollout.ts"
import {
  parseCodevalancheDesktopUpdateRolloutArguments,
  signCodevalancheDesktopUpdateFeedDocument,
} from "../../scripts/sign-codevalanche-desktop-update-feed.mjs"
import { TEST_FEED_KEY, TEST_FEED_TRUSTED_KEYS, signTestFeed } from "../_helpers/codevalancheDesktopUpdateFeedSigningFixture.mts"

const SHA512 = `${"A".repeat(86)}==`
const COMMIT = "0123456789abcdef0123456789abcdef01234567"
const FEED_URL = "https://updates.example.test/codevalanche-desktop-update-feed-dev.json"
const VERSION = "0.2.9500-dev-abc"
const PRIVATE_PEM = TEST_FEED_KEY.privateKey.export({ type: "pkcs8", format: "pem" }).toString()

function devFeed(overrides: Record<string, unknown> = {}): Record<string, unknown> {
  return {
    appName: "Codevalanche",
    version: VERSION,
    commit: COMMIT,
    channel: "dev",
    generatedAt: "2026-10-15T00:00:00.000Z",
    updateSource: "public-github-releases",
    releasesUrl: "https://updates.example.test/releases",
    autoUpdateReady: true,
    rolloutStage: "general",
    installer: {
      url: "https://updates.example.test/Codevalanche-Setup.exe",
      fileName: "Codevalanche-Setup.exe",
      sizeBytes: 1024,
      sha512: SHA512,
    },
    ...overrides,
  }
}

function candidate(document: unknown, extra: Record<string, unknown> = {}) {
  return fetchCodevalancheDesktopUpdateCandidate({
    feedUrl: FEED_URL,
    currentVersion: "0.2.9426-dev-old",
    expectedChannel: "dev",
    cohort: "general",
    signerPins: null,
    feedFetch: async () => Response.json(document),
    trustedFeedKeys: TEST_FEED_TRUSTED_KEYS,
    ...extra,
  } as Parameters<typeof fetchCodevalancheDesktopUpdateCandidate>[0])
}

/** An installation id whose place in the line for VERSION is below / above `percent`. */
function idPlaced(predicate: (bucket: number) => boolean): string {
  for (let index = 0; index < 100_000; index++) {
    const id = `00000000-0000-4000-8000-${String(index).padStart(12, "0")}`
    if (predicate(codevalancheDesktopUpdateRolloutBucket(id, VERSION))) return id
  }
  throw new Error("no id found")
}

test("the rollout field parses strictly: absent is 'everyone', anything malformed is refused", () => {
  assert.equal(parseCodevalancheDesktopUpdateRollout(undefined), undefined)
  assert.deepEqual(parseCodevalancheDesktopUpdateRollout({ percent: 10 }), { percent: 10, schedule: [] })
  assert.deepEqual(
    parseCodevalancheDesktopUpdateRollout({ percent: 0, schedule: [{ at: "2026-10-17T08:00:00Z", percent: 50 }] }),
    { percent: 0, schedule: [{ at: "2026-10-17T08:00:00Z", percent: 50 }] },
  )
  for (const bad of [
    null, 10, "10", [], {}, { percent: -1 }, { percent: 101 }, { percent: Number.NaN }, { percent: "50" },
    { percent: 10, extra: true },
    { percent: 10, schedule: "soon" },
    { percent: 10, schedule: [{ at: "tomorrow", percent: 50 }] },
    { percent: 10, schedule: [{ at: "2026-10-17T08:00:00Z", percent: 150 }] },
    { percent: 10, schedule: [{ at: "2026-10-18T08:00:00Z", percent: 50 }, { at: "2026-10-17T08:00:00Z", percent: 100 }] },
    { percent: 10, schedule: [{ at: "2026-10-17T08:00:00Z", percent: 50, note: "x" }] },
  ]) {
    assert.equal(parseCodevalancheDesktopUpdateRollout(bad), null, JSON.stringify(bad))
  }
})

test("the schedule raises the percentage at each step's time, never before it", () => {
  const rollout = parseCodevalancheDesktopUpdateRollout({
    percent: 5,
    schedule: [{ at: "2026-10-17T08:00:00Z", percent: 50 }, { at: "2026-10-18T08:00:00Z", percent: 100 }],
  })!
  assert.equal(resolveCodevalancheDesktopUpdateRolloutPercent(rollout, Date.parse("2026-10-16T00:00:00Z")), 5)
  assert.equal(resolveCodevalancheDesktopUpdateRolloutPercent(rollout, Date.parse("2026-10-17T07:59:59Z")), 5)
  assert.equal(resolveCodevalancheDesktopUpdateRolloutPercent(rollout, Date.parse("2026-10-17T08:00:00Z")), 50)
  assert.equal(resolveCodevalancheDesktopUpdateRolloutPercent(rollout, Date.parse("2026-10-19T00:00:00Z")), 100)
})

test("an installation's place is stable, widening only adds installations, and the split is fair", () => {
  const ids = Array.from({ length: 2000 }, (_, index) => `${index.toString(16).padStart(8, "0")}-1111-4111-8111-111111111111`)
  const eligible = (percent: number) => new Set(ids.filter((installationId) => isCodevalancheDesktopUpdateRolloutEligible({
    rollout: { percent, schedule: [] }, installationId, version: VERSION, nowMs: 0,
  })))
  const ten = eligible(10)
  const fifty = eligible(50)
  for (const id of ten) assert.ok(fifty.has(id), "10 % is a subset of 50 %")
  assert.ok(ten.size > 140 && ten.size < 260, `10 % of 2000 drew ${ten.size}`)
  assert.ok(fifty.size > 900 && fifty.size < 1100, `50 % of 2000 drew ${fifty.size}`)
  assert.equal(eligible(0).size, 0)
  assert.equal(eligible(100).size, ids.length)
  assert.equal(codevalancheDesktopUpdateRolloutBucket(ids[0], VERSION), codevalancheDesktopUpdateRolloutBucket(ids[0], VERSION))
  // No installation id: only 100 % admits, so a missing id never widens a rollout.
  assert.equal(isCodevalancheDesktopUpdateRolloutEligible({ rollout: { percent: 99, schedule: [] }, installationId: null, version: VERSION, nowMs: 0 }), false)
  assert.equal(isCodevalancheDesktopUpdateRolloutEligible({ rollout: { percent: 100, schedule: [] }, installationId: null, version: VERSION, nowMs: 0 }), true)
})

test("DEFAULT: a signed feed without a rollout is offered to every installation and never reads the installation id", async () => {
  let reads = 0
  const offered = await candidate(signTestFeed(devFeed()), { readInstallationId: () => { reads++; return "x" } })
  assert.equal(offered?.version, VERSION)
  assert.equal(reads, 0)
})

test("a percentage rollout offers the release to installations inside it and reads as 'no update' (not a failure) outside it", async () => {
  const inside = idPlaced((bucket) => bucket < 10)
  const outside = idPlaced((bucket) => bucket >= 10)
  const feed = signTestFeed(devFeed({ rollout: { percent: 10 } }))
  assert.equal((await candidate(feed, { readInstallationId: () => inside }))?.version, VERSION)
  assert.equal(await candidate(feed, { readInstallationId: () => outside }), null)
  // A schedule step that has arrived widens it to the outside installation.
  const widened = signTestFeed(devFeed({ rollout: { percent: 10, schedule: [{ at: "2026-10-17T08:00:00Z", percent: 100 }] } }))
  assert.equal(await candidate(widened, { readInstallationId: () => outside, now: () => Date.parse("2026-10-17T07:00:00Z") }), null)
  assert.equal((await candidate(widened, { readInstallationId: () => outside, now: () => Date.parse("2026-10-17T08:00:01Z") }))?.version, VERSION)
})

test("a client below the signed minimumVersion gets its required update whatever the rollout says", async () => {
  const outside = idPlaced((bucket) => bucket >= 1)
  const offered = await candidate(
    signTestFeed(devFeed({ rollout: { percent: 0 }, minimumVersion: "0.2.9450" })),
    { readInstallationId: () => outside },
  )
  assert.equal(offered?.version, VERSION)
  assert.equal(offered?.updateRequired, true)
})

test("the remote switch gradualRollout=disabled makes every client ignore the rollout", async () => {
  const offered = await candidate(
    signTestFeed(devFeed({ rollout: { percent: 0 }, remoteFeatures: { gradualRollout: "disabled" } })),
    { readInstallationId: () => idPlaced((bucket) => bucket >= 1) },
  )
  assert.equal(offered?.version, VERSION)
})

test("a malformed signed rollout is a malformed feed, and an unsigned rollout is never believed", async () => {
  await assert.rejects(
    candidate(signTestFeed(devFeed({ rollout: { percent: "half" } }))),
    (error: unknown) => error instanceof CodevalancheDesktopUpdateFeedError && error.code === "update_feed_invalid",
  )
  await assert.rejects(
    candidate(devFeed({ rollout: { percent: 100 } })),
    (error: unknown) => error instanceof CodevalancheDesktopUpdateFeedError && error.code === "update_feed_unsigned",
  )
})

test("the update badge follows the same rollout as the downloader", async () => {
  const outside = idPlaced((bucket) => bucket >= 10)
  const inside = idPlaced((bucket) => bucket < 10)
  const reader = (installationId: string, document: unknown, currentVersion = "0.2.9426-dev-old") => createCodevalancheDesktopUpdateStatusFeedReader({
    feedFetch: async () => Response.json(document),
    trustedFeedKeys: TEST_FEED_TRUSTED_KEYS,
    currentVersion,
    readInstallationId: () => installationId,
  })(FEED_URL)
  const rolled = signTestFeed(devFeed({ rollout: { percent: 10 } }))
  assert.equal(await reader(outside, rolled), null)
  assert.equal((await reader(inside, rolled) as { version?: string } | null)?.version, VERSION)
  assert.equal((await reader(outside, signTestFeed(devFeed())) as { version?: string } | null)?.version, VERSION)
  const required = signTestFeed(devFeed({ rollout: { percent: 0 }, minimumVersion: "0.2.9450" }))
  assert.equal((await reader(outside, required) as { version?: string } | null)?.version, VERSION)
})

test("the installation id is random, created once, persisted, and survives a restart; a damaged file is replaced", () => {
  const root = mkdtempSync(path.join(tmpdir(), "cv-rollout-id-"))
  try {
    const stagingRoot = path.join(root, "updates")
    const first = createCodevalancheDesktopUpdateInstallationIdFile(stagingRoot).read()
    assert.match(first, /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/u)
    const filePath = path.join(stagingRoot, CODEVALANCHE_DESKTOP_UPDATE_INSTALLATION_ID_FILE)
    assert.ok(existsSync(filePath))
    assert.equal(createCodevalancheDesktopUpdateInstallationIdFile(stagingRoot).read(), first, "same id after a restart")
    writeFileSync(filePath, "{not json")
    const replaced = createCodevalancheDesktopUpdateInstallationIdFile(stagingRoot).read()
    assert.notEqual(replaced, first)
    assert.equal(JSON.parse(readFileSync(filePath, "utf8")).id, replaced)
    const other = mkdtempSync(path.join(tmpdir(), "cv-rollout-id-"))
    try {
      assert.notEqual(createCodevalancheDesktopUpdateInstallationIdFile(path.join(other, "updates")).read(), first, "another installation draws another id")
    } finally { rmSync(other, { recursive: true, force: true }) }
  } finally {
    rmSync(root, { recursive: true, force: true })
  }
})

test("publisher: the signer keeps 'everyone now' as the default and sets a rollout only when asked", async () => {
  const sign = (options: Record<string, unknown> = {}) => signCodevalancheDesktopUpdateFeedDocument({
    feed: devFeed(), privateKeyPem: PRIVATE_PEM, trustedPublicKeyPems: TEST_FEED_TRUSTED_KEYS, ...options,
  }) as Record<string, unknown>
  const plain = sign()
  assert.equal(plain.rolloutStage, "general", "the written stage is kept, no narrower one is invented")
  assert.equal("rollout" in plain, false)
  assert.equal((await candidate(plain))?.version, VERSION)

  const rollout = parseCodevalancheDesktopUpdateRolloutArguments({ percent: "10", schedule: "2026-10-17T08:00:00Z=50,2026-10-18T08:00:00Z=100" })
  assert.deepEqual(rollout, { percent: 10, schedule: [{ at: "2026-10-17T08:00:00Z", percent: 50 }, { at: "2026-10-18T08:00:00Z", percent: 100 }] })
  const gradual = sign({ rollout })
  assert.deepEqual(gradual.rollout, rollout)
  assert.equal(await candidate(gradual, { readInstallationId: () => idPlaced((bucket) => bucket >= 10), now: () => Date.parse("2026-10-16T12:00:00Z") }), null)
  // Re-signing without a rollout removes it (= everyone again).
  const resigned = signCodevalancheDesktopUpdateFeedDocument({ feed: gradual, privateKeyPem: PRIVATE_PEM, trustedPublicKeyPems: TEST_FEED_TRUSTED_KEYS }) as Record<string, unknown>
  assert.equal("rollout" in resigned, false)

  assert.equal(parseCodevalancheDesktopUpdateRolloutArguments({}), undefined)
  assert.throws(() => parseCodevalancheDesktopUpdateRolloutArguments({ schedule: "2026-10-17T08:00:00Z=50" }), /rollout_percent_required/u)
  assert.throws(() => parseCodevalancheDesktopUpdateRolloutArguments({ percent: "150" }), /rollout_invalid/u)
  assert.throws(() => parseCodevalancheDesktopUpdateRolloutArguments({ percent: "10", schedule: "tomorrow=50" }), /rollout_invalid/u)
  assert.throws(() => sign({ rollout: { percent: 10, schedule: [{ at: "2026-10-18T08:00:00Z", percent: 50 }, { at: "2026-10-17T08:00:00Z", percent: 60 }] } }), /rollout_invalid/u)
})
