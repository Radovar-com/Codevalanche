// The whole update path against a feed server that really answers on a socket:
// the 404 window a publish opens, the retry that closes it, and the download
// that lands a verified installer on disk.
//
// What is real here: the HTTP server, the feed read
// (fetchCodevalancheDesktopUpdateFeedDocument -> status check, byte budget,
// streaming body, JSON parse, canonical identity check), candidate selection,
// the update service state machine, the promotion of the partial file to the
// final installer, and the download.json audit record written beside it.
//
// What is substituted: the Rust downloader process and its loopback relay. The
// relay is what speaks https upstream in production and hands the downloader a
// LOCAL url, so the substitute does exactly that — the bytes still travel over
// a real socket from the same server that served the feed.

import assert from "node:assert/strict"
import { createHash } from "node:crypto"
import { mkdir, mkdtemp, readFile, rm, stat, writeFile } from "node:fs/promises"
import { createServer, type Server } from "node:http"
import { tmpdir } from "node:os"
import path from "node:path"
import test from "node:test"

import { TEST_FEED_TRUSTED_KEYS, signTestFeed } from "../_helpers/codevalancheDesktopUpdateFeedSigningFixture.mts"

import {
  fetchCodevalancheDesktopUpdateCandidate,
  type CodevalancheDesktopUpdateFeedFetch,
} from "../../lib/desktop/updates/codevalancheDesktopUpdateFeedSource.ts"
import {
  createCodevalancheDesktopUpdateService,
  resolveCodevalancheDesktopUpdateStagingPaths,
  type CodevalancheDesktopUpdateServiceDependencies,
} from "../../lib/desktop/updates/codevalancheDesktopUpdateService.ts"
import {
  buildCodevalancheDesktopUpdateNoticeVisibility,
  buildCodevalancheDesktopUpdateTransferView,
  isCodevalancheDesktopUpdateCheckFailure,
} from "../../lib/desktop/codevalancheDesktopUpdateUiContract.ts"

const CURRENT_VERSION = "0.2.0"
const NEXT_VERSION = "0.2.1"
const COMMIT = "0123456789abcdef0123456789abcdef01234567"
const INSTALLER_FILE_NAME = "Codevalanche Setup 0.2.1.exe"
const INSTALLER_BYTES = Buffer.alloc(96 * 1024, 0x5a)
const INSTALLER_SHA512 = createHash("sha512").update(INSTALLER_BYTES).digest("base64")
// The URL the feed publishes and the candidate is validated against: https, as
// every artifact URL must be. The relay below is what turns it into the local
// address the downloader actually reads.
const ARTIFACT_URL = "https://releases.example.test/download/Codevalanche-Setup-0.2.1.exe"

type FeedServer = {
  readonly origin: string
  readonly close: () => Promise<void>
  feedAvailable: boolean
  feedReads: number
  artifactReads: number
}

async function startFeedServer(): Promise<FeedServer> {
  const state = { feedAvailable: false, feedReads: 0, artifactReads: 0 }
  let server: Server
  const control: FeedServer = {
    origin: "",
    close: () => new Promise<void>((resolve, reject) => {
      server.close((error) => (error ? reject(error) : resolve()))
    }),
    get feedAvailable() { return state.feedAvailable },
    set feedAvailable(value: boolean) { state.feedAvailable = value },
    get feedReads() { return state.feedReads },
    get artifactReads() { return state.artifactReads },
  }
  server = createServer((request, response) => {
    const url = request.url || "/"
    if (url.startsWith("/feed.json")) {
      state.feedReads += 1
      if (!state.feedAvailable) {
        // Exactly what GitHub answers for releases/latest/download/<asset>
        // while a release exists and its assets do not.
        response.writeHead(404, { "content-type": "text/plain; charset=utf-8" })
        response.end("Not Found")
        return
      }
      // S2-UPDATE: the published feed is signed (throwaway test key).
      const body = Buffer.from(JSON.stringify(signTestFeed({
        appName: "Codevalanche",
        version: NEXT_VERSION,
        commit: COMMIT,
        channel: "dev",
        generatedAt: "2026-09-05T00:00:00.000Z",
        updateSource: "public-release-feed",
        releasesUrl: "https://github.com/example-owner/codevalanche-desktop-releases/releases",
        autoUpdateReady: true,
        rolloutStage: "general",
        installer: {
          fileName: INSTALLER_FILE_NAME,
          url: ARTIFACT_URL,
          sizeBytes: INSTALLER_BYTES.byteLength,
          sha512: INSTALLER_SHA512,
        },
      })), "utf8")
      response.writeHead(200, {
        "content-type": "application/json; charset=utf-8",
        "content-length": String(body.byteLength),
      })
      response.end(body)
      return
    }
    if (url.startsWith("/artifact")) {
      state.artifactReads += 1
      response.writeHead(200, {
        "content-type": "application/octet-stream",
        "content-length": String(INSTALLER_BYTES.byteLength),
        etag: '"release-0.2.1"',
        "last-modified": "Fri, 05 Sep 2026 00:00:00 GMT",
      })
      response.end(INSTALLER_BYTES)
      return
    }
    response.writeHead(404)
    response.end()
  })
  await new Promise<void>((resolve, reject) => {
    server.once("error", reject)
    server.listen(0, "127.0.0.1", resolve)
  })
  const address = server.address()
  assert.ok(address && typeof address === "object")
  return Object.assign(control, { origin: `http://127.0.0.1:${address.port}` })
}

/** The default feed fetch is https-only through artifact_download; this is the
 * same shape over a real socket so the loopback server can answer it. */
const feedFetch: CodevalancheDesktopUpdateFeedFetch = (url, init) => fetch(url, init as RequestInit)

function stagingDependencies(server: FeedServer): CodevalancheDesktopUpdateServiceDependencies {
  return {
    inspectRustStaging: async (request) => {
      try {
        const bytes = await readFile(request.destinationPath)
        const digest = createHash("sha512").update(bytes).digest("base64")
        return bytes.byteLength === request.expectedSizeBytes && digest === request.expectedSha512
          ? { kind: "inspected", state: "published", bytes: bytes.byteLength }
          : { kind: "inspected", state: "partial", bytes: bytes.byteLength }
      } catch {
        return { kind: "inspected", state: "absent", bytes: 0 }
      }
    },
    clearRustStaging: async (request) => {
      await rm(request.destinationPath, { force: true })
      return { kind: "cleared", staging: "removed" }
    },
    // Production's relay speaks https upstream and hands the downloader a local
    // address; so does this one.
    withRelay: async (remoteUrl, run, relayDependencies) => {
      assert.equal(remoteUrl, ARTIFACT_URL, "the downloader is handed the feed's artifact URL")
      relayDependencies?.onUpstreamResponse?.({
        status: 200,
        etag: '"release-0.2.1"',
        lastModified: "Fri, 05 Sep 2026 00:00:00 GMT",
      })
      return await run(`${server.origin}/artifact`)
    },
    runRustDownload: async (request, options) => {
      const response = await fetch(request.url)
      const bytes = Buffer.from(await response.arrayBuffer())
      const digest = createHash("sha512").update(bytes).digest("base64")
      if (digest !== request.expectedSha512 || bytes.byteLength !== request.expectedSizeBytes) {
        return { kind: "refused", code: "digest_mismatch", detail: "sha512", staging: "quarantined" }
      }
      await mkdir(path.dirname(request.destinationPath), { recursive: true })
      await writeFile(request.destinationPath, bytes)
      options.onProgress?.(bytes.byteLength, bytes.byteLength)
      return {
        kind: "published",
        path: request.destinationPath,
        sha256: createHash("sha256").update(bytes).digest("hex"),
        bytes: bytes.byteLength,
        resumed: false,
      }
    },
    now: () => new Date("2026-09-05T00:00:00.000Z"),
  }
}

test("a feed that is 404 during a publish reads as nothing published yet, and the very next check succeeds and downloads", async (t) => {
  const server = await startFeedServer()
  t.after(() => server.close())
  const stagingRoot = await mkdtemp(path.join(tmpdir(), "codevalanche-update-e2e-"))
  t.after(() => rm(stagingRoot, { recursive: true, force: true }))

  const service = createCodevalancheDesktopUpdateService({
    stagingRoot,
    currentVersion: CURRENT_VERSION,
    checkForUpdate: () => fetchCodevalancheDesktopUpdateCandidate({
      feedUrl: `${server.origin}/feed.json`,
      currentVersion: CURRENT_VERSION,
      expectedChannel: "dev",
      // The shipped unsigned dev client: no signer identity, dev channel only.
      signerPins: null,
      feedFetch,
      trustedFeedKeys: TEST_FEED_TRUSTED_KEYS,
    }),
    dependencies: stagingDependencies(server),
  })

  // 1. The publish window: the release exists, the feed asset does not. A 404
  // is "nothing published yet", not a broken connection: a calm up-to-date
  // state that says so, with no failed-check card.
  const empty = await service.check()
  assert.deepEqual(empty, { ok: true })
  const emptyState = service.getState()
  assert.equal(emptyState.status, "up-to-date")
  assert.equal(emptyState.failureCode, "update_feed_not_published")
  assert.equal(isCodevalancheDesktopUpdateCheckFailure(emptyState), false)
  const emptyView = buildCodevalancheDesktopUpdateTransferView(emptyState)
  assert.equal(emptyView.tone, "success")
  assert.equal(emptyView.detail, "No update has been published yet. You have the latest version.")
  assert.equal(emptyView.errorDetail, "")
  assert.equal(
    buildCodevalancheDesktopUpdateNoticeVisibility({ state: emptyState, busy: false, deferredVersion: "" }).visible,
    false,
  )

  // 2. The publish finishes. The next scheduled check is this call.
  server.feedAvailable = true
  const found = await service.check()
  assert.deepEqual(found, { ok: true })
  const availableState = service.getState()
  assert.equal(availableState.status, "available")
  assert.equal(availableState.latestVersion, NEXT_VERSION)
  assert.equal(availableState.totalBytes, INSTALLER_BYTES.byteLength)
  assert.equal(availableState.fromVersion, CURRENT_VERSION)
  assert.equal(server.feedReads, 2, "one read per check, no retry loop inside the service")

  // 3. Download: real bytes over the socket, verified, promoted, recorded.
  assert.deepEqual(await service.download(), { ok: true })
  await service.settle()
  const readyState = service.getState()
  assert.equal(readyState.status, "ready_to_install", readyState.failureCode)
  assert.equal(readyState.bytesDownloaded, INSTALLER_BYTES.byteLength)
  assert.equal(server.artifactReads, 1)

  const paths = resolveCodevalancheDesktopUpdateStagingPaths(stagingRoot, NEXT_VERSION)
  const installerPath = path.join(paths.versionDir, INSTALLER_FILE_NAME)
  const staged = await readFile(installerPath)
  assert.equal(staged.byteLength, INSTALLER_BYTES.byteLength)
  assert.equal(createHash("sha512").update(staged).digest("base64"), INSTALLER_SHA512)
  await assert.rejects(stat(paths.partialPath), "the partial file is gone once the installer is promoted")

  const record = JSON.parse(await readFile(paths.metadataPath, "utf8")) as Record<string, unknown>
  assert.equal(record.schema, "codevalanche-desktop-update-download-v1")
  assert.equal(record.phase, "ready_to_install")
  assert.equal(record.version, NEXT_VERSION)
  assert.equal(record.commit, COMMIT)
  assert.equal(record.artifactUrl, ARTIFACT_URL)
  assert.equal(record.sha512, INSTALLER_SHA512)
  assert.equal(record.bytesDownloaded, INSTALLER_BYTES.byteLength)
  assert.equal(record.fromVersion, CURRENT_VERSION)
  assert.equal(record.etag, '"release-0.2.1"')

  const readyView = buildCodevalancheDesktopUpdateTransferView(readyState)
  assert.equal(readyView.primaryAction, "install-restart")
})

test("a feed whose release is not newer than the running build offers nothing and shows nothing", async (t) => {
  const server = await startFeedServer()
  t.after(() => server.close())
  server.feedAvailable = true
  const stagingRoot = await mkdtemp(path.join(tmpdir(), "codevalanche-update-e2e-"))
  t.after(() => rm(stagingRoot, { recursive: true, force: true }))

  const service = createCodevalancheDesktopUpdateService({
    stagingRoot,
    currentVersion: NEXT_VERSION,
    checkForUpdate: () => fetchCodevalancheDesktopUpdateCandidate({
      feedUrl: `${server.origin}/feed.json`,
      currentVersion: NEXT_VERSION,
      expectedChannel: "dev",
      signerPins: null,
      feedFetch,
      trustedFeedKeys: TEST_FEED_TRUSTED_KEYS,
    }),
    dependencies: stagingDependencies(server),
  })

  assert.deepEqual(await service.check(), { ok: true })
  const state = service.getState()
  assert.equal(state.status, "up-to-date")
  assert.equal(
    buildCodevalancheDesktopUpdateNoticeVisibility({ state, busy: false, deferredVersion: "" }).visible,
    false,
    "up to date is the state that clears the notice",
  )
  assert.deepEqual(await service.download(), { ok: false, error: "no_update_candidate" })
})
